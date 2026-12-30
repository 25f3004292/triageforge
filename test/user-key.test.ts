// A visitor's own Gemini key, end to end: the real server (`node src/serve.ts`) against a
// LOCAL fake Gemini HTTP server (node:http on 127.0.0.1, port 0; no real network, no real key).
// The keys are random per run. A run with the X-TriageForge-Gemini-Key header must send that
// key (and never the server's) to Gemini, and the key must not show up in the response, the
// server's output, the trace export or any file written during the test. The next run without
// the header uses the server key again; setup mode accepts a user key; an error that echoes
// the key is scrubbed; a malformed header is a 400 that reaches no model.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SERVE_TS = join(repoRoot, 'src', 'serve.ts');
// Random per run, both matching /^[A-Za-z0-9_-]{20,128}$/; neither is a real key.
const USER_KEY = 'user' + randomBytes(16).toString('hex');
const SERVER_KEY = 'srv' + randomBytes(16).toString('hex');
const KEY_HEADER = 'X-TriageForge-Gemini-Key';
const BAD_KEY_MESSAGE = 'The Gemini key you entered is not valid: use the key from https://aistudio.google.com/apikey.';
// A little slack for coarse file-system clocks: more files checked, never fewer.
const TEST_START = Date.now() - 2000;
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');
const CATEGORY = 'resource-exhaustion';
const SUMMARY = 'Postgres connection slots exhausted by the api pools after WORKERS went from 4 to 16.';
const TOOL = 'grep_logs';
const TOOL_ARGS = { patterns: ['remaining connection slots'], max: 3 };
const START_TIMEOUT_MS = 15000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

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
  /** The raw request body as sent. */
  raw: string;
}

interface FakeGemini {
  baseUrl: string;
  calls: Call[];
  problems: string[];
  close(): Promise<void>;
}

interface FakeOptions {
  /** Keys the fake accepts in x-goog-api-key. */
  keys: string[];
  /** Answer every call with HTTP 400 that echoes the received key in error.message and error.details. */
  echoKeyError?: boolean;
}

async function startFakeGemini(opts: FakeOptions): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', calls: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const header = req.headers['x-goog-api-key'];
      const key = typeof header === 'string' ? header : undefined;
      const fail = (msg: string): void => {
        fake.problems.push(msg);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
      };
      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        fake.calls.push({ agent: undefined, url: req.url ?? '', key, raw });
        fail('body is not JSON');
        return;
      }
      const call: Call = { agent: AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text], url: req.url ?? '', key, raw };
      fake.calls.push(call);
      if (opts.echoKeyError) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: `API key not valid: ${key ?? '(none)'}`,
              status: 'INVALID_ARGUMENT',
              details: [{ reason: 'API_KEY_INVALID', metadata: { key: key ?? '' } }],
            },
          }),
        );
        return;
      }
      if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(call.url)) return fail(`unexpected ${req.method} ${call.url}`);
      if (key === undefined || !opts.keys.includes(key)) return fail('wrong or missing x-goog-api-key');
      if (!call.agent) return fail('systemInstruction is not one of the five agents');

      let parts: unknown[];
      try {
        const turns = (body.contents as unknown[]).length;
        if (call.agent === 'log_analyst' && turns === 1) {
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

function baseEnv(tempDir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_BASE_URL;
  delete env.TRIAGEFORGE_MODEL;
  env.PORT = '0';
  env.HOST = '127.0.0.1';
  env.TRIAGEFORGE_RUNS_PER_DAY = '0';
  env.TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY = '0';
  // Anything the server writes to a temp or home folder lands where the disk check looks.
  env.TMPDIR = tempDir;
  env.TEMP = tempDir;
  env.TMP = tempDir;
  env.HOME = tempDir;
  env.USERPROFILE = tempDir;
  return env;
}

function startServer(env: Record<string, string | undefined>): Promise<Served> {
  const child = spawn(process.execPath, [SERVE_TS], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return JSON.stringify({ files: [{ name: 'pasted.log', content: SAMPLE_LOG }] });
}

async function postTriage(served: Served, key?: string): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key !== undefined) headers[KEY_HEADER] = key;
  const res = await fetch(`${served.baseUrl}/api/triage`, { method: 'POST', headers, body: pastedBody() });
  return { status: res.status, text: await res.text() };
}

/** Files under dir (recursively, no symlinks, SKIP_DIRS skipped) changed since TEST_START. */
async function recentFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) await recentFiles(p, out);
    } else if (e.isFile()) {
      const st = await lstat(p).catch(() => null);
      if (st && st.mtimeMs >= TEST_START) out.push(p);
    }
  }
  return out;
}

