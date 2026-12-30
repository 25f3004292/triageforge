// Trace recorder and per-run state. Every tool call and agent step is recorded
// as a TraceEvent so a run can be inspected and replayed.
import type { StackContext } from '../agents/types.ts';
import type { Category, FixProposalOutput, LogAnalystOutput, RootCauseOutput, RouterOutput, TraceEvent, TraceKind, TraceStatus, VerifierOutput } from '../schema/schemas.ts';

/** Shared state for one triage run; agents read earlier outputs from here. */
export interface RunState {
  runId: string;
  files: string[];
  services: string[];
  suspectedCategories: Category[];
  router: RouterOutput | null;
  logAnalyst: LogAnalystOutput | null;
  rootCause: RootCauseOutput | null;
  fixes: FixProposalOutput | null;
  verification: VerifierOutput | null;
  /** Language and framework of the service, set after the router (null before). */
  stack: StackContext | null;
  notes: string[];
}

export function createRunState(runId: string, files: string[] = [], services: string[] = []): RunState {
  return {
    runId,
    files: files.slice(),
    services: services.slice(),
    suspectedCategories: [],
    router: null,
    logAnalyst: null,
    rootCause: null,
    fixes: null,
    verification: null,
    stack: null,
    notes: [],
  };
}

export interface TraceRecord {
  kind: TraceKind;
  name: string;
  status: TraceStatus;
  startedAt: number;
  durationMs: number;
  input?: unknown;
  output?: unknown;
  error?: string | null;
  /** Agent events: the model that answered (or was called). */
  model?: string;
  /** Agent events: token counts, when the provider reported them. */
  usage?: { inputTokens: number; outputTokens: number };
}

/** Deep-copies a JSON-compatible value into object|array|null (anything else becomes null or {value}). */
export function toTraceValue(value: unknown): object | unknown[] | null {
  if (value === undefined || value === null) return null;
  let copy: unknown;
  try {
    const text = JSON.stringify(value);
    copy = text === undefined ? null : JSON.parse(text);
  } catch {
    return { unserializable: true };
  }
  if (copy === null) return null;
  if (typeof copy === 'object') return copy as object;
  return { value: copy };
}

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

export class Trace {
  private readonly events: TraceEvent[] = [];
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** Appends an event; seq is assigned here (1-based). */
  record(rec: TraceRecord): TraceEvent {
    const event: TraceEvent = {
      seq: this.events.length + 1,
      kind: rec.kind,
      name: rec.name,
      status: rec.status,
      startedAt: rec.startedAt,
      durationMs: Math.max(0, rec.durationMs),
      input: toTraceValue(rec.input),
      output: toTraceValue(rec.output),
      error: rec.error ?? null,
    };
    // Optional fields are copied only when present, so no undefined keys appear.
    if (typeof rec.model === 'string' && rec.model !== '') event.model = rec.model;
    if (rec.usage && isCount(rec.usage.inputTokens) && isCount(rec.usage.outputTokens)) {
      event.usage = { inputTokens: rec.usage.inputTokens, outputTokens: rec.usage.outputTokens };
    }
    this.events.push(event);
    return event;
  }

  /** Runs fn, timing it and recording an 'ok' or 'error' event. Rethrows errors. */
  async step<T>(kind: TraceKind, name: string, input: unknown, fn: () => T | Promise<T>): Promise<T> {
    const startedAt = this.now();
    try {
      const result = await fn();
      this.record({ kind, name, status: 'ok', startedAt, durationMs: this.now() - startedAt, input, output: result });
      return result;
    } catch (err) {
      this.record({ kind, name, status: 'error', startedAt, durationMs: this.now() - startedAt, input, error: errorMessage(err) });
      throw err;
    }
  }

  /** A copy of all events in order. */
  list(): TraceEvent[] {
    return this.events.slice();
  }

  get length(): number {
    return this.events.length;
  }
}
