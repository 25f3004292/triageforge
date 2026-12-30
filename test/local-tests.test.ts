// Local test triage (`npm run triage -- --repo <path> --test "<cmd>"`): the fixture project
// fixtures/tiny-failing has one failing test (add() returns a - b). Its real test run is
// captured and sent through triage() to a LOCAL fake Gemini HTTP server (node:http on
// 127.0.0.1, port 0; no real network, no real key) that answers each agent by its system text.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { MISSING_KEY_MESSAGE } from '../src/models/geminiTriageModel.ts';
import {
  MAX_SOURCE_CHARS,
  buildLocalTriageInput,
  buildTestTriageFiles,
  collectFullSourceFiles,
  collectSourceFiles,
  runLocalTestTriage,
  runUserTests,
} from '../src/localTests.ts';
import { parseLocalArgs, runCli } from '../src/cli.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/tiny-failing/', import.meta.url));
const KEY = 'test-key-not-real';
const NODE = `"${process.execPath}"`;
const FAILING_CMD = `${NODE} --test checks/math-check.mjs`;
const PASSING_CMD = `${NODE} --test --test-name-pattern=multiply checks/math-check.mjs`;
const SUMMARY = 'add() in src/math.mjs returns a - b instead of a + b, so add(2, 3) gives -1.';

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

function firstError(input: Json): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}

/** Final JSON answers of the stand-in agents (valid for src/schema/schemas.ts). */
const ANSWERS: Record<AgentName, (input: Json) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['other'],
    focusServices: ['tests'],
    rationale: 'One failing unit test.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'tests', signal: 'add test fails', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'The add test fails; multiply passes.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: 'other', service: 'tests', summary: SUMMARY, confidence: 0.9, evidence: [ev(firstError(input))] }],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({
      hypothesisIndex: i,
      title: 'Fix add in src/math.mjs',
      steps: ['In src/math.mjs change `return a - b;` in add to `return a + b;`.'],
      risk: 'low',
    })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['The failing test calls add.'] })),
  }),
};

interface Call {
  agent: AgentName | undefined;
  raw: string;
}

interface FakeGemini {
  baseUrl: string;
  calls: Call[];
  problems: string[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', calls: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const fail = (msg: string): void => {
        fake.problems.push(msg);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
      };
      let body: Json;
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        fake.calls.push({ agent: undefined, raw });
        return fail('body is not JSON');
      }
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      fake.calls.push({ agent, raw });
      if (req.headers['x-goog-api-key'] !== KEY) return fail('wrong or missing x-goog-api-key');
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

/** process.env without any Gemini settings, so the tests never see a real key. */
function baseEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(TRIAGEFORGE_|GEMINI_)/i.test(k)) delete env[k];
  }
  // This file itself runs under `node --test`; a nested `node --test` seeing this
  // variable would skip its files, so the fixture's tests get a clean context.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function capture(): { out: string[]; err: string[]; deps: { out: (t: string) => void; err: (t: string) => void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { out: (t) => out.push(t), err: (t) => err.push(t) } };
}

