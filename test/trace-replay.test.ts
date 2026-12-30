// Replayable trace, end to end: server A runs the REAL GeminiTriageModel against a LOCAL fake
// Gemini HTTP server (node:http on 127.0.0.1, port 0; no real network, no real key) and exports
// the run with POST /api/trace/export. The file is saved to disk, read back and loaded on server B,
// which has NO model and no key (setup mode), through POST /api/trace/load. The replay shows the
// same steps and diagnosis and the fake Gemini gets no request. Broken and tampered files are rejected.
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
import { SCHEMAS } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import {
  MAX_TRACE_BYTES as SERVER_MAX_TRACE_BYTES,
  TRACE_FILE_VERSION,
  TRACE_FORMAT,
  buildTraceFile,
  canonicalJson,
  checkTraceFile,
  resultDigest,
  traceFileName as serverTraceFileName,
} from '../src/replay/traceFile.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { renderDiagnosis, renderTimeline } from '../public/render.js';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import * as replayModule from '../public/replay.js';
import {
  MAX_TRACE_BYTES,
  createReplay,
  describeStep,
  traceFileName,
  // @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
} from '../public/replay.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SAMPLE_DIR = join(repoRoot, 'data', 'samples', 'db-pool-exhaustion');
const SAMPLE_FILES = ['api.log', 'db.log'].map((name) => ({ name, content: readFileSync(join(SAMPLE_DIR, name), 'utf8') }));
const KEY = 'test-key-not-real';
const CATEGORY = 'resource-exhaustion';
const SUMMARY = 'Postgres connection slots exhausted by the api pools after WORKERS went from 4 to 16.';
const TOOL = 'grep_logs';
const TOOL_ARGS = { patterns: ['remaining connection slots'], max: 3 };

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};
const AGENTS: AgentName[] = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];

type Json = Record<string, any>;

