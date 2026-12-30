// How many eval samples run at once (TRIAGEFORGE_EVAL_CONCURRENCY). Pure, no imports:
// src/config.ts parses the env var with it and eval/harness.ts clamps its option with it.

export const DEFAULT_EVAL_CONCURRENCY = 1;
export const MAX_EVAL_CONCURRENCY = 8;

/**
 * A whole integer (a number, or a string that is trimmed and parsed) clamped to 1..8.
 * Anything else (undefined, '', 'abc', '2.5', 0, negative numbers, NaN) means 1.
 */
export function clampEvalConcurrency(value: unknown): number {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const s = value.trim();
    if (!/^[+-]?\d+$/.test(s)) return DEFAULT_EVAL_CONCURRENCY;
    n = Number(s);
  } else {
    return DEFAULT_EVAL_CONCURRENCY;
  }
  if (!Number.isInteger(n) || n < 1) return DEFAULT_EVAL_CONCURRENCY;
  return Math.min(n, MAX_EVAL_CONCURRENCY);
}
