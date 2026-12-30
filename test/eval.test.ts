// `node eval/run.ts` (what `npm run eval` runs) as a child process against a LOCAL
// fake Gemini HTTP server (node:http on 127.0.0.1, port 0; no real network, no real
// key). The eval is pointed at the fake with TRIAGEFORGE_EVAL_BASE_URL and writes its
// reports to a temp dir via TRIAGEFORGE_EVAL_REPORT_DIR, never to the repo's reports/.
// Live case: one row with an accuracy % per sample, the summary lines, and
// eval-report.json / eval-report.md in the temp dir.
// Two-run case: run 2 compares with run 1's (edited) report and exits 2 on a drop.
// No-key case: exit 1, the missing-key and setup messages, no report dir, no request.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MISSING_KEY_MESSAGE } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { EVAL_SETUP_MESSAGE } from '../eval/harness.ts';
import type { EvalReport, ExpectedSample } from '../eval/harness.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const samplesDir = join(repoRoot, 'data', 'samples');
const KEY = 'test-key-not-real';
// The fake always names this sample's root cause, so this sample's category and
// service checks pass deterministically; other samples may FAIL (exit code 1).
const KNOWN_SAMPLE = 'db-pool-exhaustion';
const RUN_TIMEOUT_MS = 60000;

const SAMPLE_IDS = readdirSync(samplesDir)
  .filter((n) => statSync(join(samplesDir, n)).isDirectory())
  .sort();
const KNOWN = (JSON.parse(readFileSync(join(samplesDir, KNOWN_SAMPLE, 'expected.json'), 'utf8')) as ExpectedSample).rootCause;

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