function promptInput(prompt: string): Json {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  if (start < 0 || end <= start) throw new Error('prompt carries no fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Json;
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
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
    rationale: 'Connection errors after a config reload.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection slots exhausted', count: 3, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'A config reload raised the worker count, then connections ran out.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: CATEGORY, service: 'api', summary: SUMMARY, confidence: 0.86, evidence: [ev(firstError(input))] }],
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
        if (agent === 'log_analyst' && (body.contents as unknown[]).length === 1) {
          parts = [{ functionCall: { name: TOOL, args: TOOL_ARGS, id: 'call-1' } }];
        } else {
          parts = [{ text: JSON.stringify(ANSWERS[agent](promptInput(body.contents[0].parts[0].text))) }];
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
  const addr = server.address() as AddressInfo;
  fake.baseUrl = `http://127.0.0.1:${addr.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

interface Served {
  server: Server;
  base: string;
  close(): Promise<void>;
}

async function serve(server: Server): Promise<Served> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    server,
    base,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function post(base: string, path: string, body: string, contentType = 'application/json'): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': contentType }, body });
}

/** The fields a replay must reproduce for each step. */
function steps(trace: Json[]): Json[] {
  return trace.map((e) => ({
    seq: e.seq,
    kind: e.kind,
    name: e.name,
    status: e.status,
    input: e.input ?? null,
    output: e.output ?? null,
    error: e.error ?? null,
  }));
}

function minimalResult(overrides: Json = {}): Json {
  return {
    version: 1,
    runId: 'run-abc',
    model: 'gemini-3.8-flash',
    files: ['a.log'],
    diagnosis: [{ rank: 1, category: 'disk', service: 'api', summary: 's', confidence: 0.5, evidence: [] }],
    trace: [
      { seq: 2, kind: 'agent', name: 'router', status: 'ok', startedAt: 0, durationMs: 1, input: null, output: null, model: 'gemini-3.8-flash' },
      { seq: 1, kind: 'tool', name: 'parse_logs', status: 'ok', startedAt: 0, durationMs: 1, input: null, output: null },
      { seq: 3, kind: 'guardrail', name: 'model_retry', status: 'retried', startedAt: 0, durationMs: 0, input: null, output: { agent: 'log_analyst' } },
    ],
    stats: { files: 1, entries: 2, errors: 1, durationMs: 5 },
    memory: {},
    injectedFaults: [],
    ...overrides,
  };
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('trace export on a live server, load and replay on a server with no key', () => {
  let fake: FakeGemini;
  let serverA: Served;
  let serverB: Served;
  let tmp = '';
  /** The run result as server A returned it. */
  let result: Json;
  /** The exported trace file text, as read back from disk. */
  let savedText = '';
  /** The parsed exported file: the source of every rejection fixture. */
  let saved: Json;
  let exportHeaders: Headers;

  before(async () => {
    fake = await startFakeGemini();
    const config = { ...loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY }), fallbackModel: '' };
    // No custom fetch: the provider uses globalThis.fetch.
    const model = createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
    serverA = await serve(createServer({ model }));
    serverB = await serve(createServer({}));
    tmp = mkdtempSync(join(tmpdir(), 'triageforge-trace-'));

    const run = await post(serverA.base, '/api/triage', JSON.stringify({ files: SAMPLE_FILES }));
    assert.equal(run.status, 200, 'POST /api/triage on server A');
    result = (await run.json()) as Json;

    const requestsBeforeExport = fake.requests;
    const exported = await post(serverA.base, '/api/trace/export', JSON.stringify({ result }));
    assert.equal(exported.status, 200, 'POST /api/trace/export on server A');
    exportHeaders = exported.headers;
    const path = join(tmp, traceFileName(result));
    writeFileSync(path, await exported.text(), 'utf8');
    savedText = readFileSync(path, 'utf8');
    saved = JSON.parse(savedText) as Json;
    assert.equal(fake.requests, requestsBeforeExport, 'export calls no model');
  });

  after(async () => {
    await serverA?.close();
    await serverB?.close();
    await fake?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test('the run on server A is real: the fake Gemini saw well-formed requests and the result matches the schema', () => {
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');
    assert.ok(fake.requests >= 6, `the run called the fake Gemini (${fake.requests} requests)`);
    const check = validate(SCHEMAS.TriageResult, result);
    assert.ok(check.valid, check.errors.join('\n'));
  });

  test('export answers a version 2 trace file with integrity and content-disposition', () => {
    assert.equal(
      exportHeaders.get('content-disposition'),
      `attachment; filename="${traceFileName(result)}"`,
    );
    assert.match(exportHeaders.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(Object.keys(saved).sort(), ['exportedAt', 'format', 'integrity', 'result', 'version']);
    assert.equal(saved.format, 'triageforge-trace');
    assert.equal(saved.version, 2);
    assert.ok(!Number.isNaN(Date.parse(saved.exportedAt)), 'exportedAt is an ISO date');
    assert.equal(saved.integrity.algorithm, 'sha256');
    assert.match(saved.integrity.digest, /^[0-9a-f]{64}$/);
    assert.equal(saved.integrity.digest, resultDigest(result));
    assert.deepEqual(saved.result, result);
  });

  test('server B has no key, loads the saved file and replays the same steps and diagnosis with zero model calls', async () => {
    const info = (await (await fetch(`${serverB.base}/api`)).json()) as Json;
    assert.equal(info.mode, 'setup');
    assert.equal(info.model, null);
    assert.ok(info.endpoints.includes('POST /api/trace/export'));
    assert.ok(info.endpoints.includes('POST /api/trace/load'));

    const requestsBefore = fake.requests;
    const res = await post(serverB.base, '/api/trace/load', savedText);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Json;
    assert.equal(body.ok, true, body.error);
    assert.equal(body.exportedAt, saved.exportedAt);
    const loaded = body.result as Json;

    const replay = createReplay(loaded);
    assert.equal(replay.index, 0);
    assert.equal(replay.total, result.trace.length);
    const revealed: Json[] = [];
    while (!replay.done) {
      const e = replay.next();
      assert.ok(e, 'next() reveals an event until done');
      assert.equal(replay.current(), e);
      revealed.push(e);
    }
    assert.equal(replay.next(), null, 'next() at the end returns null');

    assert.deepEqual(steps(revealed), steps(result.trace));
    assert.equal(renderTimeline(replay.visible()), renderTimeline(result.trace));
    const diagnosisHtml = renderDiagnosis(loaded);
    assert.equal(diagnosisHtml, renderDiagnosis(result));
    assert.ok(diagnosisHtml.includes('data-testid="diagnosis-item"'));
    assert.deepEqual(loaded.diagnosis, result.diagnosis);

    for (const agent of AGENTS) {
      assert.ok(revealed.some((e) => e.kind === 'agent' && e.name === agent && e.status === 'ok'), `replay has the ${agent} step`);
    }
    const chosen = revealed.find((e) => e.kind === 'tool' && e.name === TOOL && e.input?.chosenBy === 'model' && e.input?.agent === 'log_analyst');
    assert.ok(chosen, 'replay has the model-chosen grep_logs call');
    assert.deepEqual(chosen.input.args, TOOL_ARGS);
    assert.match(describeStep(chosen), /^log_analyst chose tool grep_logs/);

    assert.equal(fake.requests - requestsBefore, 0, 'the fake Gemini got no request during load and replay');

    const triageB = await post(serverB.base, '/api/triage', JSON.stringify({ files: SAMPLE_FILES }));
    assert.equal(triageB.status, 503, 'server B has no model and runs nothing');
    await triageB.arrayBuffer();
    assert.equal(fake.requests - requestsBefore, 0);
  });

  test('server B rejects broken and tampered trace files with a clear message', async () => {
    const withDigest = (file: Json): Json => {
      file.integrity = { algorithm: 'sha256', digest: resultDigest(file.result) };
      return file;
    };
    const fx = (change: (file: Json) => void, recompute = false): string => {
      const file = copy(saved);
      change(file);
      return JSON.stringify(recompute ? withDigest(file) : file);
    };
    const schemaMsg = /^Invalid trace file: the result does not match the TriageResult schema: .+\.$/;
    const cases: [string, string, RegExp][] = [
      ['bad JSON', '{not json', /^The trace file is not valid JSON\.$/],
      ['non-object', '[1,2]', /^The trace file is not a JSON object\.$/],
      ['wrong format', fx((f) => (f.format = 'other-trace')), /^Not a TriageForge trace file \(format must be "triageforge-trace"\)\.$/],
      ['bare TriageResult', JSON.stringify(saved.result), /^This is a bare run result, not a trace file\. Download the trace again with Download trace\.$/],
      ['version 1', fx((f) => (f.version = 1)), /^This trace file uses version 1, which has no integrity check\. Download the trace again\.$/],
      ['version 3', fx((f) => (f.version = 3)), /^Unsupported trace file version \(expected 2\)\.$/],
      ['missing integrity', fx((f) => delete f.integrity), /^Invalid trace file: .*integrity.*\.$/],
      ['malformed integrity (uppercase digest)', fx((f) => (f.integrity.digest = f.integrity.digest.toUpperCase())), /^Invalid trace file: .*integrity.*\.$/],
      ['malformed integrity (wrong algorithm)', fx((f) => (f.integrity.algorithm = 'md5')), /^Invalid trace file: .*integrity.*\.$/],
      ['malformed integrity (extra field)', fx((f) => (f.integrity.note = 'x')), /^Invalid trace file: .*integrity.*\.$/],
      ['extra envelope key', fx((f) => (f.comment = 'hi')), /^Invalid trace file: .*"comment".*\.$/],
      ['exportedAt not a string', fx((f) => (f.exportedAt = 5)), /^Invalid trace file: .*exportedAt.*\.$/],
      ['schema: confidence 2 (digest recomputed)', fx((f) => (f.result.diagnosis[0].confidence = 2), true), schemaMsg],
      ['schema: trace event without seq (digest recomputed)', fx((f) => delete f.result.trace[0].seq, true), schemaMsg],
      ['tampered summary with the old digest', fx((f) => (f.result.diagnosis[0].summary = 'Something else entirely.')), /^Integrity check failed: the result was changed after it was exported\.$/],
      ['reordered trace (digest recomputed)', fx((f) => f.result.trace.reverse(), true), /^Invalid trace file: trace steps must be numbered 1\.\.n in order\.$/],
      ['diagnosis rank 2 first (digest recomputed)', fx((f) => (f.result.diagnosis[0].rank = 2), true), /^Invalid trace file: diagnosis ranks must be 1\.\.n in order\.$/],
    ];
    const requestsBefore = fake.requests;
    for (const [label, text, message] of cases) {
      const res = await post(serverB.base, '/api/trace/load', text);
      const body = (await res.json()) as Json;
      assert.equal(res.status, 400, label);
      assert.equal(body.ok, false, label);
      assert.match(body.error, message, label);
      const direct = checkTraceFile(text);
      assert.equal(direct.ok, false, label);
      assert.equal(direct.ok === false && direct.error, body.error, `${label}: the route answers checkTraceFile's message`);
    }

    // Oversize body: the server stops at 10 MB with the trace 413 text.
    const big = await post(serverB.base, '/api/trace/load', ' '.repeat(MAX_TRACE_BYTES + 1));
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), { ok: false, error: 'The trace file is too large (over 10 MB).' });

    assert.equal(fake.requests - requestsBefore, 0, 'rejections call no model');
  });

  test('checkTraceFile accepts the saved file and rejects a non-string and oversize text (bytes, not characters)', () => {
    const ok = checkTraceFile(savedText);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.ok && ok.file.result, result);

    for (const value of [42, null, undefined, {}, Buffer.from('{}')]) {
      assert.deepEqual(checkTraceFile(value), { ok: false, status: 400, error: 'The trace file is not text.' });
    }
    const tooLarge = { ok: false, status: 413, error: 'The trace file is too large (over 10 MB).' };
    assert.deepEqual(checkTraceFile('x'.repeat(MAX_TRACE_BYTES + 1)), tooLarge);
    // 'é' is 2 bytes in UTF-8: few enough characters, too many bytes.
    const multibyte = 'é'.repeat(MAX_TRACE_BYTES / 2 + 1);
    assert.ok(multibyte.length < MAX_TRACE_BYTES);
    assert.deepEqual(checkTraceFile(multibyte), tooLarge);
    // Exactly at the limit is not oversize (it fails later as bad JSON).
    const atLimit = checkTraceFile('x'.repeat(MAX_TRACE_BYTES));
    assert.equal(atLimit.ok === false && atLimit.status, 400);
    // Never throws, even on odd JSON.
    for (const text of ['null', '"str"', '1', 'true', '{"__proto__":{"format":"triageforge-trace"}}', '[]'.repeat(3)]) {
      const out = checkTraceFile(text);
      assert.equal(out.ok, false, text);
    }
  });

  test('export rejects bad JSON, a missing result and a schema-invalid result with 400', async () => {
    const bad: [string, string, RegExp][] = [
      ['bad JSON', '{nope', /valid JSON/],
      ['non-object', '"x"', /JSON object/],
      ['missing result', '{}', /result/],
      ['schema-invalid result', JSON.stringify({ result: { ...copy(result), runId: 7 } }), /^Cannot export: the run result does not match the TriageResult schema: .+/],
      ['result not an object', JSON.stringify({ result: 'x' }), /^Cannot export: the run result does not match the TriageResult schema: /],
    ];
    for (const [label, text, message] of bad) {
      const res = await post(serverB.base, '/api/trace/export', text);
      const body = (await res.json()) as Json;
      assert.equal(res.status, 400, label);
      assert.equal(typeof body.error, 'string', label);
      assert.match(body.error, message, label);
    }
  });

  test('export works in setup mode too, and both routes answer 405 to other methods', async () => {
    const res = await post(serverB.base, '/api/trace/export', JSON.stringify({ result }));
    assert.equal(res.status, 200);
    const file = (await res.json()) as Json;
    assert.equal(file.integrity.digest, saved.integrity.digest, 'the digest depends only on the result');
    for (const path of ['/api/trace/export', '/api/trace/load']) {
      const get = await fetch(`${serverB.base}${path}`);
      assert.equal(get.status, 405, path);
      assert.equal(get.headers.get('allow'), 'POST');
      await get.arrayBuffer();
    }
  });
});

