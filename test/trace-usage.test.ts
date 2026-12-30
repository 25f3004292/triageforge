// Step latency and Gemini token use, end to end: the real server (`node src/serve.ts`)
// against a LOCAL fake Gemini (node:http on 127.0.0.1, port 0; no real network, no real
// key) that returns DISTINCT usageMetadata per agent and waits a little before each reply.
// Checked in three places: the POST /api/triage result (per-step usage and durationMs,
// stats.tokens and stats.durationMs), the file from POST /api/trace/export and what
// POST /api/trace/load returns for it, and the page (renderTimeline / renderRunTotals from
// public/render.js, plus the served index.html and app.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
// @ts-ignore: plain ES module from public/, no type declarations.
import { renderTimeline, renderRunTotals, formatTokens } from '../public/render.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'test-key-not-real';
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');
const CATEGORY = 'resource-exhaustion';
const TOOL = 'grep_logs';
const TOOL_ARGS = { patterns: ['remaining connection slots'], max: 3 };
const START_TIMEOUT_MS = 15000;
/** Artificial delay of every fake reply, so each step's latency is > 0. */
const DELAY_MS = 30;
/** Timer and clock granularity slack. */
const SLACK_MS = 2;

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};
const AGENTS: AgentName[] = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];

type Json = Record<string, any>;
interface Meta { promptTokenCount: number; candidatesTokenCount: number; thoughtsTokenCount?: number }

/** usageMetadata per agent; log_analyst has one for its functionCall turn and one for its final turn. */
const USAGE: Record<AgentName, Meta | { tool: Meta; final: Meta }> = {
  router: { promptTokenCount: 11, candidatesTokenCount: 3 },
  log_analyst: { tool: { promptTokenCount: 101, candidatesTokenCount: 13 }, final: { promptTokenCount: 7, candidatesTokenCount: 2 } },
  root_cause: { promptTokenCount: 23, candidatesTokenCount: 5, thoughtsTokenCount: 4 },
  fix_proposer: { promptTokenCount: 31, candidatesTokenCount: 7 },
  verifier: { promptTokenCount: 41, candidatesTokenCount: 11 },
};

/** Expected per-step usage: the tool loop sums both calls, thoughts count as output. */
const EXPECTED: Record<AgentName, { inputTokens: number; outputTokens: number }> = {
  router: { inputTokens: 11, outputTokens: 3 },
  log_analyst: { inputTokens: 101 + 7, outputTokens: 13 + 2 },
  root_cause: { inputTokens: 23, outputTokens: 5 + 4 },
  fix_proposer: { inputTokens: 31, outputTokens: 7 },
  verifier: { inputTokens: 41, outputTokens: 11 },
};
const EXPECTED_TOTAL = { input: 11 + 108 + 23 + 31 + 41, output: 3 + 15 + 9 + 7 + 11 };
/** Model requests per agent (log_analyst: functionCall turn + final turn). */
const REQUESTS: Record<AgentName, number> = { router: 1, log_analyst: 2, root_cause: 1, fix_proposer: 1, verifier: 1 };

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
    hypotheses: [{ category: CATEGORY, service: 'api', summary: 'Postgres connection slots exhausted.', confidence: 0.8, evidence: [ev(firstError(input))] }],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Lower WORKERS', steps: ['Set WORKERS back to 4.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['The signal is in the logs.'] })),
  }),
};

// ---------- fake Gemini ----------

interface FakeGemini {
  baseUrl: string;
  calls: (AgentName | undefined)[];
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
        fake.calls.push(undefined);
        return fail('body is not JSON');
      }
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      fake.calls.push(agent);
      if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(req.url ?? '')) return fail(`unexpected ${req.method} ${req.url}`);
      if (req.headers['x-goog-api-key'] !== KEY) return fail('wrong or missing x-goog-api-key');
      if (!agent) return fail('systemInstruction is not one of the five agents');

      let parts: unknown[];
      let usageMetadata: Meta;
      try {
        const turns = (body.contents as unknown[]).length;
        const u = USAGE[agent];
        if (agent === 'log_analyst' && turns === 1) {
          parts = [{ functionCall: { name: TOOL, args: TOOL_ARGS, id: 'call-1' } }];
          usageMetadata = (u as { tool: Meta }).tool;
        } else {
          parts = [{ text: JSON.stringify(ANSWERS[agent](promptInput(body.contents[0].parts[0].text))) }];
          usageMetadata = 'final' in u ? u.final : u;
        }
      } catch (err) {
        return fail(`could not answer: ${(err as Error).message}`);
      }
      const total = usageMetadata.promptTokenCount + usageMetadata.candidatesTokenCount + (usageMetadata.thoughtsTokenCount ?? 0);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
            usageMetadata: { ...usageMetadata, totalTokenCount: total },
          }),
        );
      }, DELAY_MS);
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