describe('runLocalTestTriage on the tiny failing project', () => {
  let fake: FakeGemini;
  before(async () => {
    fake = await startFakeGemini();
  });
  after(async () => {
    await fake.close();
  });

  test('real failing test run -> ranked diagnosis naming add, with the real output and source sent to Gemini', async () => {
    fake.calls.length = 0;
    const io = capture();
    const code = await runLocalTestTriage(
      { repo: FIXTURE, test: FAILING_CMD },
      { ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY },
      { ...io.deps, baseUrl: fake.baseUrl },
    );
    assert.equal(code, 0, io.err.join('\n'));
    assert.deepEqual(fake.problems, []);
    const result = JSON.parse(io.out.join('\n')) as Json;
    const diagnosis = result.diagnosis as Json[];
    assert.ok(Array.isArray(diagnosis) && diagnosis.length >= 1);
    assert.equal(diagnosis[0].rank, 1);
    assert.match(`${diagnosis[0].summary} ${JSON.stringify(diagnosis[0].evidence)}`, /\badd\b/);
    assert.ok(io.err.some((l) => l.startsWith('Running tests: ')), io.err.join('\n'));
    assert.ok(io.err.some((l) => l.startsWith('Top diagnosis: ') && l.includes('add')), io.err.join('\n'));

    // All five agents ran against the fake.
    for (const agent of Object.values(AGENT_BY_SYSTEM)) assert.ok(fake.calls.some((c) => c.agent === agent), `${agent} called Gemini`);
    const sent = fake.calls.map((c) => c.raw).join('\n');
    // The real failing test output (not text written by this test) ...
    assert.match(sent, /AssertionError|!== 5|expected: 5/);
    // ... and the source under test, found by following the test file's import.
    assert.ok(sent.includes('a - b'), 'the source of src/math.mjs reached Gemini');
    assert.ok(!sent.includes(KEY), 'the key is never in a request body');
    // The full sources went in as TriageInput.sources: the root-cause agent sees them listed.
    const rootCall = fake.calls.find((c) => c.agent === 'root_cause');
    assert.ok(rootCall, 'root_cause called Gemini');
    const rootInput = promptInput((JSON.parse(rootCall.raw) as Json).contents[0].parts[0].text);
    const listed = ((rootInput.sourceFiles ?? []) as { path: string }[]).map((f) => f.path);
    assert.ok(listed.includes('src/math.mjs'), `sourceFiles lists src/math.mjs: ${JSON.stringify(listed)}`);
  });

  test('passing tests: exit 0 and no Gemini request', async () => {
    fake.calls.length = 0;
    const io = capture();
    const code = await runLocalTestTriage(
      { repo: FIXTURE, test: PASSING_CMD },
      { ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY },
      { ...io.deps, baseUrl: fake.baseUrl },
    );
    assert.equal(code, 0, io.err.join('\n'));
    assert.deepEqual(io.out, ['All tests passed; nothing to triage.']);
    assert.equal(fake.calls.length, 0);
  });

  test('no key: exit 2 and the test command is not run', async () => {
    fake.calls.length = 0;
    const dir = mkdtempSync(join(tmpdir(), 'tf-nokey-'));
    try {
      const io = capture();
      const cmd = `${NODE} -e "require('fs').writeFileSync('marker.txt','ran')"`;
      const code = await runLocalTestTriage({ repo: dir, test: cmd }, baseEnv(), { ...io.deps, baseUrl: fake.baseUrl });
      assert.equal(code, 2);
      assert.deepEqual(io.err, [MISSING_KEY_MESSAGE]);
      assert.equal(existsSync(join(dir, 'marker.txt')), false, 'the test command did not run');
      assert.equal(fake.calls.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('missing repo or empty command: exit 2 without running anything', async () => {
    const env = { ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY };
    const io = capture();
    assert.equal(await runLocalTestTriage({ repo: join(FIXTURE, 'does-not-exist'), test: FAILING_CMD }, env, io.deps), 2);
    assert.equal(await runLocalTestTriage({ repo: FIXTURE, test: '   ' }, env, io.deps), 2);
    assert.ok(!io.err.some((l) => l.startsWith('Running tests: ')));
  });
});

describe('runUserTests', () => {
  test('the Gemini key variables are not passed to the test process', async () => {
    const cmd = `${NODE} -e "console.log('G=' + process.env.GEMINI_API_KEY + ' T=' + process.env.TRIAGEFORGE_GEMINI_API_KEY + ' O=' + process.env.TF_OTHER)"`;
    const run = await runUserTests(FIXTURE, cmd, {
      env: { ...baseEnv(), GEMINI_API_KEY: KEY, TRIAGEFORGE_GEMINI_API_KEY: KEY, TF_OTHER: 'kept' },
    });
    assert.equal(run.exitCode, 0, run.output);
    assert.match(run.output, /G=undefined T=undefined O=kept/);
    assert.ok(!run.output.includes(KEY));
  });

  test('a failing command does not throw and its output is captured', async () => {
    const run = await runUserTests(FIXTURE, FAILING_CMD, { env: baseEnv() });
    assert.notEqual(run.exitCode, 0);
    assert.equal(run.timedOut, false);
    assert.match(run.output, /AssertionError|not ok/);
  });

  test('timeout kills the process quickly', async () => {
    const started = Date.now();
    const run = await runUserTests(FIXTURE, `${NODE} -e "setTimeout(() => {}, 60000)"`, { timeoutMs: 500 });
    assert.equal(run.timedOut, true);
    assert.ok(Date.now() - started < 15000, `took ${Date.now() - started} ms`);
  });
});

describe('collectSourceFiles', () => {
  test('follows the test file import to the source under test', async () => {
    const url = pathToFileURL(join(FIXTURE, 'checks', 'math-check.mjs')).href;
    const files = await collectSourceFiles(FIXTURE, `    at TestContext.<anonymous> (${url}:10:10)\n`);
    assert.deepEqual(files.map((f) => f.path), ['checks/math-check.mjs', 'src/math.mjs']);
    assert.ok(files[1].content.includes('a - b'));
  });

  test('ignores files outside the repo and under node_modules; caps and truncates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tf-collect-'));
    try {
      const repo = join(root, 'repo');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true });
      writeFileSync(join(repo, 'src', 'a.js'), 'x'.repeat(50));
      writeFileSync(join(repo, 'src', 'b.py'), 'print(1)\n');
      writeFileSync(join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
      writeFileSync(join(root, 'outside.js'), 'secret\n');
      const output = [
        `Error: boom`,
        `    at f (${join(repo, 'node_modules', 'dep', 'index.js')}:1:1)`,
        `    at g (${join(root, 'outside.js')}:1:1)`,
        `    at h (../outside.js:1:1)`,
        `    at i (src/a.js:3:7)`,
        `  File "src/b.py", line 1, in <module>`,
      ].join('\n');
      const files = await collectSourceFiles(repo, output, { maxChars: 10 });
      assert.deepEqual(files.map((f) => f.path), ['src/a.js', 'src/b.py']);
      assert.equal(files[0].content.length, 10);
      assert.deepEqual((await collectSourceFiles(repo, output, { maxFiles: 1 })).map((f) => f.path), ['src/a.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('buildTestTriageFiles: test-output.log first, then one safely named attachment per source', () => {
    const files = buildTestTriageFiles(
      { repo: FIXTURE, command: 'npm test', exitCode: 1, signal: null, timedOut: false, durationMs: 5, output: 'not ok 2 - add\nok 1 - multiply', truncated: false },
      [{ path: 'src/math.mjs', content: 'return a - b;' }],
    );
    assert.deepEqual(files.map((f) => f.name), ['test-output.log', 'source__src__math.mjs']);
    assert.match(files[0].content, /^Command: npm test\nExit code: 1\nTimed out: no/);
    assert.match(files[0].content, /Z ERROR \[tests\] not ok 2 - add/);
    assert.match(files[0].content, /\nok 1 - multiply/);
  });

  test('buildLocalTriageInput: attachments cut to 4000 chars, sources keep the full text; no sources when none', () => {
    const run = { repo: FIXTURE, command: 'npm test', exitCode: 1, signal: null, timedOut: false, durationMs: 5, output: 'not ok 1 - add', truncated: false };
    const long = 'x'.repeat(MAX_SOURCE_CHARS + 500);
    const input = buildLocalTriageInput(run, [{ path: 'src/math.mjs', content: long }]);
    assert.deepEqual(input.files.map((f) => f.name), ['test-output.log', 'source__src__math.mjs']);
    assert.equal(input.files[1]!.content.length, MAX_SOURCE_CHARS);
    assert.deepEqual(input.sources, [{ path: 'src/math.mjs', content: long }]);
    assert.equal('sources' in buildLocalTriageInput(run, []), false);
  });

  test('collectFullSourceFiles keeps the full text and skips binary files', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tf-full-'));
    try {
      mkdirSync(join(repo, 'src'));
      mkdirSync(join(repo, '.venv'));
      writeFileSync(join(repo, 'src', 'big.js'), 'y'.repeat(MAX_SOURCE_CHARS * 2));
      writeFileSync(join(repo, 'src', 'bin.js'), Buffer.from([0x61, 0x00, 0x62]));
      writeFileSync(join(repo, '.venv', 'x.py'), 'print(1)\n');
      const output = '    at a (src/big.js:1:1)\n    at b (src/bin.js:1:1)\n  File ".venv/x.py", line 1\n';
      const files = await collectFullSourceFiles(repo, output);
      assert.deepEqual(files.map((f) => f.path), ['src/big.js']);
      assert.equal(files[0]!.content.length, MAX_SOURCE_CHARS * 2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('runCli --repo/--test', () => {
  test('parses both forms and rejects a missing value, a missing flag or positional files', async () => {
    assert.deepEqual(parseLocalArgs(['--repo', 'r', '--test', 'npm test']), { repo: 'r', test: 'npm test' });
    assert.deepEqual(parseLocalArgs(['--repo=r', '--test=npm test']), { repo: 'r', test: 'npm test' });
    const errs: string[] = [];
    const deps = { out: () => {}, err: (t: string) => errs.push(t) };
    const env = { ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY };
    assert.equal(await runCli(['--repo', FIXTURE, '--test'], env, deps), 2);
    assert.equal(await runCli(['--repo', FIXTURE], env, deps), 2);
    assert.equal(await runCli(['--test=npm test'], env, deps), 2);
    assert.equal(await runCli(['--repo', FIXTURE, '--test', 'npm test', 'api.log'], env, deps), 2);
    assert.equal(await runCli(['--repo=', '--test=npm test'], env, deps), 2);
    assert.equal(await runCli(['--repo', FIXTURE, '--test', 'npm test', '--src', 'src'], env, deps), 2);
    assert.equal(await runCli(['--src=src', '--repo', FIXTURE, '--test', 'npm test'], env, deps), 2);
    assert.ok(errs.every((e) => e.includes('--repo <path> --test')));
  });

  test('runs the local triage through runCli', async () => {
    const io = capture();
    const code = await runCli(['--repo', FIXTURE, '--test', PASSING_CMD], { ...baseEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY }, io.deps);
    assert.equal(code, 0, io.err.join('\n'));
    assert.deepEqual(io.out, ['All tests passed; nothing to triage.']);
  });
});