describe('canonicalJson, resultDigest and buildTraceFile', () => {
  test('canonicalJson: key order does not matter, array order does, undefined is dropped', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, 1], c: 'x' } }), '{"a":{"c":"x","d":[3,1]},"b":1}');
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
    assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
    assert.equal(canonicalJson([undefined, 1]), '[null,1]');
    assert.equal(canonicalJson('é"\n'), JSON.stringify('é"\n'));
    assert.equal(canonicalJson(null), 'null');
    assert.equal(canonicalJson(1.5), '1.5');
  });

  test('canonicalJson keeps a __proto__ key as data and pollutes nothing', () => {
    const parsed = JSON.parse('{"z":1,"__proto__":{"polluted":true},"a":2}');
    assert.equal(canonicalJson(parsed), '{"__proto__":{"polluted":true},"a":2,"z":1}');
    assert.equal(({} as Json).polluted, undefined);
    assert.notEqual(resultDigest(parsed), resultDigest({ z: 1, a: 2 }));
  });

  test('resultDigest is sha256 hex of the canonical text, independent of key order', () => {
    const r = minimalResult();
    const reordered = Object.fromEntries(Object.entries(r).reverse());
    assert.match(resultDigest(r), /^[0-9a-f]{64}$/);
    assert.equal(resultDigest(r), resultDigest(reordered));
    assert.notEqual(resultDigest(r), resultDigest({ ...r, runId: 'run-abd' }));
  });

  test('buildTraceFile wraps a deep copy with the digest', () => {
    const r = minimalResult();
    const file = buildTraceFile(r as never, new Date('2026-12-23T10:00:00.000Z'));
    assert.equal(TRACE_FORMAT, 'triageforge-trace');
    assert.equal(TRACE_FILE_VERSION, 2);
    assert.equal(file.format, TRACE_FORMAT);
    assert.equal(file.version, 2);
    assert.equal(file.exportedAt, '2026-12-23T10:00:00.000Z');
    assert.deepEqual(file.integrity, { algorithm: 'sha256', digest: resultDigest(r) });
    assert.deepEqual(file.result, r);
    assert.notEqual(file.result, r);
    r.trace[0].name = 'changed';
    assert.equal((file.result as Json).trace[0].name, 'router');
  });

  test('the server and browser limits and file names agree', () => {
    assert.equal(SERVER_MAX_TRACE_BYTES, MAX_TRACE_BYTES);
    assert.equal(MAX_TRACE_BYTES, 10 * 1024 * 1024);
    for (const r of [{ runId: 'run-1a2b_C' }, { runId: '../x/<y>.z' }, { runId: '/..:<>' }, { runId: 7 }, {}, null, undefined, 'x']) {
      assert.equal(serverTraceFileName(r), traceFileName(r), JSON.stringify(r));
    }
  });

  test('public/replay.js no longer builds or parses trace files', () => {
    for (const name of ['buildTraceFile', 'parseTraceFile', 'TRACE_FORMAT', 'TRACE_FILE_VERSION']) {
      assert.equal(name in replayModule, false, name);
    }
  });
});

