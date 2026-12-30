// Parallel eval (TRIAGEFORGE_EVAL_CONCURRENCY): runEval on a real GeminiTriageModel against a
// LOCAL fake Gemini HTTP server (127.0.0.1, port 0; no real network) that sends each 200 reply
// after 150 ms. Concurrency 4 must finish faster than 1 with the same scores, and one 429 must
// pause every sample's requests for its retry-after. Also checks how the env var is parsed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEvalEnv } from '../src/config.ts';
import { clampEvalConcurrency, DEFAULT_EVAL_CONCURRENCY, MAX_EVAL_CONCURRENCY } from '../src/evalConcurrency.ts';
import { createGeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { runEval } from '../eval/harness.ts';
import type { EvalSample, ExpectedSample, SampleScore } from '../eval/harness.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const samplesDir = join(repoRoot, 'data', 'samples');
const API_KEY = 'test-key-not-real';
const REPLY_DELAY_MS = 150;

function loadSamples(count: number): EvalSample[] {
  return readdirSync(samplesDir)
    .filter((n) => statSync(join(samplesDir, n)).isDirectory())
    .sort()
    .slice(0, count)
    .map((id) => {
      const dir = join(samplesDir, id);
      const files: TriageFile[] = readdirSync(dir)
        .sort()
        .filter((n) => n !== 'expected.json')
        .map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }));
      const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as ExpectedSample;
      return { id, expected, files };
    });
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
  if (start < 0 || end <= start) throw new Error('prompt carries no fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Input;
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Input): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}
function serviceOf(input: Input): string {
  return firstError(input).service ?? 'app';
}

/** Valid replies for each agent's schema, derived only from that request's own input. */
const REPLIES: Record<AgentName, (input: Input) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['other'],
    focusServices: [],
    rationale: 'The errors point at one service.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: serviceOf(input), signal: 'errors', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'Errors start, then requests fail.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [{ category: 'other', service: serviceOf(input), summary: 'The first error line is the cause.', confidence: 0.6, evidence: [ev(firstError(input))] }],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Fix the cause', steps: ['Apply the fix.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

interface FakeGemini {
  baseUrl: string;
  /** performance.now() at each request's arrival, with the status it got. */
  arrivals: { at: number; status: number }[];
  /** Requests without the test key in x-goog-api-key. */
  badKey: number;
  close(): Promise<void>;
}

async function startFakeGemini(opts: { first429?: boolean } = {}): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', arrivals: [], badKey: 0, close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const at = performance.now();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        fake.arrivals.push({ at, status });
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-goog-api-key'] !== API_KEY) {
        fake.badKey++;
        json(401, { error: { code: 401, message: 'bad key', status: 'UNAUTHENTICATED' } });
        return;
      }
      if (opts.first429 && fake.arrivals.length === 0) {
        json(429, { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '1' });
        return;
      }
      let answer: unknown;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const agent = AGENT_BY_SYSTEM[body.systemInstruction.parts[0].text];
        if (!agent) throw new Error('unknown systemInstruction');
        answer = REPLIES[agent](promptInput(body.contents[0].parts[0].text));
      } catch (err) {
        json(400, { error: { code: 400, message: String(err), status: 'INVALID_ARGUMENT' } });
        return;
      }
      fake.arrivals.push({ at, status: 200 });
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
          }),
        );
      }, REPLY_DELAY_MS);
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

async function timedRun(
  samples: EvalSample[],
  baseUrl: string,
  concurrency: number,
  sleep?: (ms: number) => Promise<void>,
): Promise<{ ms: number; scores: SampleScore[] }> {
  // No second-choice model, no in-call retries and one attempt per agent (as in tests/eval-integration.test.ts).
  const model = createGeminiTriageModel({ ...loadConfig({ GEMINI_API_KEY: API_KEY }), fallbackModel: '' }, { baseUrl });
  const start = performance.now();
  const scores = await runEval(samples, {
    model,
    options: { resilience: { timeoutMs: 10000, retry: { maxRetries: 0 } }, maxAttempts: 1 },
    now: () => performance.now(),
    concurrency,
    ...(sleep ? { sleep } : {}),
  });
  return { ms: performance.now() - start, scores };
}

