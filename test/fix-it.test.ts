// End to end for "Fix it": the real server (`node src/serve.ts`) against a LOCAL fake Gemini HTTP
// server. A small project zip is uploaded with the logs through POST /api/triage; the fake
// fix proposer answers with an edit for the faulty line of an uploaded file. The test takes
// fix.edits from the result, posts them with the same zip to POST /api/fix and reads the zip
// that comes back: the faulty line is changed and every other entry is byte-identical.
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
import { readZip } from '../src/tools/zip.ts';
import { makeZip } from '../tests/support/zipWriter.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const KEY = 'test-key-not-real';
const SAMPLE_LOG = readFileSync(join(repoRoot, 'data', 'samples', 'db-pool-exhaustion', 'api.log'), 'utf8');
const CATEGORY = 'resource-exhaustion';
const START_TIMEOUT_MS = 15000;
const LIMITS = { maxEntries: 100, maxUncompressed: 1_000_000 };

// The uploaded project: one folder at the top, so the agents see paths without "shop-api/".
const FAULTY_FILE = 'src/db/pool.ts';
const FAULTY_LINE = '  max: WORKERS * 25,';
const FIXED_LINE = '  max: Math.max(1, Math.floor(90 / WORKERS)),';
const PROJECT = [
  { path: 'shop-api/package.json', data: '{\n  "name": "shop-api",\n  "type": "module"\n}\n' },
  { path: 'shop-api/src/db/pool.ts', data: `const WORKERS = Number(process.env.WORKERS ?? 4);\nexport const poolConfig = {\n${FAULTY_LINE}\n  idleTimeoutMs: 10000,\n};\n` },
  { path: 'shop-api/src/server.ts', data: "import { poolConfig } from './db/pool.ts';\nconsole.log('pool', poolConfig.max);\n", method: 0 as const },
  { path: 'shop-api/README.md', data: '# shop-api\r\nSmall API used by the fix-it test.\r\n' },
];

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

/** Final JSON answers of the stand-in agents. The fix proposer copies the faulty line from the source it was given. */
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
      timelineSummary: 'The worker count went up, then connections ran out.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: CATEGORY, service: 'api', summary: 'The pool size grows with WORKERS and exhausts Postgres slots.', confidence: 0.86, evidence: [ev(firstError(input))] }],
  }),
  fix_proposer: (input) => {
    const files = (input.sourceFiles ?? []) as { path: string; text: string }[];
    const pool = files.find((f) => f.path === FAULTY_FILE);
    const line = pool?.text.split('\n').find((l) => l.includes('max:'));
    return {
      fixes: (input.hypotheses as unknown[]).map((_, i) => ({
        hypothesisIndex: i,
        title: 'Cap the pool size',
        steps: ['Cap the pool so all workers together stay under the Postgres limit.'],
        risk: 'low',
        ...(line ? { edits: [{ file: FAULTY_FILE, find: line, replace: FIXED_LINE }] } : {}),
      })),
    };
  },
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

