// Replayable trace, the backlog check: a run on server A (real GeminiTriageModel against a LOCAL fake
// Gemini HTTP server on 127.0.0.1, port 0; no real network, no real key) is exported with
// POST /api/trace/export, saved to a temp file, read back and loaded on server B, which has NO model
// and no key (setup mode), with POST /api/trace/load. createReplay steps through it: the same steps
// and the same diagnosis, and the fake Gemini gets zero requests during export, load and replay.
// Self-contained: imports nothing from other test files.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { createGeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { createServer } from '../src/server.ts';
import { TRACE_FILE_VERSION, TRACE_FORMAT, traceFileName } from '../src/replay/traceFile.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { renderDiagnosis, renderTimeline } from '../public/render.js';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { createReplay } from '../public/replay.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SAMPLE_DIR = join(repoRoot, 'data', 'samples', 'db-pool-exhaustion');
const SAMPLE_FILES = ['api.log', 'db.log'].map((name) => ({ name, content: readFileSync(join(SAMPLE_DIR, name), 'utf8') }));
const KEY = 'fake-key-for-replay-test';
const CATEGORY = 'resource-exhaustion';
const SUMMARY = 'The api pools used up all Postgres connection slots after WORKERS went from 4 to 16.';
const TOOL = 'grep_logs';
const TOOL_ARGS = { patterns: ['remaining connection slots'], max: 3 };

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};
const AGENT_ORDER: AgentName[] = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];

type Json = Record<string, any>;