describe('createReplay', () => {
  test('steps in seq order with prev, reset and toEnd edge cases', () => {
    const replay = createReplay(minimalResult());
    assert.equal(replay.total, 3);
    assert.equal(replay.index, 0);
    assert.equal(replay.done, false);
    assert.equal(replay.current(), null);
    assert.deepEqual(replay.visible(), []);
    assert.equal(replay.prev(), null, 'prev() at 0 stays at 0');
    assert.equal(replay.index, 0);

    assert.equal(replay.next().seq, 1);
    assert.equal(replay.next().seq, 2);
    assert.deepEqual(replay.visible().map((e: Json) => e.seq), [1, 2]);
    assert.equal(replay.prev().seq, 1, 'prev() returns the new current event');
    assert.equal(replay.prev(), null, 'prev() that reaches 0 returns null');
    assert.equal(replay.index, 0);

    replay.toEnd();
    assert.equal(replay.index, 3);
    assert.equal(replay.done, true);
    assert.equal(replay.current().seq, 3);
    assert.equal(replay.next(), null);
    assert.equal(replay.index, 3);

    replay.reset();
    assert.equal(replay.index, 0);
    assert.equal(replay.done, false);
    assert.equal(replay.current(), null);
  });

  test('an empty trace is done at once', () => {
    const replay = createReplay(minimalResult({ trace: [] }));
    assert.equal(replay.total, 0);
    assert.equal(replay.done, true);
    assert.equal(replay.next(), null);
    assert.equal(replay.prev(), null);
  });
});

