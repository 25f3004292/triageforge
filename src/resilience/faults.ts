// Fault injection for tests and the UI fault switch: make a TriageModel call time out,
// hit 429/503 or return malformed output once; every other call goes to the real model.
import type { AgentName, TriageModel, TriageModelRequest, TriageModelResponse } from '../agents/types.ts';
import { ProviderError } from '../models/types.ts';

export type FaultKind = 'timeout' | 'rate_limit' | 'server_error' | 'malformed';

export interface FaultSpec {
  kind: FaultKind;
  /** Agents affected; default all. */
  agents?: AgentName[];
  /** Faulty calls per agent; default 1, Infinity allowed. */
  times?: number;
  /** For rate_limit; default 1000. */
  retryAfterMs?: number;
}

export const MALFORMED_TEXT = 'Sure! Here is the analysis: {not json';

/** Reported each time a fault actually fires. */
export interface InjectedFaultEvent {
  agent: AgentName;
  kind: FaultKind;
}

/**
 * Wrap a model so the first matching calls per agent fail as described.
 * onInject is called each time a fault actually fires (not for calls that reach the model).
 * The 'timeout' fault never settles and has no timer: only use it with withResilience around it.
 */
export function withFaults(
  model: TriageModel,
  faults: FaultSpec[],
  onInject?: (e: InjectedFaultEvent) => void,
): TriageModel {
  const calls = new Map<AgentName, number>();
  return {
    name: model.name,
    complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      const n = (calls.get(req.agent) ?? 0) + 1;
      calls.set(req.agent, n);
      // Specs apply in order: each consumes its own slots of this agent's call count.
      let offset = 0;
      for (const f of faults) {
        if (f.agents && !f.agents.includes(req.agent)) continue;
        const times = f.times ?? 1;
        if (n <= offset + times) {
          if (onInject) onInject({ agent: req.agent, kind: f.kind });
          return inject(f, model);
        }
        offset += times;
      }
      return model.complete(req);
    },
  };
}

function inject(f: FaultSpec, model: TriageModel): Promise<TriageModelResponse> {
  switch (f.kind) {
    case 'timeout':
      return new Promise<TriageModelResponse>(() => {});
    case 'rate_limit':
      return Promise.reject(
        new ProviderError('Injected fault: HTTP 429', {
          status: 429,
          retryable: true,
          retryAfterMs: f.retryAfterMs ?? 1000,
        }),
      );
    case 'server_error':
      return Promise.reject(new ProviderError('Injected fault: HTTP 503', { status: 503, retryable: true }));
    case 'malformed':
      return Promise.resolve({ text: MALFORMED_TEXT, model: model.name });
  }
}
