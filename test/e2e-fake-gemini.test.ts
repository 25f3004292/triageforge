// End to end: the real server (`node src/serve.ts`, as `npm start` runs it) against a
// LOCAL fake Gemini HTTP server (node:http on 127.0.0.1, port 0; no real network, no
// real key). The server is pointed at the fake with TRIAGEFORGE_GEMINI_BASE_URL.
// Live case: a sample log is pasted as text, the log analyst's first reply is a Gemini
// functionCall (grep_logs), the server runs the tool and sends a functionResponse, and
// the response is a ranked diagnosis with a trace for all five agents and the tool call.
// No-key case: setup mode, POST /api/triage answers 503 and the fake gets no request.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETUP_MESSAGE } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'test-key-not-real';
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');
const CATEGORY = 'resource-exhaustion';
const SUMMARY = 'Postgres connection slots exhausted by the api pools after WORKERS went from 4 to 16.';
const TOOL = 'grep_logs';
const TOOL_ARGS = { patterns: ['remaining connection slots'], max: 3 };
const START_TIMEOUT_MS = 15000;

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

/** Final JSON answers of the stand-in agents (valid for src/schema/schemas.ts). */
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

// ---------- fake Gemini ----------

interface Call {
  agent: AgentName | undefined;
  url: string;
  key: string | undefined;
  body: Json;
}

