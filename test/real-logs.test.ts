// Real logs end to end: the real server (`node src/serve.ts`) against a LOCAL fake Gemini
// HTTP server (node:http on 127.0.0.1, port 0; no real network, no real key) that records
// every request body.
// Case 1: pasted logs with secrets and an e-mail address. Nothing original reaches the fake,
// the response or the server output; placeholders do, and the trace lists the replacements.
// Case 2: a body over TRIAGEFORGE_MAX_BODY_BYTES gets a plain 413 and the fake gets nothing.
// Fake secret values are built by concatenation so secret scanners don't flag this file.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tooLargeMessage } from '../src/server.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'test-key-not-real';
const MAX_BODY_BYTES = 200_000;
const START_TIMEOUT_MS = 15000;
const CATEGORY = 'resource-exhaustion';
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');

// Fake secrets (never real): an AIza key (39 chars), a bearer token, a password, a Stripe-shaped key, an e-mail.
const GOOGLE_KEY = 'AIza' + 'SyD3m0Fak3K3yF0rT3st1ngOnly01234567';
const BEARER_TOKEN = 'tok' + '9f8e7d6c5b4a39281706f5e4d3c2b1a0ZZqq';
const PASSWORD = 'Hunter2' + 'Secret!';
const STRIPE_KEY = 'sk_' + 'live_' + 'a1B2c3D4e5F6g7H8i9J0';
const EMAIL = 'ops.lead' + '@' + 'example.com';
const ORIGINALS = [GOOGLE_KEY, BEARER_TOKEN, PASSWORD, STRIPE_KEY, EMAIL];

const SECRET_LINES = [
  `2026-12-21T09:07:00.000Z ERROR [api] gemini call failed key=${GOOGLE_KEY} status=403`,
  `2026-12-21T09:07:01.000Z ERROR [api] upstream rejected Authorization: Bearer ${BEARER_TOKEN}`,
  `2026-12-21T09:07:02.000Z ERROR [api] db login failed password=${PASSWORD} user=svc`,
  `2026-12-21T09:07:03.000Z WARN [api] billing retry api_key=${STRIPE_KEY}`,
  `2026-12-21T09:07:04.000Z ERROR [api] paging on-call ${EMAIL} about remaining connection slots`,
].join('\n');

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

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

/** Final JSON answers of the stand-in agents (valid for src/schema/schemas.ts); test-only. */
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

// ---------- fake Gemini: records every raw request body ----------

interface FakeGemini {
  baseUrl: string;
  /** Raw request bodies exactly as received. */
  bodies: string[];
  problems: string[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', bodies: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      fake.bodies.push(raw);
      const fail = (msg: string): void => {
        fake.problems.push(msg);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
      };
      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        return fail('body is not JSON');
      }
      if (req.headers['x-goog-api-key'] !== KEY) return fail('wrong or missing x-goog-api-key');
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      if (!agent) return fail('systemInstruction is not one of the five agents');
      let text: string;
      try {
        text = JSON.stringify(ANSWERS[agent](promptInput(body.contents[0].parts[0].text)));
      } catch (err) {
        return fail(`could not answer: ${(err as Error).message}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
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

function serverEnv(fakeUrl: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_MODEL;
  env.TRIAGEFORGE_GEMINI_API_KEY = KEY;
  env.TRIAGEFORGE_GEMINI_BASE_URL = fakeUrl;
  env.TRIAGEFORGE_MAX_BODY_BYTES = String(MAX_BODY_BYTES);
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

function postTriage(baseUrl: string, body: string): Promise<Response> {
  return fetch(`${baseUrl}/api/triage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}

// ---------- tests ----------

describe('real logs: masking before Gemini and the body limit (node src/serve.ts + fake Gemini)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  before(async () => {
    fake = await startFakeGemini();
    served = await startServer(serverEnv(fake.baseUrl));
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
  });