/** Paths of files written during the test (repo and temp dir) that contain needle. */
async function filesContaining(needle: string, dirs: string[]): Promise<string[]> {
  const hits: string[] = [];
  for (const dir of dirs) {
    for (const file of await recentFiles(dir)) {
      const data = await readFile(file).catch(() => null);
      if (data && data.includes(needle)) hits.push(file);
    }
  }
  return hits;
}

function assertCallsCarry(calls: Call[], key: string, other: string): void {
  assert.ok(calls.length >= 1, 'at least one call reached the fake Gemini');
  for (const c of calls) {
    assert.equal(c.key, key, `${c.agent ?? '?'} sent the expected x-goog-api-key`);
    for (const k of [key, other]) {
      assert.ok(!c.url.includes(k), 'no key in the request URL');
      assert.ok(!c.raw.includes(k), 'no key in the request body');
    }
  }
}

// ---------- tests ----------

describe('user Gemini key on a live server (node src/serve.ts + fake Gemini)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let tempDir: string;
  before(async () => {
    tempDir = await mkdtemp(join(os.tmpdir(), 'triageforge-userkey-'));
    fake = await startFakeGemini({ keys: [USER_KEY, SERVER_KEY] });
    served = await startServer({ ...baseEnv(tempDir), TRIAGEFORGE_GEMINI_API_KEY: SERVER_KEY, TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test('GET /health and GET /api report live mode and userKey true', async () => {
    const h = (await (await fetch(`${served!.baseUrl}/health`)).json()) as Json;
    assert.equal(h.mode, 'live');
    assert.equal(h.userKey, true);
    const api = (await (await fetch(`${served!.baseUrl}/api`)).json()) as Json;
    assert.equal(api.mode, 'live');
    assert.equal(api.userKey, true);
  });

  test('a run with the header uses only the user key, which is not in the response, logs, trace export or disk', async () => {
    const { status, text } = await postTriage(served!, USER_KEY);
    assert.equal(status, 200, `${text}\n${served!.output()}`);
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');
    assertCallsCarry(fake.calls, USER_KEY, SERVER_KEY);
    assert.equal(fake.calls.filter((c) => c.key === SERVER_KEY).length, 0, 'the server key was not used');

    const result = JSON.parse(text) as Json;
    assert.ok(Array.isArray(result.diagnosis) && result.diagnosis.length >= 1, text);
    assert.ok(!text.includes(USER_KEY), 'the key is not in the response');

    const exported = await fetch(`${served!.baseUrl}/api/trace/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ result }),
    });
    const exportText = await exported.text();
    assert.equal(exported.status, 200, exportText);
    assert.ok(!exportText.includes(USER_KEY), 'the key is not in the trace export');

    assert.ok(!served!.output().includes(USER_KEY), 'the key is never printed');
    assert.ok(!served!.output().includes(SERVER_KEY), 'the server key is never printed');
    assert.deepEqual(await filesContaining(USER_KEY, [repoRoot, tempDir]), [], 'no file written during the test holds the key');
  });

  test('the next run without the header uses the server key again', async () => {
    const before = fake.calls.length;
    const { status, text } = await postTriage(served!);
    assert.equal(status, 200, `${text}\n${served!.output()}`);
    assertCallsCarry(fake.calls.slice(before), SERVER_KEY, USER_KEY);
  });
});

describe('user Gemini key on a setup-mode server (no server key)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let tempDir: string;
  before(async () => {
    tempDir = await mkdtemp(join(os.tmpdir(), 'triageforge-userkey-'));
    fake = await startFakeGemini({ keys: [USER_KEY] });
    served = await startServer({ ...baseEnv(tempDir), TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test('a user key runs in setup mode; without it the server still answers 503 and calls nothing', async () => {
    const h = (await (await fetch(`${served!.baseUrl}/health`)).json()) as Json;
    assert.equal(h.mode, 'setup');
    assert.equal(h.userKey, true);

    const withKey = await postTriage(served!, USER_KEY);
    assert.equal(withKey.status, 200, `${withKey.text}\n${served!.output()}`);
    assert.deepEqual(fake.problems, []);
    assertCallsCarry(fake.calls, USER_KEY, SERVER_KEY);
    assert.ok(!withKey.text.includes(USER_KEY));

    const before = fake.calls.length;
    const without = await postTriage(served!);
    assert.equal(without.status, 503, without.text);
    assert.equal((JSON.parse(without.text) as Json).setup, true);
    assert.equal(fake.calls.length, before, 'no Gemini call without a key');
    assert.ok(!served!.output().includes(USER_KEY), 'the key is never printed');
  });
});

describe('a Gemini error that echoes the user key', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let tempDir: string;
  before(async () => {
    tempDir = await mkdtemp(join(os.tmpdir(), 'triageforge-userkey-'));
    fake = await startFakeGemini({ keys: [USER_KEY, SERVER_KEY], echoKeyError: true });
    served = await startServer({ ...baseEnv(tempDir), TRIAGEFORGE_GEMINI_API_KEY: SERVER_KEY, TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test('answers 500 and logs the failure without the key', async () => {
    const { status, text } = await postTriage(served!, USER_KEY);
    assert.equal(status, 500, text);
    assert.ok(fake.calls.length >= 1, 'the fake was called');
    assert.ok(fake.calls.every((c) => c.key === USER_KEY), 'only the user key was sent');
    assert.ok(!text.includes(USER_KEY), 'the key is not in the response');
    // stderr arrives asynchronously; wait briefly for the failure line.
    for (let i = 0; i < 50 && !served!.output().includes('triage failed'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(served!.output().includes('triage failed'), served!.output());
    assert.ok(!served!.output().includes(USER_KEY), 'the key is not in stdout or stderr');
  });
});

describe('a malformed user key header', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let tempDir: string;
  before(async () => {
    tempDir = await mkdtemp(join(os.tmpdir(), 'triageforge-userkey-'));
    fake = await startFakeGemini({ keys: [SERVER_KEY] });
    served = await startServer({ ...baseEnv(tempDir), TRIAGEFORGE_GEMINI_API_KEY: SERVER_KEY, TRIAGEFORGE_GEMINI_BASE_URL: fake.baseUrl });
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const badKeys: Record<string, string> = {
    'too short': 'abc123XYZ',
    'contains a space': 'user' + randomBytes(8).toString('hex') + ' ' + randomBytes(8).toString('hex'),
    '200 characters': 'k' + randomBytes(100).toString('hex').slice(0, 199),
  };
  for (const [name, key] of Object.entries(badKeys)) {
    test(`${name}: 400, the key is not echoed and no model is called`, async () => {
      const { status, text } = await postTriage(served!, key);
      assert.equal(status, 400, text);
      assert.deepEqual(JSON.parse(text), { error: BAD_KEY_MESSAGE });
      assert.ok(!text.includes(key), 'the key is not echoed');
      assert.equal(fake.calls.length, 0, 'no Gemini call');
    });
  }
});
