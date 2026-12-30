// Gemini quota/429 during a run: the real server (`node src/serve.ts`) against a LOCAL fake
// Gemini (node:http on 127.0.0.1, port 0) that answers every call with HTTP 429 in Google's
// error shape, a RetryInfo retryDelay of 2s and the received key inside its message. POST
// /api/triage must answer 429 with a plain message holding the retry time, quota.retryAfterSec
// and Retry-After; the real public/app.js on the fake DOM (tests/support/fakeDom.ts, not a real
// browser) must show that message in #error-message. Neither may contain the key, for the
// server's key and for a visitor's key sent in X-TriageForge-Gemini-Key.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDom } from '../tests/support/fakeDom.ts';
import { quotaErrorOf, quotaMessage } from '../src/server.ts';
import { ProviderError } from '../src/models/types.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SERVE_TS = join(repoRoot, 'src', 'serve.ts');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const appUrl = new URL('../public/app.js', import.meta.url);
// Random per run, both matching /^[A-Za-z0-9_-]{20,128}$/; neither is a real key.
const SERVER_KEY = 'srv' + randomBytes(16).toString('hex');
const USER_KEY = 'user' + randomBytes(16).toString('hex');
const KEY_HEADER = 'X-TriageForge-Gemini-Key';
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');
const START_TIMEOUT_MS = 15000;
const RETRY_TEXT = 'Try again in about 2 seconds.';

// ---------- fake Gemini: always 429 ----------

interface FakeGemini {
  baseUrl: string;
  keys: (string | undefined)[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', keys: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const header = req.headers['x-goog-api-key'];
      const key = typeof header === 'string' ? header : undefined;
      fake.keys.push(key);
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: `Quota exceeded for metric generate_content_free_tier_requests, key ${key ?? '(none)'}. Please retry in 2s.`,
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '2s' }],
          },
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

function serverEnv(tempDir: string, fakeUrl: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_MODEL;
  env.TRIAGEFORGE_GEMINI_API_KEY = SERVER_KEY;
  env.TRIAGEFORGE_GEMINI_BASE_URL = fakeUrl;
  env.PORT = '0';
  env.HOST = '127.0.0.1';
  env.TRIAGEFORGE_RUNS_PER_DAY = '0';
  env.TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY = '0';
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

// ---------- the real page on the fake DOM ----------

const g = globalThis as unknown as Record<string, unknown>;
const urlStatics = URL as unknown as Record<string, unknown>;
const saved = {
  hadDocument: Object.hasOwn(g, 'document'),
  document: g.document,
  fetch: g.fetch,
  createObjectURL: urlStatics.createObjectURL,
  revokeObjectURL: urlStatics.revokeObjectURL,
};
const realFetch = globalThis.fetch;
let loads = 0;

afterEach(() => {
  if (saved.hadDocument) g.document = saved.document;
  else delete g.document;
  g.fetch = saved.fetch;
  urlStatics.createObjectURL = saved.createObjectURL;
  urlStatics.revokeObjectURL = saved.revokeObjectURL;
});

async function waitFor(check: () => boolean, what: string, ms = 50000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

interface ApiReply {
  status: number;
  text: string;
  retryAfter: string | null;
  /** The X-TriageForge-Gemini-Key header the page sent, if any. */
  sentKey: string | null;
}

/**
 * Boots the real app.js with fetch forwarded to the real server; returns the fake DOM and the
 * raw POST /api/triage replies the page received (one run serves both the API and the page check).
 */
async function bootPage(served: Served) {
  const dom = createFakeDom(html);
  const replies: ApiReply[] = [];
  g.document = dom.document;
  urlStatics.createObjectURL = () => 'blob:fake';
  urlStatics.revokeObjectURL = () => {};
  let healthLoaded = false;
  g.fetch = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), served.baseUrl);
    const res = await realFetch(`${served.baseUrl}${url.pathname}${url.search}`, init);
    if (url.pathname === '/health') healthLoaded = true;
    if (url.pathname === '/api/triage') {
      const sentKey = new Headers(init?.headers).get(KEY_HEADER);
      replies.push({ status: res.status, text: await res.clone().text(), retryAfter: res.headers.get('retry-after'), sentKey });
    }
    return res;
  };
  loads += 1;
  await import(`${appUrl.href}?t=quota-${loads}-${Date.now()}`);
  await waitFor(() => healthLoaded && dom.elements('gemini-key-field').hidden === false, 'the /health reply');
  return { dom, replies };
}

