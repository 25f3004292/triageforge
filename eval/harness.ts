// Eval harness: scores triage() results against data/samples/<id>/expected.json.
// Pure logic with no node: imports; eval/run.ts does the file and console I/O.
// The model is a parameter: eval/run.ts passes the real Gemini model, tests a stand-in.
import type { TriageModel } from '../src/agents/types.ts';
import { clampEvalConcurrency } from '../src/evalConcurrency.ts';
import { maskText } from '../src/guardrails/mask.ts';
import { ProviderError } from '../src/models/types.ts';
import { triage } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile, TriageOptions } from '../src/orchestrator/orchestrator.ts';
import type { TriageResult, Category } from '../src/schema/schemas.ts';

/** Printed by `npm run eval` (after MISSING_KEY_MESSAGE) when no Gemini key is set. */
export const EVAL_SETUP_MESSAGE =
  'npm run eval needs a Google Gemini API key: it runs every sample on the real model. ' +
  'Get a free key at https://aistudio.google.com/apikey, then run: ' +
  "GEMINI_API_KEY=your-key npm run eval (bash) or $env:GEMINI_API_KEY='your-key'; npm run eval (PowerShell).";

/** Subset of data/samples/<id>/expected.json. */
export interface ExpectedSample {
  id: string;
  title: string;
  rootCause: { category: Category; service: string; summary: string };
  keyErrorSubstrings: string[];
  /** True for bundles that were not used while writing the prompts. */
  heldOut?: boolean;
}

export interface EvalSample {
  id: string;
  expected: ExpectedSample;
  files: TriageFile[];
}

export interface SampleScore {
  id: string;
  /** Agent steps per model id that answered them. */
  models: Record<string, number>;
  title: string;
  expected: { category: string; service: string };
  /** null if triage threw. */
  actual: { category: string; service: string; verdict: string | null; confidence: number } | null;
  checks: { category: boolean; service: boolean; verified: boolean };
  /** Passed checks / 3, rounded to 3 decimals. */
  accuracy: number;
  /** All three checks pass. */
  correct: boolean;
  /** 1-based rank of the first diagnosis matching category and service. */
  matchRank: number | null;
  /** Fraction of keyErrorSubstrings found in the top diagnosis evidence excerpts and summary. */
  evidenceRecall: number;
  /** Rounded to 0.1 ms; the last attempt only (rate-limit waits are not counted). */
  latencyMs: number;
  /** Copied from expected.json (false when absent). */
  heldOut: boolean;
  /** result.stats.tokens; 0 when missing or on error. */
  tokens: { input: number; output: number };
  /** Times triage ran for this sample (more than 1 after a 429). */
  attempts: number;
  /** Message if triage threw. */
  error?: string;
}

export interface EvalSummary {
  samples: number;
  correct: number;
  /** correct / samples. */
  accuracy: number;
  meanCheckAccuracy: number;
  meanEvidenceRecall: number;
  latencyMs: { mean: number; p50: number; p95: number; max: number; total: number };
  /** Token totals over all samples; mean = (input + output) / samples. */
  tokens: { input: number; output: number; mean: number };
  /** Held-out samples and how many of them are correct. */
  heldOut: { total: number; correct: number };
}

export interface EvalReport {
  version: 1;
  mode: 'live';
  model: string;
  generatedAt: string;
  summary: EvalSummary;
  samples: SampleScore[];
}

/** [IP_3] -> [IP]: placeholder numbers depend on the run, not on the value. */
export function normalisePlaceholders(text: string): string {
  return text.replace(/\[(SECRET|EMAIL|IP)_\d+\]/g, '[$1]');
}