/** Final JSON answers of the stand-in agents (valid for src/schema/schemas.ts), for any sample. */
const ANSWERS: Record<AgentName, (input: Json) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: [KNOWN.category],
    focusServices: [KNOWN.service],
    rationale: 'The errors point at one service.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? KNOWN.service, signal: 'errors', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'Errors start, then requests fail.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: KNOWN.category, service: KNOWN.service, summary: KNOWN.summary, confidence: 0.8, evidence: [ev(firstError(input))] }],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Fix the cause', steps: ['Apply the fix.'], risk: 'low' })),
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
      const key = req.headers['x-goog-api-key'];
      let body: Json;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      } catch {
        fake.calls.push({ agent: undefined, url: req.url ?? '', key: typeof key === 'string' ? key : undefined });
        fail('body is not JSON');
        return;
      }
      const call: Call = {
        agent: AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text],
        url: req.url ?? '',
        key: typeof key === 'string' ? key : undefined,
      };
      fake.calls.push(call);
      if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(call.url)) return fail(`unexpected ${req.method} ${call.url}`);
      if (call.key !== KEY) return fail('wrong or missing x-goog-api-key');
      if (!call.agent) return fail('systemInstruction is not one of the five agents');

      let text: string;
      try {
        text = JSON.stringify(ANSWERS[call.agent](promptInput(body.contents[0].parts[0].text)));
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

// ---------- node eval/run.ts as a child process ----------

function baseEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_BASE_URL;
  delete env.TRIAGEFORGE_MODEL;
  delete env.TRIAGEFORGE_EVAL_BASE_URL;
  delete env.TRIAGEFORGE_EVAL_REPORT_DIR;
  return env;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runEvalCli(env: Record<string, string | undefined>): Promise<Run> {
  const child = spawn(process.execPath, ['eval/run.ts', '--bundled'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
  const [code] = (await once(child, 'exit')) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}

// ---------- tests ----------

describe('node eval/run.ts against a fake Gemini', () => {
  let fake: FakeGemini;
  const tempDirs: string[] = [];
  const freshDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'triageforge-eval-'));
    tempDirs.push(d);
    return d;
  };
  before(async () => {
    fake = await startFakeGemini();
  });
  after(async () => {
    await fake.close();
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });

  test('with a key: one row with accuracy per sample, the summary, and both report files', { timeout: RUN_TIMEOUT_MS + 10000 }, async () => {
    assert.equal(SAMPLE_IDS.length, 10, 'data/samples holds 10 samples');
    const reportDir = freshDir();
    const run = await runEvalCli({
      ...baseEnv(),
      GEMINI_API_KEY: KEY,
      TRIAGEFORGE_EVAL_BASE_URL: fake.baseUrl,
      TRIAGEFORGE_EVAL_REPORT_DIR: reportDir,
    });
    const out = `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    assert.ok(run.code === 0 || run.code === 1, out);
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');

    // One row per sample, each with PASS/FAIL and an accuracy percentage.
    const lines = run.stdout.split(/\r?\n/);
    for (const id of SAMPLE_IDS) {
      const row = lines.find((l) => l.startsWith(id + ' ') || l === id);
      assert.ok(row, `a row for ${id}\n${out}`);
      assert.match(row, /\b(PASS|FAIL)\b/, row);
      assert.match(row, /\d+(\.\d+)?%/, row);
    }
    const correct = /^Correct: (\d+)\/(\d+) \(/m.exec(run.stdout);
    assert.ok(correct, out);
    assert.equal(Number(correct[2]), SAMPLE_IDS.length);
    assert.match(run.stdout, /^Latency: mean /m, out);
    assert.ok(run.stdout.includes('Report written to:'), out);

    // Reports in the temp dir.
    const jsonPath = join(reportDir, 'eval-report.json');
    const mdPath = join(reportDir, 'eval-report.md');
    assert.ok(existsSync(jsonPath), 'eval-report.json written');
    assert.ok(existsSync(mdPath), 'eval-report.md written');
    const report = JSON.parse(readFileSync(jsonPath, 'utf8')) as EvalReport;
    assert.equal(report.samples.length, 10);
    for (const s of report.samples) {
      assert.equal(typeof s.latencyMs, 'number', s.id);
      assert.equal(typeof s.accuracy, 'number', s.id);
    }
    assert.ok(report.summary && report.summary.samples === 10, JSON.stringify(report.summary));
    assert.equal(report.summary.correct, Number(correct[1]));
    assert.equal(run.code, report.summary.correct === 10 ? 0 : 1, 'exit 1 exactly when a sample is incorrect');
    const known = report.samples.find((s) => s.id === KNOWN_SAMPLE);
    assert.ok(known, `${KNOWN_SAMPLE} is in the report`);
    assert.equal(known.error, undefined, known.error);
    assert.ok(known.checks.category && known.checks.service, JSON.stringify(known));
    assert.ok(readFileSync(mdPath, 'utf8').includes('# TriageForge eval report'));

    // Every request reached the fake with the key in the header; the key is never printed.
    assert.ok(fake.calls.length > 0, 'the fake Gemini got requests');
    assert.ok(fake.calls.every((c) => c.key === KEY), 'every request carried x-goog-api-key');
    assert.ok(!run.stdout.includes(KEY) && !run.stderr.includes(KEY), 'the key is never printed');
  });

  test('a second run compares with the previous report and exits 2 when accuracy dropped', { timeout: 2 * RUN_TIMEOUT_MS + 10000 }, async () => {
    const reportDir = freshDir();
    const env = { ...baseEnv(), GEMINI_API_KEY: KEY, TRIAGEFORGE_EVAL_BASE_URL: fake.baseUrl, TRIAGEFORGE_EVAL_REPORT_DIR: reportDir };
    const jsonPath = join(reportDir, 'eval-report.json');

    // Run 1: nothing to compare with yet.
    const run1 = await runEvalCli(env);
    const out1 = `exit ${run1.code}\nstdout:\n${run1.stdout}\nstderr:\n${run1.stderr}`;
    assert.ok(run1.code === 0 || run1.code === 1, out1);
    assert.ok(run1.stdout.includes('No previous eval report to compare with.'), out1);
    const first = JSON.parse(readFileSync(jsonPath, 'utf8')) as EvalReport;
    // Precondition: the fake names one root cause for every sample, so others are wrong.
    assert.ok(first.summary.accuracy < 1, `run 1 must get at least one sample wrong: ${JSON.stringify(first.summary)}`);

    // Pretend the previous run got every sample right.
    const baselineAt = '2026-01-01T00:00:00.000Z';
    const edited = { ...first, generatedAt: baselineAt, summary: { ...first.summary, correct: first.summary.samples, accuracy: 1 } };
    writeFileSync(jsonPath, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    // Run 2: compared, accuracy dropped -> exit 2.
    const run2 = await runEvalCli(env);
    const out2 = `exit ${run2.code}\nstdout:\n${run2.stdout}\nstderr:\n${run2.stderr}`;
    assert.equal(run2.code, 2, out2);
    assert.ok(run2.stdout.includes(`Eval change vs previous report (${baselineAt}):`), out2);
    assert.match(run2.stdout, /^ {2}Accuracy: 100\.0% -> \d+\.\d% \(-\d+\.\d pts\)$/m, out2);
    assert.match(run2.stdout, /^ {2}Time: total .+ ms -> .+ ms \(.+\), mean .+ ms -> .+ ms \(.+\)$/m, out2);
    assert.match(run2.stdout, /^ {2}Tokens: input .+ -> .+ \(.+\), output .+ -> .+ \(.+\), total .+ -> .+ \(.+\)$/m, out2);
    assert.ok(run2.stdout.indexOf('Eval change vs previous report') < run2.stdout.indexOf('Report written to:'), out2);
    assert.ok(run2.stderr.includes(`Accuracy dropped from 100.0% to `), out2);
    assert.ok(run2.stderr.includes(`compared with the previous report (${baselineAt}).`), out2);
    assert.deepEqual(fake.problems, [], 'the fake Gemini saw only well-formed requests');

    // The new report replaced the baseline.
    const second = JSON.parse(readFileSync(jsonPath, 'utf8')) as EvalReport;
    assert.notEqual(second.generatedAt, baselineAt);
    assert.ok(second.summary.accuracy < 1, JSON.stringify(second.summary));
  });

  test('without a key: exit 1, the setup message, no report dir and no request', { timeout: RUN_TIMEOUT_MS + 10000 }, async () => {
    const reportDir = join(freshDir(), 'not-created-yet');
    const callsBefore = fake.calls.length;
    const run = await runEvalCli({
      ...baseEnv(),
      TRIAGEFORGE_EVAL_BASE_URL: fake.baseUrl,
      TRIAGEFORGE_EVAL_REPORT_DIR: reportDir,
    });
    const out = `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    assert.equal(run.code, 1, out);
    assert.ok(run.stderr.includes(MISSING_KEY_MESSAGE), out);
    assert.ok(run.stderr.includes(EVAL_SETUP_MESSAGE), out);
    assert.ok(!run.stdout.includes('Report written'), out);
    assert.ok(!existsSync(reportDir), 'the report dir was not created');
    assert.equal(fake.calls.length, callsBefore, 'the fake Gemini got no request');
  });
});
