// Compares a new eval report with the previous one saved in the same folder
// (eval-report.json). Pure: no file access here; eval/run.ts reads the old file and
// passes its text in. Two reports are comparable only when they scored the same
// sample ids, so a `--bundled` run is never compared with a full run.
import { formatTokenCount, ms, pct } from './harness.ts';
import type { EvalReport } from './harness.ts';

export interface MetricChange {
  previous: number;
  current: number;
  /** current - previous, rounded (3 decimals for ratios, 1 for ms, integer for counts and tokens). */
  delta: number;
}

export type ReportComparison =
  | { status: 'none'; reason: string }
  | { status: 'incomparable'; reason: string }
  | {
      status: 'compared';
      previousGeneratedAt: string;
      previousModel: string;
      currentModel: string;
      accuracy: MetricChange;
      correct: MetricChange;
      meanCheckAccuracy: MetricChange;
      latencyTotalMs: MetricChange;
      latencyMeanMs: MetricChange;
      tokensInput: MetricChange;
      tokensOutput: MetricChange;
      /** input + output. */
      tokensTotal: MetricChange;
      /** current.summary.correct < previous.summary.correct. */
      accuracyDropped: boolean;
    };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The previous report, or null when the text is missing or not a usable version-1 report. Never throws. */
export function parsePreviousReport(text: string | null): EvalReport | null {
  if (typeof text !== 'string') return null;
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (!isObject(data) || data.version !== 1) return null;
  if (typeof data.generatedAt !== 'string' || typeof data.model !== 'string') return null;
  if (!Array.isArray(data.samples) || !data.samples.every((s) => isObject(s) && typeof s.id === 'string')) return null;
  const s = data.summary;
  if (!isObject(s) || !isObject(s.latencyMs) || !isObject(s.tokens)) return null;
  const numbers = [s.samples, s.correct, s.accuracy, s.meanCheckAccuracy, s.latencyMs.total, s.latencyMs.mean, s.tokens.input, s.tokens.output];
  if (!numbers.every(isNum)) return null;
  return data as unknown as EvalReport;
}

function round(x: number, decimals: number): number {
  const f = 10 ** decimals;
  const r = Math.round(x * f) / f;
  return r === 0 ? 0 : r; // -0 -> 0
}

function change(previous: number, current: number, decimals: number): MetricChange {
  return { previous, current, delta: round(current - previous, decimals) };
}

export function compareReports(previous: EvalReport | null, current: EvalReport): ReportComparison {
  if (!previous) return { status: 'none', reason: 'no previous eval report' };
  const prevIds = previous.samples.map((s) => s.id).sort();
  const curIds = current.samples.map((s) => s.id).sort();
  const same = prevIds.length === curIds.length && prevIds.every((id, i) => id === curIds[i]);
  if (!same) {
    const prevSet = new Set(prevIds);
    const curSet = new Set(curIds);
    const added = [...curSet].filter((id) => !prevSet.has(id)).length;
    const missing = [...prevSet].filter((id) => !curSet.has(id)).length;
    return { status: 'incomparable', reason: `sample sets differ (${added} new, ${missing} missing)` };
  }
  const p = previous.summary;
  const c = current.summary;
  return {
    status: 'compared',
    previousGeneratedAt: previous.generatedAt,
    previousModel: previous.model,
    currentModel: current.model,
    accuracy: change(p.accuracy, c.accuracy, 3),
    correct: change(p.correct, c.correct, 0),
    meanCheckAccuracy: change(p.meanCheckAccuracy, c.meanCheckAccuracy, 3),
    latencyTotalMs: change(p.latencyMs.total, c.latencyMs.total, 1),
    latencyMeanMs: change(p.latencyMs.mean, c.latencyMs.mean, 1),
    tokensInput: change(p.tokens.input, c.tokens.input, 0),
    tokensOutput: change(p.tokens.output, c.tokens.output, 0),
    tokensTotal: change(p.tokens.input + p.tokens.output, c.tokens.input + c.tokens.output, 0),
    accuracyDropped: c.correct < p.correct,
  };
}

/** Explicit sign; no change prints ±0. */
function signed(value: number, text: string): string {
  if (value === 0) return '±0';
  return (value > 0 ? '+' : '-') + text;
}

const ptsDelta = (m: MetricChange): string => {
  const pts = round(m.delta * 100, 1);
  return `(${signed(pts, Math.abs(pts).toFixed(1))} pts)`;
};
const msDelta = (m: MetricChange): string => `(${signed(m.delta, Math.abs(m.delta).toFixed(1))} ms)`;
const countDelta = (m: MetricChange): string => `(${signed(m.delta, String(Math.abs(m.delta)))})`;

export function formatComparison(c: ReportComparison): string {
  if (c.status === 'none') return 'No previous eval report to compare with.\n';
  if (c.status === 'incomparable') return `Previous eval report not comparable: ${c.reason}\n`;
  const lines = [`Eval change vs previous report (${c.previousGeneratedAt}):`];
  if (c.previousModel !== c.currentModel) lines.push(`  Model: ${c.previousModel} -> ${c.currentModel}`);
  lines.push(
    `  Accuracy: ${pct(c.accuracy.previous)} -> ${pct(c.accuracy.current)} ${ptsDelta(c.accuracy)}`,
    `  Correct: ${c.correct.previous} -> ${c.correct.current} ${countDelta(c.correct)}`,
    `  Mean check accuracy: ${pct(c.meanCheckAccuracy.previous)} -> ${pct(c.meanCheckAccuracy.current)} ${ptsDelta(c.meanCheckAccuracy)}`,
    `  Time: total ${ms(c.latencyTotalMs.previous)} -> ${ms(c.latencyTotalMs.current)} ${msDelta(c.latencyTotalMs)}, ` +
      `mean ${ms(c.latencyMeanMs.previous)} -> ${ms(c.latencyMeanMs.current)} ${msDelta(c.latencyMeanMs)}`,
    `  Tokens: input ${formatTokenCount(c.tokensInput.previous)} -> ${formatTokenCount(c.tokensInput.current)} ${countDelta(c.tokensInput)}, ` +
      `output ${formatTokenCount(c.tokensOutput.previous)} -> ${formatTokenCount(c.tokensOutput.current)} ${countDelta(c.tokensOutput)}, ` +
      `total ${formatTokenCount(c.tokensTotal.previous)} -> ${formatTokenCount(c.tokensTotal.current)} ${countDelta(c.tokensTotal)}`,
  );
  return lines.join('\n') + '\n';
}