interface FakeGemini {
  baseUrl: string;
  calls: Call[];
  /** Problems seen while serving (asserted by the tests, not thrown in the handler). */
  problems: string[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', calls: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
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
        fake.calls.push({ agent: undefined, url: req.url ?? '', key: undefined, body: {} });
        fail('body is not JSON');
        return;
      }
      const key = req.headers['x-goog-api-key'];
      const call: Call = {
        agent: AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text],
        url: req.url ?? '',
        key: typeof key === 'string' ? key : undefined,
        body,
      };
      fake.calls.push(call);
      if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(call.url)) return fail(`unexpected ${req.method} ${call.url}`);
      if (call.key !== KEY) return fail('wrong or missing x-goog-api-key');
      if (!call.agent) return fail('systemInstruction is not one of the five agents');

      let parts: unknown[];
      try {
        const turns = (body.contents as unknown[]).length;
        if (call.agent === 'log_analyst' && turns === 1) {
          const declared = (body.tools?.[0]?.functionDeclarations ?? []).map((d: Json) => d.name);
          if (!declared.includes(TOOL)) return fail(`${TOOL} is not declared for log_analyst`);
          parts = [{ functionCall: { name: TOOL, args: TOOL_ARGS, id: 'call-1' } }];
        } else {
          parts = [{ text: JSON.stringify(ANSWERS[call.agent](promptInput(body.contents[0].parts[0].text))) }];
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
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  fake.baseUrl = `http://127.0.0.1:${addr.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

// ---------- the real server as a child process ----------

interface Served {
  child: ChildProcess;
  baseUrl: string;
  output: () => string;
}

function baseEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_BASE_URL;
  delete env.TRIAGEFORGE_MODEL;
  env.PORT = '0';
  env.HOST = '127.0.0.1';
  env.TRIAGEFORGE_RUNS_PER_DAY = '0';
  env.TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY = '0';
  return env;
}

function startServer(env: Record<string, string | undefined>): Promise<Served> {
  const child = spawn(process.execPath, ['src/serve.ts'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const output = (): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  return new Promise<Served>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start in ${START_TIMEOUT_MS} ms\n${output()}`)), START_TIMEOUT_MS);
    child.stderr!.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.stdout!.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
      const m = /TriageForge listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ child, baseUrl: m[1], output });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${code} before listening\n${output()}`));
    });
  });
}

async function stopServer(served: Served | undefined): Promise<void> {
  if (!served || served.child.exitCode !== null || served.child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => served.child.once('exit', () => resolve()));
  served.child.kill('SIGTERM');
  const timer = setTimeout(() => served.child.kill('SIGKILL'), 3000);
  await exited;
  clearTimeout(timer);
}

function pastedBody(): string {
  // public/app.js sends pasted text as one file named pasted.log.
  return JSON.stringify({ files: [{ name: 'pasted.log', content: SAMPLE_LOG }] });
}

// ---------- tests ----------

describe('node src/serve.ts against a fake Gemini (live mode)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  before(async () => {
    fake = await startFakeGemini();
    served = await startServer({ ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY, TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
  });

  test('GET /health reports live mode', async () => {
    const res = await fetch(`${served!.baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Json;
    assert.equal(body.mode, 'live');
    assert.equal(body.setup, undefined);
  });

  test('pasted log: ranked diagnosis, trace for all five agents and the model tool call', async () => {
    const res = await fetch(`${served!.baseUrl}/api/triage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: pastedBody(),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${text}\n${served!.output()}`);
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');
    const result = JSON.parse(text) as Json;

    // Ranked diagnosis with the fake root_cause's answer on top.
    const diagnosis = result.diagnosis as Json[];
    assert.ok(Array.isArray(diagnosis) && diagnosis.length >= 1, text);
    assert.deepEqual(diagnosis.map((d) => d.rank), diagnosis.map((_, i) => i + 1));
    assert.equal(diagnosis[0].category, CATEGORY);
    assert.equal(diagnosis[0].summary, SUMMARY);
    assert.equal(diagnosis[0].verification?.verdict, 'confirmed');
    assert.ok(diagnosis[0].fix, 'the top hypothesis has a fix');

    // Trace events for all five agents.
    const trace = result.trace as Json[];
    assert.ok(Array.isArray(trace));
    for (const agent of AGENTS) {
      assert.ok(
        trace.some((e) => e.kind === 'agent' && e.name === agent && e.status === 'ok'),
        `trace has an ok agent event for ${agent}`,
      );
    }

    // The model's own tool call is a trace step.
    const toolSteps = trace.filter((e) => e.kind === 'tool' && e.input?.chosenBy === 'model');
    assert.ok(toolSteps.length >= 1, 'at least one model-chosen tool step');
    const step = toolSteps.find((e) => e.name === TOOL && e.input?.agent === 'log_analyst');
    assert.ok(step, JSON.stringify(toolSteps));
    assert.equal(step.status, 'ok');
    assert.deepEqual(step.input.args, TOOL_ARGS);

    // The fake got the functionResponse turn, carrying the tool result.
    const la = fake.calls.filter((c) => c.agent === 'log_analyst');
    assert.ok(la.length >= 2, 'log_analyst made a second request after the tool call');
    const followUp = la.find((c) => (c.body.contents as Json[]).some((t) => t.parts?.some((p: Json) => p.functionResponse)));
    assert.ok(followUp, 'a request carried the functionResponse');
    const turn = (followUp.body.contents as Json[]).find((t) => t.parts?.some((p: Json) => p.functionResponse))!;
    const fr = turn.parts.find((p: Json) => p.functionResponse).functionResponse;
    assert.equal(fr.name, TOOL);
    assert.equal(fr.id, 'call-1');
    assert.ok(fr.response.total > 0, 'grep_logs found the connection errors in the pasted log');
    assert.deepEqual(step.output, fr.response);

    // Every agent reached the fake, and the key never leaks into the response.
    for (const agent of AGENTS) assert.ok(fake.calls.some((c) => c.agent === agent), `${agent} called Gemini`);
    assert.ok(!text.includes(KEY));
    assert.ok(!served!.output().includes(KEY), 'the key is never printed');
  });
});

describe('node src/serve.ts without a key (setup mode)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  before(async () => {
    fake = await startFakeGemini();
    // Base URL set on purpose: even with an endpoint configured, nothing may reach it.
    served = await startServer({ ...baseEnv(), TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
  });

  test('GET /health reports setup mode and POST /api/triage answers 503 without calling Gemini', async () => {
    const health = await fetch(`${served!.baseUrl}/health`);
    assert.equal(health.status, 200);
    const h = (await health.json()) as Json;
    assert.equal(h.mode, 'setup');
    assert.equal(h.setup, SETUP_MESSAGE);

    const res = await fetch(`${served!.baseUrl}/api/triage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: pastedBody(),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as Json;
    assert.equal(body.setup, true);
    assert.equal(body.error, SETUP_MESSAGE);
    assert.ok(served!.output().includes(SETUP_MESSAGE), 'the setup message is printed at start');
    assert.equal(fake.calls.length, 0, 'the fake Gemini got no request');
  });
});