interface FakeGemini {
  baseUrl: string;
  /** The fix proposer's input of each request. */
  fixInputs: Json[];
  problems: string[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', fixInputs: [], problems: [], close: async () => {} };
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
        return fail('body is not JSON');
      }
      if (req.headers['x-goog-api-key'] !== KEY) return fail('wrong or missing x-goog-api-key');
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      if (!agent) return fail('systemInstruction is not one of the five agents');
      let parts: unknown[];
      try {
        const input = promptInput(body.contents[0].parts[0].text);
        if (agent === 'fix_proposer') fake.fixInputs.push(input);
        parts = [{ text: JSON.stringify(ANSWERS[agent](input)) }];
      } catch (err) {
        return fail(`could not answer: ${(err as Error).message}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
      }));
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

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('Fix it: upload a project zip, get a fixed zip back', () => {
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

  test('the faulty line is changed and every other file is byte-identical', async () => {
    const zip = makeZip(PROJECT);
    const zipBase64 = zip.toString('base64');
    const res = await postJson(`${served!.baseUrl}/api/triage`, {
      files: [{ name: 'api.log', content: SAMPLE_LOG }],
      sources: [{ path: 'shop-api.zip', zipBase64 }],
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${text}\n${served!.output()}`);
    assert.deepEqual(fake.problems, []);

    // The fix proposer got the uploaded source text and proposed an edit for it.
    const fixInput = fake.fixInputs.at(-1)!;
    assert.ok((fixInput.sourceFiles as { path: string }[]).some((f) => f.path === FAULTY_FILE), JSON.stringify(fixInput.sourceFiles));
    const result = JSON.parse(text) as Json;
    const fix = result.diagnosis[0].fix as Json;
    assert.deepEqual(fix.edits, [{ file: FAULTY_FILE, find: FAULTY_LINE, replace: FIXED_LINE }]);

    const fixed = await postJson(`${served!.baseUrl}/api/fix`, { zipBase64, edits: fix.edits });
    assert.equal(fixed.status, 200, await fixed.clone().text());
    assert.equal(fixed.headers.get('content-type'), 'application/zip');
    assert.equal(fixed.headers.get('content-disposition'), 'attachment; filename="fixed.zip"');
    assert.equal(fixed.headers.get('x-fix-changed'), 'shop-api/src/db/pool.ts');

    const before = readZip(zip, LIMITS);
    const after = readZip(new Uint8Array(await fixed.arrayBuffer()), LIMITS);
    assert.deepEqual(after.map((e) => e.path), before.map((e) => e.path));
    for (let i = 0; i < before.length; i++) {
      const was = Buffer.from(before[i].data);
      const now = Buffer.from(after[i].data);
      if (before[i].path !== 'shop-api/src/db/pool.ts') {
        assert.ok(now.equals(was), `${before[i].path} is byte-identical`);
        continue;
      }
      const oldLines = was.toString('utf8').split('\n');
      const newLines = now.toString('utf8').split('\n');
      assert.equal(newLines.length, oldLines.length);
      const diff = oldLines.flatMap((l, k) => (l !== newLines[k] ? [k] : []));
      assert.deepEqual(diff, [2], 'only the faulty line differs');
      assert.equal(oldLines[2], FAULTY_LINE);
      assert.equal(newLines[2], FIXED_LINE);
    }
    assert.ok(!served!.output().includes('WORKERS * 25'), 'no code content in the server output');
  });

  test('without source files the fix proposer gets no sources and the result has no edits key', async () => {
    const res = await postJson(`${served!.baseUrl}/api/triage`, { files: [{ name: 'api.log', content: SAMPLE_LOG }] });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(fake.fixInputs.at(-1)!.sourceFiles, undefined);
    const result = JSON.parse(text) as Json;
    for (const d of result.diagnosis as Json[]) assert.ok(d.fix === null || !Object.hasOwn(d.fix, 'edits'));
  });

  test('POST /api/fix answers 422 when no edit applies and 400 for a malformed body', async () => {
    const zipBase64 = makeZip(PROJECT).toString('base64');
    const none = await postJson(`${served!.baseUrl}/api/fix`, { zipBase64, edits: [{ file: FAULTY_FILE, find: 'not in the file', replace: 'x' }] });
    assert.equal(none.status, 422);
    const body = (await none.json()) as Json;
    assert.equal(typeof body.error, 'string');
    assert.match(body.errors[0], /not found in src\/db\/pool\.ts/);

    for (const bad of [{ edits: [] }, { zipBase64: 'not base64!', edits: [{ file: 'a', find: 'b', replace: 'c' }] }, { zipBase64, edits: [{ file: 'a', find: '', replace: 'c' }] }, { zipBase64 }]) {
      const res = await postJson(`${served!.baseUrl}/api/fix`, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const get = await fetch(`${served!.baseUrl}/api/fix`);
    assert.equal(get.status, 405);
  });
});