describe('traceFileName and describeStep', () => {
  test('traceFileName keeps only safe characters and falls back to run', () => {
    assert.equal(traceFileName({ runId: 'run-1a2b_C' }), 'triageforge-trace-run-1a2b_C.json');
    assert.equal(traceFileName({ runId: '../x/<y>.z' }), 'triageforge-trace-xyz.json');
    assert.equal(traceFileName({ runId: '/..:<>' }), 'triageforge-trace-run.json');
    assert.equal(traceFileName({}), 'triageforge-trace-run.json');
    assert.equal(traceFileName(null), 'triageforge-trace-run.json');
  });

  test('describeStep labels', () => {
    assert.equal(describeStep({ seq: 1, kind: 'agent', name: 'router', status: 'ok', model: 'gemini-3.8-flash' }), 'router agent answered (gemini-3.8-flash)');
    assert.equal(describeStep({ seq: 1, kind: 'agent', name: 'router', status: 'ok' }), 'router agent answered');
    assert.equal(
      describeStep({ seq: 2, kind: 'tool', name: 'grep_logs', status: 'ok', input: { agent: 'log_analyst', call: 1, chosenBy: 'model', args: {} } }),
      'log_analyst chose tool grep_logs (call 1)',
    );
    assert.equal(describeStep({ seq: 3, kind: 'tool', name: 'grep_logs', status: 'ok', input: { patterns: [] } }), 'tool grep_logs returned ok');
    assert.equal(describeStep({ seq: 4, kind: 'guardrail', name: 'model_retry', status: 'retried', output: { agent: 'log_analyst' } }), 'guardrail model_retry (log_analyst)');
  });
});

describe('GET /replay.js', () => {
  let served: Served;
  before(async () => {
    served = await serve(createServer());
  });
  after(async () => {
    await served?.close();
  });

  test('is served as javascript', async () => {
    const res = await fetch(`${served.base}/replay.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /javascript/);
    const body = await res.text();
    assert.ok(body.includes('export function createReplay'));
  });
});