/** The JSON input an agent prompt carries between its LOG_DATA fences. */
function promptInput(prompt: string): Json {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  if (start < 0 || end <= start) throw new Error('prompt carries no fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Json;
}

function evidence(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Json): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

/** Final JSON answers of the fake agents (valid for src/schema/schemas.ts). */
const ANSWERS: Record<AgentName, (input: Json) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: [CATEGORY],
    focusServices: ['api'],
    rationale: 'Connection errors right after a config reload.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection slots exhausted', count: 3, firstSeen: e.timestamp, evidence: [evidence(e)] }],
      timelineSummary: 'A config reload raised the worker count, then the connections ran out.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: CATEGORY, service: 'api', summary: SUMMARY, confidence: 0.84, evidence: [evidence(firstError(input))] }],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Lower WORKERS', steps: ['Set WORKERS back to 4.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

interface FakeGemini {
  baseUrl: string;
  requests: number;
  problems: string[];
  close(): Promise<void>;
}

/** A local fake Gemini generateContent endpoint that answers each agent by its system prompt. */
async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', requests: 0, problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    fake.requests += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const fail = (msg: string): void => {
        fake.problems.push(msg);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
      };
      let body: Json;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      } catch {
        return fail('body is not JSON');
      }
      if (req.headers['x-goog-api-key'] !== KEY) return fail('wrong or missing x-goog-api-key');
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      if (!agent) return fail('systemInstruction is not one of the five agents');
      let parts: unknown[];
      try {
        const contents = body.contents as Json[];
        if (agent === 'log_analyst' && contents.length === 1) {
          // First log_analyst turn: the model chooses a tool call.
          parts = [{ functionCall: { name: TOOL, args: TOOL_ARGS, id: 'call-1' } }];
        } else {
          if (agent === 'log_analyst') {
            const sawResponse = contents.some((c) => (c.parts as Json[] | undefined)?.some((p) => p.functionResponse));
            if (!sawResponse) return fail('log_analyst follow-up carries no functionResponse');
          }
          parts = [{ text: JSON.stringify(ANSWERS[agent](promptInput(contents[0].parts[0].text))) }];
        }
      } catch (err) {
        return fail(`could not answer: ${(err as Error).message}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  fake.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

interface Served {
  base: string;
  close(): Promise<void>;
}

async function serve(server: Server): Promise<Served> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function post(base: string, path: string, body: string): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}

describe('test/replay: export a run, load it on a keyless server and replay it with zero model calls', () => {
  let fake: FakeGemini;
  let serverA: Served;
  let serverB: Served;
  let tmp = '';
  /** The run result as server A returned it. */
  let original: Json;
  /** Fake Gemini request count right after the run. */
  let N = 0;
  /** The exported trace text, exactly as read back from the temp file. */
  let savedText = '';
  /** The result server B answered from /api/trace/load. */
  let loaded: Json;

  before(async () => {
    fake = await startFakeGemini();
    const config = { ...loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY }), fallbackModel: '' };
    // The base URL goes through deps.baseUrl; config.geminiBaseUrl is not used here.
    const model = createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
    serverA = await serve(createServer({ model }));
    serverB = await serve(createServer({}));
    tmp = mkdtempSync(join(tmpdir(), 'triageforge-replay-'));
  });

  after(async () => {
    await serverA?.close();
    await serverB?.close();
    await fake?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test('server A runs the triage against the fake Gemini server', async () => {
    const run = await post(serverA.base, '/api/triage', JSON.stringify({ files: SAMPLE_FILES }));
    const text = await run.text();
    assert.equal(run.status, 200, text);
    original = JSON.parse(text) as Json;
    N = fake.requests;
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');
    assert.ok(N >= 6, `the run called the fake Gemini (${N} requests)`);
    assert.ok(Array.isArray(original.trace) && original.trace.length > 0);
    assert.ok(Array.isArray(original.diagnosis) && original.diagnosis.length > 0);
  });

  test('export answers a trace file; it is saved to disk and read back with no model call', async () => {
    const res = await post(serverA.base, '/api/trace/export', JSON.stringify({ result: original }));
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="${traceFileName(original)}"`);
    const file = JSON.parse(text) as Json;
    assert.equal(file.format, TRACE_FORMAT);
    assert.equal(file.version, TRACE_FILE_VERSION);
    assert.deepEqual(file.result, original);

    const path = join(tmp, traceFileName(original));
    writeFileSync(path, text, 'utf8');
    savedText = readFileSync(path, 'utf8');
    assert.equal(savedText, text);
    assert.equal(fake.requests, N, 'export calls no model');
  });

  test('server B (no model, no key) loads the exact saved text', async () => {
    const res = await post(serverB.base, '/api/trace/load', savedText);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const body = JSON.parse(text) as Json;
    assert.equal(body.ok, true, body.error);
    loaded = body.result as Json;
    assert.equal(fake.requests, N, 'load calls no model');
  });

  test('the replay reveals the original steps in seq order', () => {
    const replay = createReplay(loaded);
    const expected = [...original.trace].sort((a: Json, b: Json) => a.seq - b.seq);
    assert.equal(replay.total, original.trace.length);
    assert.equal(replay.index, 0);
    assert.equal(replay.done, false);

    const revealed: Json[] = [];
    while (!replay.done) {
      const step = replay.next();
      assert.ok(step, 'next() reveals a step until done');
      assert.deepEqual(step, expected[revealed.length], `step ${revealed.length + 1}`);
      revealed.push(step);
    }
    assert.equal(revealed.length, original.trace.length);
    assert.equal(replay.next(), null, 'next() at the end returns null');

    // First agent event of each name, in pipeline order.
    const firstSeen: string[] = [];
    for (const e of revealed) if (e.kind === 'agent' && !firstSeen.includes(e.name)) firstSeen.push(e.name);
    assert.deepEqual(firstSeen.filter((n) => AGENT_ORDER.includes(n as AgentName)), AGENT_ORDER);
    for (const name of AGENT_ORDER) assert.ok(firstSeen.includes(name), `replay has the ${name} step`);

    const tool = revealed.find((e) => e.kind === 'tool' && e.name === TOOL && e.input?.chosenBy === 'model');
    assert.ok(tool, 'replay has the model-chosen grep_logs call');
    assert.equal(tool.input.chosenBy, 'model');
    assert.deepEqual(tool.input.args, TOOL_ARGS);
    assert.notEqual(tool.output, null, 'the tool step keeps its result');
    assert.notEqual(tool.output, undefined, 'the tool step keeps its result');

    // prev() steps back and returns the new current step; reset() goes back to the start.
    const last = replay.index;
    const back = replay.prev();
    assert.equal(replay.index, last - 1);
    if (last > 1) assert.deepEqual(back, expected[last - 2]);
    assert.deepEqual(replay.visible(), expected.slice(0, last - 1));
    replay.reset();
    assert.equal(replay.index, 0);
    assert.equal(replay.done, false);
    assert.equal(replay.current(), null);
    assert.deepEqual(replay.visible(), []);

    assert.equal(fake.requests, N, 'replay calls no model');
  });

  test('the replayed diagnosis and its HTML match the original', () => {
    assert.deepEqual(loaded.diagnosis, original.diagnosis);
    assert.equal(renderDiagnosis(loaded), renderDiagnosis(original));
    assert.equal(renderTimeline(loaded.trace), renderTimeline(original.trace));
    const replay = createReplay(loaded);
    replay.toEnd();
    assert.equal(renderTimeline(replay.visible()), renderTimeline(original.trace));
  });

  test('zero model calls: the count is still N, and server B refuses to triage with 503', async () => {
    assert.equal(fake.requests, N);
    const res = await post(serverB.base, '/api/triage', JSON.stringify({ files: SAMPLE_FILES }));
    assert.equal(res.status, 503, 'server B has no model');
    await res.arrayBuffer();
    assert.equal(fake.requests, N, 'the fake Gemini got no request after the run');
  });

  test('a tampered trace (changed summary, old digest) is rejected with 400 Integrity check failed', async () => {
    const file = JSON.parse(savedText) as Json;
    file.result.diagnosis[0].summary = 'Someone changed this summary after export.';
    const res = await post(serverB.base, '/api/trace/load', JSON.stringify(file));
    const body = (await res.json()) as Json;
    assert.equal(res.status, 400);
    assert.equal(body.ok, false);
    assert.match(body.error, /^Integrity check failed/);
    assert.equal(fake.requests, N);
  });
});