function withoutLatency(scores: SampleScore[]): Omit<SampleScore, 'latencyMs'>[] {
  return scores.map(({ latencyMs: _latency, ...rest }) => rest);
}

const samples = loadSamples(4);

test('concurrency 4 finishes faster than 1 with the same scores', async () => {
  assert.equal(samples.length, 4);
  const fake = await startFakeGemini();
  try {
    const one = await timedRun(samples, fake.baseUrl, 1);
    const four = await timedRun(samples, fake.baseUrl, 4);
    assert.equal(fake.badKey, 0, 'every request carried the key');
    for (const s of [...one.scores, ...four.scores]) assert.equal(s.error, undefined, `${s.id}: ${s.error}`);
    assert.deepEqual(one.scores.map((s) => s.id), samples.map((s) => s.id));
    assert.deepEqual(four.scores.map((s) => s.id), samples.map((s) => s.id));
    assert.deepEqual(withoutLatency(four.scores), withoutLatency(one.scores));
    assert.ok(four.ms < one.ms * 0.75, `concurrency 4 took ${four.ms.toFixed(0)} ms, concurrency 1 ${one.ms.toFixed(0)} ms`);
  } finally {
    await fake.close();
  }
});

test('a 429 pauses every sample until its retry-after has passed', async () => {
  const fake = await startFakeGemini({ first429: true });
  try {
    // The ProviderError reaches runEval as the AgentOutputError's cause, so it asks for the
    // server's retry-after (1 s). This sleep records that request and really waits that long.
    const waits: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      waits.push(ms);
      return new Promise((resolve) => setTimeout(resolve, ms));
    };
    const { scores } = await timedRun(samples, fake.baseUrl, 4, sleep);
    assert.deepEqual(waits, [1000], 'exactly one sleep of the retry-after for the one 429');
    assert.equal(fake.badKey, 0, 'every request carried the key');
    assert.equal(fake.arrivals[0].status, 429);
    assert.equal(fake.arrivals.filter((a) => a.status === 429).length, 1);
    const t429 = fake.arrivals[0].at;
    const during = fake.arrivals.filter((a) => a.at >= t429 + 100 && a.at <= t429 + 900);
    assert.deepEqual(during, [], 'no request arrives while the gate is closed');
    for (const s of scores) assert.equal(s.error, undefined, `${s.id}: ${s.error}`);
    assert.deepEqual(scores.map((s) => s.attempts).sort(), [1, 1, 1, 2]);
  } finally {
    await fake.close();
  }
});

test('TRIAGEFORGE_EVAL_CONCURRENCY: default 1, at most 8, invalid values mean 1', () => {
  assert.equal(DEFAULT_EVAL_CONCURRENCY, 1);
  assert.equal(MAX_EVAL_CONCURRENCY, 8);
  const cases: [string | undefined, number][] = [
    [undefined, 1], ['4', 4], [' 4 ', 4], ['0', 1], ['abc', 1], ['', 1], ['2.5', 1], ['-3', 1], ['50', 8],
  ];
  for (const [raw, want] of cases) {
    assert.equal(clampEvalConcurrency(raw), want, `clampEvalConcurrency(${JSON.stringify(raw)})`);
    const env = raw === undefined ? {} : { TRIAGEFORGE_EVAL_CONCURRENCY: raw };
    assert.equal(loadEvalEnv(env).concurrency, want, `loadEvalEnv ${JSON.stringify(raw)}`);
  }
  assert.equal(clampEvalConcurrency(0), 1);
  assert.equal(clampEvalConcurrency(-3), 1);
  assert.equal(clampEvalConcurrency(Number.NaN), 1);
  assert.equal(clampEvalConcurrency(2.5), 1);
  assert.equal(clampEvalConcurrency(3), 3);
  assert.equal(clampEvalConcurrency(12), 8);
});