function serverEnv(fakeUrl: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_MODEL;
  env.TRIAGEFORGE_GEMINI_API_KEY = KEY;
  env.TRIAGEFORGE_GEMINI_BASE_URL = fakeUrl;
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

function post(base: string, path: string, body: string): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}

// ---------- assertions shared by the API result, the export and the load ----------

function agentEvents(result: Json): Json[] {
  return (result.trace as Json[]).filter((e) => e.kind === 'agent');
}

/** Per-step usage/durationMs and the totals, against the known expectations. */
function checkUsage(result: Json, label: string): void {
  const events = agentEvents(result);
  for (const agent of AGENTS) {
    const mine = events.filter((e) => e.name === agent);
    assert.equal(mine.length, 1, `${label}: one agent event for ${agent}`);
    const e = mine[0];
    assert.equal(e.status, 'ok', `${label}: ${agent} ok`);
    assert.deepEqual(e.usage, EXPECTED[agent], `${label}: ${agent} usage`);
    assert.equal(typeof e.durationMs, 'number');
    assert.ok(e.durationMs >= REQUESTS[agent] * DELAY_MS - SLACK_MS, `${label}: ${agent} durationMs ${e.durationMs} >= ${REQUESTS[agent] * DELAY_MS}`);
  }
  const sum = events.reduce(
    (acc, e) => ({ input: acc.input + e.usage.inputTokens, output: acc.output + e.usage.outputTokens }),
    { input: 0, output: 0 },
  );
  assert.deepEqual(result.stats.tokens, sum, `${label}: stats.tokens is the sum over agent events`);
  assert.deepEqual(result.stats.tokens, EXPECTED_TOTAL, `${label}: stats.tokens`);
  // fix_proposer and verifier run concurrently, so the critical path is router, log_analyst
  // (2 requests), root_cause and then one of the two: 5 delayed replies in a row.
  const sequential = REQUESTS.router + REQUESTS.log_analyst + REQUESTS.root_cause + 1;
  assert.ok(result.stats.durationMs >= sequential * DELAY_MS - SLACK_MS, `${label}: stats.durationMs ${result.stats.durationMs}`);
  const chain = ['router', 'log_analyst', 'root_cause'].map((a) => events.find((e) => e.name === a)!.durationMs);
  assert.ok(result.stats.durationMs >= chain.reduce((a, b) => a + b, 0), `${label}: the run lasts at least as long as its sequential steps`);
  const longest = Math.max(...events.map((e) => e.durationMs));
  assert.ok(result.stats.durationMs >= longest, `${label}: the run lasts at least as long as its longest step`);
}

/** Same per-step usage/durationMs and totals in both results. */
function sameNumbers(a: Json, b: Json, label: string): void {
  const pick = (r: Json) => ({
    steps: (r.trace as Json[]).map((e) => ({ seq: e.seq, kind: e.kind, name: e.name, usage: e.usage, durationMs: e.durationMs })),
    tokens: r.stats.tokens,
    durationMs: r.stats.durationMs,
  });
  assert.deepEqual(pick(b), pick(a), label);
}

// ---------- tests ----------

