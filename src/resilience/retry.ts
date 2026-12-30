// Error classification, exponential backoff with jitter (honouring Retry-After) and a retry loop.
import { ProviderError } from '../models/types.ts';
import { TimeoutError } from './timeout.ts';

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Fraction in 0..1: the delay is scaled by a factor in [1 - jitter, 1 + jitter]. */
  jitter: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxRetries: 3, baseDelayMs: 250, maxDelayMs: 8000, jitter: 0.2 };

export const MAX_RETRY_AFTER_MS = 60000;

export type FailureReason = 'timeout' | 'rate_limit' | 'server' | 'network' | 'fatal';

export interface ErrorClass {
  retryable: boolean;
  reason: FailureReason;
  retryAfterMs?: number;
}

function nameOf(err: unknown): string | undefined {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : undefined;
}

/** Decide whether an error is worth retrying and why. */
export function classifyError(err: unknown): ErrorClass {
  const name = nameOf(err);
  if (err instanceof TimeoutError || name === 'TimeoutError' || name === 'AbortError') {
    return { retryable: true, reason: 'timeout' };
  }
  if (err instanceof ProviderError) {
    if (err.message.includes('timed out')) return { retryable: true, reason: 'timeout' };
    if (err.status === 429) {
      const out: ErrorClass = { retryable: true, reason: 'rate_limit' };
      if (err.retryAfterMs !== undefined) out.retryAfterMs = err.retryAfterMs;
      return out;
    }
    if (err.retryable && err.status !== undefined && err.status >= 500) return { retryable: true, reason: 'server' };
    if (err.retryable && err.status === undefined) return { retryable: true, reason: 'network' };
  }
  return { retryable: false, reason: 'fatal' };
}

/** Delay before the given 1-based retry. random() must return a value in [0, 1). */
export function backoffDelay(
  retry: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
  retryAfterMs?: number,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, retry - 1));
  const factor = 1 + policy.jitter * (2 * random() - 1);
  let delay = Math.max(0, Math.round(exp * factor));
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    delay = Math.max(delay, Math.max(0, Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)));
  }
  return delay;
}

export interface RetryInfo {
  /** 1-based number of the retry about to happen. */
  retry: number;
  reason: FailureReason;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions {
  policy?: RetryPolicy;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: RetryInfo) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });

/** Call fn (attempt is 1-based) at most maxRetries + 1 times; rethrow the last error unchanged. */
export async function retryWithBackoff<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const policy = opts.policy ?? DEFAULT_RETRY_POLICY;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const cls = classifyError(err);
      if (!cls.retryable || attempt > policy.maxRetries) throw err;
      const delayMs = backoffDelay(attempt, policy, random, cls.retryAfterMs);
      opts.onRetry?.({ retry: attempt, reason: cls.reason, delayMs, error: err });
      await sleep(delayMs);
    }
  }
}
