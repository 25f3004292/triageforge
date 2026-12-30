// runEval end to end on a real GeminiTriageModel against a LOCAL fake Gemini HTTP
// server (127.0.0.1, port 0; no real network). The first request gets a 429 with
// retry-after: 1, so the sample is run again; every other request gets valid agent
// JSON with usageMetadata, so tokens reach the score, the summary and the report.
// A second server's 429 carries only a RetryInfo retryDelay of 1.5s; runEval waits
// that long with its real setTimeout and real clock before the next request.
// Also: `node eval/run.ts` without a key exits 1 and writes nothing to reports/.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { MISSING_KEY_MESSAGE, createGeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { buildReport, formatTable, runEval, toMarkdown } from '../eval/harness.ts';
import type { EvalSample, ExpectedSample } from '../eval/harness.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const samplesDir = join(repoRoot, 'data', 'samples');
const reportsDir = join(repoRoot, 'reports');
const SAMPLE_ID = 'db-pool-exhaustion';
const PROMPT_TOKENS = 120;
const OUTPUT_TOKENS = 30;

function loadSample(id: string): EvalSample {
  const dir = join(samplesDir, id);
  const files: TriageFile[] = readdirSync(dir)
    .sort()
    .filter((n) => n !== 'expected.json')
    .map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }));
  const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as ExpectedSample;
  return { id, expected, files };
}

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

type Input = Record<string, any>;

function promptInput(prompt: string): Input {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  assert.ok(start >= 0 && end > start, 'prompt carries the fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Input;
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Input): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

/** Canned agent replies (valid for each agent's schema) that name the expected root cause. */
function answers(rc: ExpectedSample['rootCause']): Record<AgentName, (input: Input) => unknown> {
  return {
    router: (input) => ({
      relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
      suspectedCategories: [rc.category],
      focusServices: [rc.service],
      rationale: 'The errors point at one service.',
    }),
    log_analyst: (input) => {
      const e = firstError(input);
      return {
        findings: [{ service: e.service ?? rc.service, signal: 'errors', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
        timelineSummary: 'Errors start, then requests fail.',
      };
    },
    root_cause: (input) => ({
      hypotheses: [{ category: rc.category, service: rc.service, summary: rc.summary, confidence: 0.8, evidence: [ev(firstError(input))] }],
    }),
    fix_proposer: (input) => ({
      fixes: (input.hypotheses as unknown[]).map((_, i) => ({
        hypothesisIndex: i,
        title: 'Fix the cause',
        steps: ['Apply the fix.'],
        risk: 'low',
      })),
    }),
    verifier: (input) => ({
      verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
    }),
  };
}

interface FakeGemini {
  baseUrl: string;
  /** Status code of every request, in order. */
  statuses: number[];
  /** Date.now() at the arrival of every request, in order. */
  times: number[];
  /** What the server did not expect (it answered 400 instead). */
  problems: string[];
  close(): Promise<void>;
}

/** The first reply (always a 429): its headers and JSON body. */
interface First429 {
  headers: Record<string, string>;
  body: unknown;
}

const HEADER_429: First429 = {
  headers: { 'retry-after': '1' },
  body: { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } },
};

async function startFakeGemini(rc: ExpectedSample['rootCause'], first: First429 = HEADER_429): Promise<FakeGemini> {
  const replies = answers(rc);
  const fake: FakeGemini = { baseUrl: '', statuses: [], times: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    fake.times.push(Date.now());
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const reject = (problem: string): void => {
        fake.problems.push(problem);
        fake.statuses.push(400);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: problem, status: 'INVALID_ARGUMENT' } }));
      };
      if (!/:generateContent$/.test(req.url ?? '')) return reject(`unexpected path ${req.url}`);
      if (req.headers['x-goog-api-key'] !== 'test-key') return reject('wrong x-goog-api-key');
      if (fake.statuses.length === 0) {
        fake.statuses.push(429);
        res.writeHead(429, { 'content-type': 'application/json', ...first.headers });
        res.end(JSON.stringify(first.body));
        return;
      }
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject('request body is not JSON');
      }
      const agent = AGENT_BY_SYSTEM[body?.systemInstruction?.parts?.[0]?.text];
      if (!agent) return reject('systemInstruction is not one of the five agents');
      let answer: unknown;
      try {
        answer = replies[agent](promptInput(body.contents[0].parts[0].text));
      } catch (err) {
        return reject(`${agent}: ${err instanceof Error ? err.message : String(err)}`);
      }
      fake.statuses.push(200);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: PROMPT_TOKENS, candidatesTokenCount: OUTPUT_TOKENS },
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