/** Pastes a log, optionally types a visitor key, clicks Run; returns the API reply and the error shown. */
async function runOnPage(served: Served, key?: string): Promise<{ api: ApiReply; text: string; hidden: boolean }> {
  const { dom, replies } = await bootPage(served);
  dom.elements('paste-input').value = SAMPLE_LOG;
  if (key !== undefined) dom.elements('gemini-key-input').value = key;
  dom.click('run-button');
  const status = dom.elements('run-status');
  await waitFor(() => status.textContent === 'running', 'the run to start');
  await waitFor(() => status.textContent !== 'running', 'the run to finish');
  assert.equal(status.textContent, 'error');
  assert.equal(replies.length, 1, 'one POST /api/triage');
  const el = dom.elements('error-message');
  return { api: replies[0], text: String(el.textContent), hidden: Boolean(el.hidden) };
}

function assertNoKeys(text: string, what: string): void {
  assert.ok(!text.includes(SERVER_KEY), `the server key is not in ${what}`);
  assert.ok(!text.includes(USER_KEY), `the visitor key is not in ${what}`);
}

// ---------- tests ----------

describe('quotaMessage and quotaErrorOf', () => {
  test('fixed text with the retry time, singular for 1 second, a minute without a delay', () => {
    assert.equal(quotaMessage(2000), `Gemini's rate limit or quota for this API key was reached. ${RETRY_TEXT}`);
    assert.match(quotaMessage(1), /Try again in about 1 second\.$/);
    assert.match(quotaMessage(1500), /about 2 seconds\./);
    assert.match(quotaMessage(), /Try again in a minute\.$/);
  });

  test('finds a 429 or quota message in the cause chain, nothing else', () => {
    const e429 = new ProviderError('Gemini API returned HTTP 429', { status: 429, retryable: true, retryAfterMs: 2000 });
    assert.deepEqual(quotaErrorOf(e429), { retryAfterMs: 2000 });
    assert.deepEqual(quotaErrorOf(new Error('agent failed', { cause: new Error('wrap', { cause: e429 }) })), { retryAfterMs: 2000 });
    assert.deepEqual(quotaErrorOf(new Error('RESOURCE_EXHAUSTED')), {});
    assert.equal(quotaErrorOf(new ProviderError('HTTP 500', { status: 500, retryable: true })), null);
    assert.equal(quotaErrorOf(new Error('boom')), null);
    assert.equal(quotaErrorOf('boom'), null);
  });
});

describe('Gemini 429 with a retry delay on a live server (node src/serve.ts + fake Gemini)', () => {
  let fake: FakeGemini;
  let served: Served | undefined;
  let tempDir: string;
  before(async () => {
    tempDir = await mkdtemp(join(os.tmpdir(), 'triageforge-quota-'));
    fake = await startFakeGemini();
    served = await startServer(serverEnv(tempDir, fake.baseUrl));
  });
  after(async () => {
    await stopServer(served);
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  for (const [name, key] of [['server key', undefined], ['visitor key', USER_KEY]] as const) {
    test(`${name}: POST /api/triage answers 429 with the retry time and the page shows it, neither with the key`, async () => {
      const before = fake.keys.length;
      const shown = await runOnPage(served!, key);
      const { status, text, retryAfter, sentKey } = shown.api;
      assert.equal(sentKey, key ?? null, 'the page sent the visitor key header only when one was typed');
      assert.equal(status, 429, `${text}\n${served!.output()}`);
      assert.ok(fake.keys.length > before, 'the fake Gemini was called');
      assert.ok(fake.keys.slice(before).every((k) => k === (key ?? SERVER_KEY)), 'the expected key was sent to Gemini');
      const body = JSON.parse(text) as { error: string; quota: { retryAfterSec?: number } };
      assert.ok(body.error.includes(RETRY_TEXT), body.error);
      assert.ok(!body.error.includes('Quota exceeded for metric'), "Gemini's own text is not passed on");
      assert.equal(body.quota.retryAfterSec, 2);
      assert.equal(retryAfter, '2');
      assertNoKeys(text, 'the API body');

      assert.equal(shown.hidden, false, 'the error message is visible');
      assert.ok(shown.text.includes(RETRY_TEXT), shown.text);
      assert.ok(!shown.text.includes('triage failed'), shown.text);
      assertNoKeys(shown.text, 'the page message');
    });
  }

  test('the server output never holds either key', () => {
    assertNoKeys(served!.output(), 'stdout or stderr');
  });
});
