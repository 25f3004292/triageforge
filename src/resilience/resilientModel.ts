// Wrap a TriageModel with a per-call timeout and retries with backoff. Malformed output is left to runAgent's repair loop.
import type { AgentName, TriageModel, TriageModelRequest, TriageModelResponse } from '../agents/types.ts';
import { DEFAULT_RETRY_POLICY, retryWithBackoff } from './retry.ts';
import type { RetryInfo, RetryPolicy } from './retry.ts';
import { withTimeout } from './timeout.ts';

export interface ResilienceOptions {
  /** Per-call timeout; default 30000 ms. */
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (agent: AgentName, info: RetryInfo) => void;
}

export const DEFAULT_TIMEOUT_MS = 30000;

export function withResilience(model: TriageModel, opts: ResilienceOptions = {}): TriageModel {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...opts.retry };
  return {
    name: model.name,
    complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      const onRetry = opts.onRetry;
      return retryWithBackoff(() => withTimeout(() => model.complete(req), timeoutMs, req.agent), {
        policy,
        sleep: opts.sleep,
        random: opts.random,
        onRetry: onRetry ? (info) => onRetry(req.agent, info) : undefined,
      });
    },
  };
}