describe('runEval on GeminiTriageModel against a fake Gemini server', () => {
  const sample = loadSample(SAMPLE_ID);
  let fake: FakeGemini;
  before(async () => {
    fake = await startFakeGemini(sample.expected.rootCause);
  });
  after(async () => {
    await fake.close();
  });

  test('a 429 is waited out and the sample re-run; tokens reach the score, summary and report', async () => {
    // No second-choice model, no in-call retries and one attempt per agent, so the 429
    // escapes triage() and runEval's own rate-limit retry handles it.
    const config = { ...loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: 'test-key' }), fallbackModel: '' };
    const model = createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
    const waits: number[] = [];
    let t = 0;
    const scores = await runEval([sample], {
      model,
      options: { resilience: { timeoutMs: 10000, retry: { maxRetries: 0 } }, maxAttempts: 1 },
      now: () => (t += 5),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    assert.equal(fake.statuses[0], 429);
    assert.ok(fake.statuses.slice(1).every((s) => s === 200));
    assert.equal(waits.length, 1, 'one rate-limit wait');

    const [score] = scores;
    assert.equal(score.error, undefined, score.error);
    assert.ok(score.attempts >= 2, `attempts ${score.attempts}`);
    assert.ok(score.actual, 'the second attempt produced a diagnosis');
    assert.ok(score.tokens.input > 0 && score.tokens.output > 0, JSON.stringify(score.tokens));
    // Every successful call reported the same usage.
    const ok = fake.statuses.filter((s) => s === 200).length;
    assert.deepEqual(score.tokens, { input: PROMPT_TOKENS * ok, output: OUTPUT_TOKENS * ok });

    const report = buildReport(scores, config.model, '2026-12-23T00:00:00.000Z');
    const s = report.summary;
    assert.equal(s.tokens.input, scores.reduce((a, x) => a + x.tokens.input, 0));
    assert.equal(s.tokens.output, scores.reduce((a, x) => a + x.tokens.output, 0));
    assert.equal(s.tokens.mean, (s.tokens.input + s.tokens.output) / s.samples);
    assert.equal(s.heldOut.total, sample.expected.heldOut === true ? 1 : 0);

    const md = toMarkdown(report);
    assert.ok(md.includes('| tokens in/out |'), md);
    const tok = (n: number): string => (n < 1000 ? String(n) : (n / 1000).toFixed(1) + 'k');
    assert.ok(md.includes(`${tok(score.tokens.input)}/${tok(score.tokens.output)}`), md);
    assert.ok(md.includes(`Tokens: input ${s.tokens.input}`), md);
    assert.ok(md.includes('Held-out correct:'), md);
    assert.ok(formatTable(report).includes('tokens in/out'));
    assert.deepEqual(fake.problems, []);
  });
});

describe('runEval waits the RetryInfo retryDelay of a 429 (real sleep, real clock)', () => {
  const sample = loadSample(SAMPLE_ID);
  let fake: FakeGemini;
  before(async () => {
    fake = await startFakeGemini(sample.expected.rootCause, {
      headers: {},
      body: {
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'Quota exceeded',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.5s' }],
        },
      },
    });
  });
  after(async () => {
    await fake.close();
  });

  test("a 429 with retryDelay '1.5s' and no retry-after header is waited out (~1.5 s), then the sample is scored", async () => {
    const config = { ...loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: 'test-key' }), fallbackModel: '' };
    const model = createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
    // No sleep dep: runEval's own setTimeout does the wait.
    const scores = await runEval([sample], {
      model,
      options: { resilience: { timeoutMs: 10000, retry: { maxRetries: 0 } }, maxAttempts: 1 },
      now: Date.now,
    });

    assert.deepEqual(fake.problems, []);
    assert.equal(fake.statuses[0], 429);
    assert.ok(fake.statuses.length > 1, 'the sample was run again');
    assert.ok(fake.statuses.slice(1).every((s) => s === 200), JSON.stringify(fake.statuses));
    const gap = fake.times[1] - fake.times[0];
    assert.ok(gap >= 1400 && gap < 6000, `gap between the 429 and the next request: ${gap} ms`);

    const [score] = scores;
    assert.equal(score.error, undefined, score.error);
    assert.equal(score.attempts, 2);
    assert.ok(score.actual, 'the second attempt produced a diagnosis');
    assert.equal(score.correct, true, JSON.stringify(score.checks));
  });
});

describe('node eval/run.ts without a key', () => {
  function snapshot(): string {
    if (!existsSync(reportsDir)) return 'absent';
    return readdirSync(reportsDir)
      .sort()
      .map((n) => `${n}:${statSync(join(reportsDir, n)).mtimeMs}`)
      .join(',') + `|dir:${statSync(reportsDir).mtimeMs}`;
  }

  test('exits 1, prints the missing-key message and leaves reports/ untouched', async () => {
    const before = snapshot();
    const env: Record<string, string | undefined> = { ...process.env, TRIAGEFORGE_EVAL_BASE_URL: 'http://127.0.0.1:9' };
    delete env.TRIAGEFORGE_GEMINI_API_KEY;
    delete env.GEMINI_API_KEY;
    const child = spawn(process.execPath, ['eval/run.ts'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    const [code] = (await once(child, 'exit')) as [number | null];
    assert.equal(code, 1, stdout + stderr);
    assert.ok(stderr.includes(MISSING_KEY_MESSAGE), stderr);
    assert.ok(!stdout.includes('Report written'), stdout);
    assert.equal(snapshot(), before, 'reports/ was created or changed');
  });
});