  test('GET /health reports live mode and the configured maxBodyBytes', async () => {
    const h = (await (await fetch(`${served!.baseUrl}/health`)).json()) as Json;
    assert.equal(h.mode, 'live');
    assert.equal(h.maxBodyBytes, MAX_BODY_BYTES);
    const api = (await (await fetch(`${served!.baseUrl}/api`)).json()) as Json;
    assert.equal(api.maxBodyBytes, MAX_BODY_BYTES);
  });

  test('pasted logs with secrets: only placeholders reach the fake Gemini; the trace lists the replacements', async () => {
    const seen = fake.bodies.length;
    // public/app.js sends pasted text as one file named pasted.log.
    const content = SAMPLE_LOG.trimEnd() + '\n' + SECRET_LINES + '\n';
    for (const s of ORIGINALS) assert.ok(content.includes(s), 'the input really contains ' + s);
    const res = await postTriage(served!.baseUrl, JSON.stringify({ files: [{ name: 'pasted.log', content }] }));
    const text = await res.text();
    assert.equal(res.status, 200, `${text}\n${served!.output()}`);
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');

    const sent = fake.bodies.slice(seen);
    assert.ok(sent.length >= 1, 'the fake Gemini received at least one request');
    for (const body of sent) {
      for (const s of ORIGINALS) assert.ok(!body.includes(s), 'a Gemini request leaks ' + s);
    }
    assert.ok(sent.some((b) => b.includes('[SECRET_')), 'a Gemini request carries a [SECRET_n] placeholder');
    assert.ok(sent.some((b) => b.includes('[EMAIL_')), 'a Gemini request carries an [EMAIL_n] placeholder');

    for (const s of ORIGINALS) {
      assert.ok(!text.includes(s), 'the response leaks ' + s);
      assert.ok(!served!.output().includes(s), 'the server output leaks ' + s);
    }

    const result = JSON.parse(text) as Json;
    const event = (result.trace as Json[]).find((e) => e.kind === 'guardrail' && e.name === 'mask_sensitive');
    assert.ok(event, 'the trace has a mask_sensitive event');
    const reps = event.output.replacements as { placeholder: string; kind: string; count: number }[];
    assert.ok(Array.isArray(reps) && reps.length > 0, JSON.stringify(event.output));
    for (const r of reps) {
      assert.deepEqual(Object.keys(r).sort(), ['count', 'kind', 'placeholder']);
      assert.match(r.placeholder, /^\[(SECRET|EMAIL|IP)_\d+\]$/);
      assert.ok(['secret', 'email', 'ip'].includes(r.kind));
      assert.ok(r.count > 0);
    }
    assert.ok(reps.some((r) => r.kind === 'secret' && r.placeholder.startsWith('[SECRET_')));
    assert.ok(reps.some((r) => r.kind === 'email' && r.placeholder.startsWith('[EMAIL_')));
    assert.ok(reps.filter((r) => r.kind === 'secret').length >= 4, JSON.stringify(reps));
    assert.ok(result.guardrails.masked.secrets >= 4);
    assert.ok(result.guardrails.masked.emails >= 1);
  });

  test('oversized body: plain 413 with the limit, and the fake Gemini gets no request', async () => {
    const seen = fake.bodies.length;
    const body = JSON.stringify({ files: [{ name: 'pasted.log', content: 'x'.repeat(MAX_BODY_BYTES + 50_000) }] });
    assert.ok(Buffer.byteLength(body) > MAX_BODY_BYTES);
    const res = await postTriage(served!.baseUrl, body);
    assert.equal(res.status, 413);
    const json = (await res.json()) as Json;
    assert.equal(json.error, tooLargeMessage(MAX_BODY_BYTES));
    assert.match(json.error, /too large/);
    assert.match(json.error, /0\.2 MB/);
    assert.deepEqual(json.limit, { maxBytes: MAX_BODY_BYTES });
    assert.equal(fake.bodies.length, seen, 'the fake Gemini received zero new requests');
  });
});