describe('step latency and token use: API result, exported trace and page', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let result: Json;

  before(async () => {
    fake = await startFakeGemini();
    served = await startServer(serverEnv(fake.baseUrl));
    const res = await post(served.baseUrl, '/api/triage', JSON.stringify({ files: [{ name: 'pasted.log', content: SAMPLE_LOG }] }));
    const text = await res.text();
    assert.equal(res.status, 200, `${text}\n${served.output()}`);
    result = JSON.parse(text) as Json;
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
  });

  test('POST /api/triage: per-step usage and durationMs, stats.tokens and stats.durationMs', () => {
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');
    for (const agent of AGENTS) {
      assert.equal(fake.calls.filter((a) => a === agent).length, REQUESTS[agent], `${agent} requests`);
    }
    checkUsage(result, 'api');
    // Tool steps carry latency too, but no token usage.
    for (const e of (result.trace as Json[]).filter((x) => x.kind !== 'agent')) {
      assert.equal(typeof e.durationMs, 'number');
      assert.equal(e.usage, undefined);
    }
  });

  test('POST /api/trace/export keeps the numbers and POST /api/trace/load returns them', async () => {
    const exported = await post(served!.baseUrl, '/api/trace/export', JSON.stringify({ result }));
    const text = await exported.text();
    assert.equal(exported.status, 200, text);
    const file = JSON.parse(text) as Json;
    checkUsage(file.result, 'export');
    sameNumbers(result, file.result, 'export keeps per-step usage/durationMs and the stats');

    const callsBefore = fake.calls.length;
    const loadedRes = await post(served!.baseUrl, '/api/trace/load', text);
    const body = (await loadedRes.json()) as Json;
    assert.equal(loadedRes.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true, body.error);
    checkUsage(body.result, 'load');
    sameNumbers(result, body.result, 'load returns per-step usage/durationMs and the stats');
    assert.equal(fake.calls.length, callsBefore, 'export and load call no model');
  });

  test('page: trace-tokens and trace-latency per step, run-totals in the diagnosis header', async () => {
    const html = renderTimeline(result.trace) as string;
    const items = html.split('</li>').filter((s) => s.includes('data-testid="trace-event"'));
    assert.equal(items.length, (result.trace as Json[]).length);
    for (const e of result.trace as Json[]) {
      const item = items.find((s) => s.includes(` data-seq="${e.seq}"`));
      assert.ok(item, `trace-event #${e.seq} is rendered`);
      const latency = /<span class="trace-duration" data-testid="trace-latency">([^<]*)<\/span>/.exec(item);
      assert.ok(latency, `#${e.seq} has a trace-latency span`);
      assert.equal(latency[1], `${Math.round(e.durationMs)} ms`);
      const tokens = /data-testid="trace-tokens">([^<]*)<\/span>/.exec(item);
      if (e.kind === 'agent') {
        assert.ok(tokens, `${e.name} has a trace-tokens span`);
        const u = EXPECTED[e.name as AgentName];
        assert.equal(tokens[1], `${u.inputTokens} in / ${u.outputTokens} out tokens`);
      } else {
        assert.equal(tokens, null, `#${e.seq} (${e.kind}) shows no tokens`);
      }
    }

    const totals = renderRunTotals(result.stats) as string;
    assert.match(totals, /^<p class="run-totals" data-testid="run-totals">Total: /);
    const ms = /data-testid="run-latency">([^<]*)<\/span>/.exec(totals);
    assert.ok(ms);
    assert.equal(ms[1], `${Math.round(result.stats.durationMs).toLocaleString('en-US')} ms`);
    const tok = /data-testid="run-tokens">([^<]*)<\/span>/.exec(totals);
    assert.ok(tok);
    assert.equal(tok[1], formatTokens(EXPECTED_TOTAL.input, EXPECTED_TOTAL.output));
    assert.equal(tok[1], '214 in / 45 out tokens');
    assert.equal(renderRunTotals(undefined), '');
    const noTokens = renderRunTotals({ ...result.stats, tokens: undefined }) as string;
    assert.ok(noTokens.includes('data-testid="run-latency"') && !noTokens.includes('run-tokens'));

    const page = await fetch(`${served!.baseUrl}/`);
    assert.equal(page.status, 200);
    const index = await page.text();
    assert.match(index, /<div id="run-totals" data-testid="run-totals-slot"><\/div>/);
    assert.ok(index.indexOf('id="run-totals"') < index.indexOf('id="result-meta"'), '#run-totals sits above #result-meta');
    const appRes = await fetch(`${served!.baseUrl}/app.js`);
    assert.equal(appRes.status, 200);
    const app = await appRes.text();
    assert.match(app, /renderRunTotals/);
    assert.match(app, /run-totals/);
  });
});