function round(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

export function scoreSample(sample: EvalSample, result: TriageResult | null, latencyMs: number, error?: string): SampleScore {
  const exp = sample.expected.rootCause;
  const expected = { category: exp.category, service: exp.service };
  const top = result && result.diagnosis.length > 0 ? result.diagnosis[0] : null;

  const checks = {
    category: top !== null && top.category === exp.category,
    service: top !== null && top.service === exp.service,
    verified: top !== null && top.verification !== null && top.verification.verdict === 'confirmed',
  };
  const passed = Number(checks.category) + Number(checks.service) + Number(checks.verified);

  let matchRank: number | null = null;
  if (result) {
    const match = result.diagnosis.findIndex((d) => d.category === exp.category && d.service === exp.service);
    matchRank = match >= 0 ? match + 1 : null;
  }

  let evidenceRecall = 0;
  const keys = sample.expected.keyErrorSubstrings ?? [];
  if (top) {
    if (keys.length === 0) {
      evidenceRecall = 1;
    } else {
      // The model only ever sees masked text, so compare masked keys with placeholder numbers dropped.
      const haystack = normalisePlaceholders(top.evidence.map((e) => e.excerpt).concat(top.summary).join('\n'));
      evidenceRecall = round(keys.filter((k) => haystack.includes(normalisePlaceholders(maskText(k).text))).length / keys.length, 3);
    }
  }

  const tokens = result?.stats?.tokens;
  // The model that really answered each step: the second choice steps in when the first is limited.
  const models: Record<string, number> = {};
  for (const e of result?.trace ?? []) if (e.kind === 'agent' && typeof e.model === 'string' && e.model !== '') models[e.model] = (models[e.model] ?? 0) + 1;
  const score: SampleScore = {
    id: sample.id,
    models,
    title: sample.expected.title,
    expected,
    actual: top
      ? { category: top.category, service: top.service, verdict: top.verification ? top.verification.verdict : null, confidence: top.confidence }
      : null,
    checks,
    accuracy: round(passed / 3, 3),
    correct: passed === 3,
    matchRank,
    evidenceRecall,
    latencyMs: round(latencyMs, 1),
    heldOut: sample.expected.heldOut === true,
    tokens: { input: tokens?.input ?? 0, output: tokens?.output ?? 0 },
    attempts: 1,
  };
  if (error !== undefined) score.error = error;
  return score;
}

/** Nearest-rank percentile on an ascending list. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.min(idx, sorted.length - 1)];
}

export function summarize(scores: SampleScore[]): EvalSummary {
  const n = scores.length;
  if (n === 0) {
    return {
      samples: 0, correct: 0, accuracy: 0, meanCheckAccuracy: 0, meanEvidenceRecall: 0,
      latencyMs: { mean: 0, p50: 0, p95: 0, max: 0, total: 0 },
      tokens: { input: 0, output: 0, mean: 0 },
      heldOut: { total: 0, correct: 0 },
    };
  }
  const correct = scores.filter((s) => s.correct).length;
  const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
  const latencies = scores.map((s) => s.latencyMs).sort((a, b) => a - b);
  const total = sum(latencies);
  const input = sum(scores.map((s) => s.tokens.input));
  const output = sum(scores.map((s) => s.tokens.output));
  const heldOut = scores.filter((s) => s.heldOut);
  return {
    samples: n,
    correct,
    accuracy: round(correct / n, 3),
    meanCheckAccuracy: round(sum(scores.map((s) => s.accuracy)) / n, 3),
    meanEvidenceRecall: round(sum(scores.map((s) => s.evidenceRecall)) / n, 3),
    latencyMs: {
      mean: round(total / n, 1),
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies[n - 1],
      total: round(total, 1),
    },
    tokens: { input, output, mean: round((input + output) / n, 1) },
    heldOut: { total: heldOut.length, correct: heldOut.filter((s) => s.correct).length },
  };
}

export function buildReport(scores: SampleScore[], model: string, generatedAt: string): EvalReport {
  return { version: 1, mode: 'live', model, generatedAt, summary: summarize(scores), samples: scores };
}

export function pct(x: number): string {
  return (Math.round(x * 1000) / 10).toFixed(1) + '%';
}

export function ms(x: number): string {
  return x.toFixed(1) + ' ms';
}

/** 1234 -> '1.2k'; numbers under 1000 stay plain. */
export function formatTokenCount(n: number): string {
  return n < 1000 ? String(n) : (n / 1000).toFixed(1) + 'k';
}

interface Row {
  id: string;
  result: string;
  accuracy: string;
  expected: string;
  actual: string;
  verdict: string;
  latency: string;
  tokens: string;
}

const HEADERS: Row = {
  id: 'sample', result: 'result', accuracy: 'accuracy', expected: 'expected', actual: 'actual', verdict: 'verdict',
  latency: 'latency', tokens: 'tokens in/out',
};
const COLUMNS: (keyof Row)[] = ['id', 'result', 'accuracy', 'expected', 'actual', 'verdict', 'latency', 'tokens'];

function rows(report: EvalReport): Row[] {
  return report.samples.map((s) => ({
    id: s.heldOut ? s.id + ' *' : s.id,
    result: s.correct ? 'PASS' : 'FAIL',
    accuracy: pct(s.accuracy),
    expected: `${s.expected.category}/${s.expected.service}`,
    actual: s.actual ? `${s.actual.category}/${s.actual.service}` : `error: ${s.error ?? 'unknown'}`,
    verdict: s.actual ? (s.actual.verdict ?? 'none') : '-',
    latency: ms(s.latencyMs),
    tokens: `${formatTokenCount(s.tokens.input)}/${formatTokenCount(s.tokens.output)}`,
  }));
}

/** 'model-a (12 agent steps), model-b (3 agent steps)', the busiest first. */
export function answeredBy(samples: SampleScore[]): string {
  const total: Record<string, number> = {};
  for (const s of samples) for (const [m, n] of Object.entries(s.models)) total[m] = (total[m] ?? 0) + n;
  return Object.entries(total).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} (${n} agent step${n === 1 ? '' : 's'})`).join(', ');
}

function summaryLines(report: EvalReport): string[] {
  const s = report.summary;
  const l = s.latencyMs;
  const t = s.tokens;
  return [
    `Correct: ${s.correct}/${s.samples} (${pct(s.accuracy)})`,
    `Mean check accuracy: ${pct(s.meanCheckAccuracy)}  Mean evidence recall: ${pct(s.meanEvidenceRecall)}`,
    `Latency: mean ${ms(l.mean)}  p50 ${ms(l.p50)}  p95 ${ms(l.p95)}  max ${ms(l.max)}  total ${ms(l.total)}`,
    `Answered by: ${answeredBy(report.samples) || 'no model'}`,
    `Tokens: input ${t.input}  output ${t.output}  total ${t.input + t.output}  mean ${t.mean} per sample`,
    `Held-out correct: ${s.heldOut.correct}/${s.heldOut.total} (* = held-out sample, not used while writing the prompts)`,
  ];
}

/** Plain-text console table, one row per sample, then summary lines. */
export function formatTable(report: EvalReport): string {
  const all = [HEADERS, ...rows(report)];
  const widths = COLUMNS.map((c) => Math.max(...all.map((r) => r[c].length)));
  const line = (r: Row): string => COLUMNS.map((c, i) => r[c].padEnd(widths[i])).join('  ').trimEnd();
  const out = [
    `TriageForge eval (mode: ${report.mode}, first-choice model: ${report.model})`,
    '',
    line(HEADERS),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows(report).map(line),
    '',
    ...summaryLines(report),
  ];
  return out.join('\n') + '\n';
}

function mdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Markdown report: the same table and summary. */
export function toMarkdown(report: EvalReport): string {
  const head = COLUMNS.map((c) => HEADERS[c]);
  const out = [
    '# TriageForge eval report',
    '',
    `Mode: ${report.mode}. First-choice model: ${report.model}. Generated: ${report.generatedAt}.`,
    '',
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows(report).map((r) => `| ${COLUMNS.map((c) => mdCell(r[c])).join(' | ')} |`),
    '',
    ...summaryLines(report).map((x) => `- ${x}`),
  ];
  return out.join('\n') + '\n';
}

export interface EvalDeps {
  /** The model every agent calls. */
  model: TriageModel;
  now: () => number;
  /** Extra triage() options (e.g. resilience); the model and defaultYear 2026 are set here. */
  options?: Omit<TriageOptions, 'model'>;
  /** Replaces triage() itself (tests). */
  triage?: (files: TriageFile[], model: TriageModel) => Promise<TriageResult>;
  /** Waits between rate-limited attempts (default setTimeout; tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Extra attempts per sample after a 429 (default 3). */
  maxRateLimitRetries?: number;
  /** Samples run at once, clamped by clampEvalConcurrency (default 1, at most 8). */
  concurrency?: number;
}

export const DEFAULT_RATE_LIMIT_WAIT_MS = 30000;
export const MAX_RATE_LIMIT_WAIT_MS = 120000;
export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;

/**
 * A 429 that escaped triage(): a ProviderError with status 429 (also as a cause, as the agent
 * runner's AgentOutputError carries it), or an error whose message carries "HTTP 429".
 * A ProviderError anywhere in the cause chain wins over a message match, so its retry-after is
 * kept. Returns the server's retry-after when known, or null when the error is not a 429.
 */
export function rateLimitOf(err: unknown): { retryAfterMs?: number } | null {
  let e: unknown = err;
  let byMessage = false;
  for (let depth = 0; e && depth < 5; depth++) {
    if (e instanceof ProviderError && e.status === 429) return e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs };
    if (e instanceof Error && /\bHTTP 429\b/.test(e.message)) byMessage = true;
    e = (e as { cause?: unknown }).cause;
  }
  return byMessage ? {} : null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The shared rate-limit gate: closed until `done` resolves. */
interface Pause {
  until: number;
  done: Promise<void>;
  /** True once the sleep behind `done` has finished. */
  over: boolean;
}

/**
 * Runs samples on deps.model, up to deps.concurrency (1..8, default 1) at once; scores[i] belongs
 * to samples[i]. A sample whose triage throws becomes a failed score. After a 429 the same sample
 * waits min(retry-after ?? 30 s, 120 s) and runs again, at most maxRateLimitRetries times. The
 * wait closes a gate shared by all samples: every agent call of every sample waits until it opens.
 * The waits are logged to stderr.
 */
export async function runEval(samples: EvalSample[], deps: EvalDeps): Promise<SampleScore[]> {
  const run = deps.triage ?? ((files: TriageFile[], model: TriageModel) =>
    triage({ files }, { defaultYear: 2026, ...deps.options, model }));
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = Math.max(0, Math.floor(deps.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES));
  const concurrency = clampEvalConcurrency(deps.concurrency);

  let pause: Pause = { until: -Infinity, done: Promise.resolve(), over: true };
  const model: TriageModel = {
    ...deps.model,
    complete: async (req) => {
      await pause.done;
      return deps.model.complete(req);
    },
  };

  const scores: SampleScore[] = new Array(samples.length);
  let next = 0;

  async function runSample(sample: EvalSample): Promise<SampleScore> {
    let attempts = 0;
    let score: SampleScore | null = null;
    while (score === null) {
      await pause.done;
      attempts++;
      const start = deps.now();
      try {
        const result = await run(sample.files, model);
        score = scoreSample(sample, result, deps.now() - start);
      } catch (err) {
        const elapsed = deps.now() - start;
        const limited = rateLimitOf(err);
        if (limited && attempts <= maxRetries) {
          const waitMs = Math.max(0, Math.min(limited.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS, MAX_RATE_LIMIT_WAIT_MS));
          console.error(`${sample.id}: waiting ${Math.ceil(waitMs / 1000)}s for rate limit (attempt ${attempts} of ${maxRetries + 1})`);
          const until = deps.now() + waitMs;
          // A finished pause no longer holds anyone back, whatever its `until` says (tests use a fake clock).
          if (pause.over || until > pause.until) {
            const p: Pause = { until, done: Promise.resolve(), over: false };
            p.done = sleep(waitMs).then(() => {
              p.over = true;
            });
            pause = p;
          }
          await pause.done;
          continue;
        }
        score = scoreSample(sample, null, elapsed, err instanceof Error ? err.message : String(err));
      }
    }
    score.attempts = attempts;
    return score;
  }

  async function worker(): Promise<void> {
    while (next < samples.length) {
      const i = next++;
      scores[i] = await runSample(samples[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, samples.length) }, () => worker()));
  return scores;
}
