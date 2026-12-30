// Shared, versioned memory store for one triage run.
// Every write is deep-copied (JSON-safe) and kept in order, so the state of a
// run can be inspected step by step, snapshotted and restored.
// Key convention: `tool:<name>`, `agent:<name>`, `verify:<index>`.
import { toTraceValue } from '../orchestrator/trace.ts';

export interface MemoryWrite {
  key: string;
  version: number;
  writer: string;
  step: number;
  value: object | unknown[] | null;
}

/** All writes in order. */
export interface MemorySnapshot {
  runId: string;
  writes: MemoryWrite[];
}

function copyValue(value: object | unknown[] | null): object | unknown[] | null {
  return value === null ? null : (JSON.parse(JSON.stringify(value)) as object | unknown[]);
}

function copyWrite(w: MemoryWrite): MemoryWrite {
  return { key: w.key, version: w.version, writer: w.writer, step: w.step, value: copyValue(w.value) };
}

function isPlainValue(v: unknown): v is object | unknown[] | null {
  return typeof v === 'object'; // includes null and arrays
}

export class MemoryStore {
  private readonly runId: string;
  private readonly stepOf: () => number;
  private readonly writes: MemoryWrite[] = [];
  private readonly byKey: Map<string, MemoryWrite[]> = new Map();

  /** stepOf returns the current step (the orchestrator passes () => trace.length). */
  constructor(runId: string, stepOf: () => number = () => 0) {
    this.runId = runId;
    this.stepOf = stepOf;
  }

  private append(w: MemoryWrite): void {
    this.writes.push(w);
    const list = this.byKey.get(w.key);
    if (list) list.push(w);
    else this.byKey.set(w.key, [w]);
  }

  /** Stores a deep copy of value as the next version of key. */
  set(key: string, value: unknown, writer: string): MemoryWrite {
    const list = this.byKey.get(key);
    const version = list ? list[list.length - 1].version + 1 : 1;
    const write: MemoryWrite = { key, version, writer, step: this.stepOf(), value: toTraceValue(value) };
    this.append(write);
    return copyWrite(write);
  }

  /** Deep copy of the latest value of key. */
  get<T = unknown>(key: string): T | undefined {
    const list = this.byKey.get(key);
    if (!list) return undefined;
    return copyValue(list[list.length - 1].value) as T;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  /** Copies of every write of key, oldest first. */
  history(key: string): MemoryWrite[] {
    const list = this.byKey.get(key);
    return list ? list.map(copyWrite) : [];
  }

  /** Keys in first-write order. */
  keys(): string[] {
    return Array.from(this.byKey.keys());
  }

  /** Deep, JSON-safe copy of all writes in order. */
  snapshot(): MemorySnapshot {
    return { runId: this.runId, writes: this.writes.map(copyWrite) };
  }

  /** Rebuilds a store by replaying a snapshot's writes. Throws TypeError on a malformed snapshot. */
  static restore(s: MemorySnapshot, stepOf?: () => number): MemoryStore {
    if (s === null || typeof s !== 'object' || typeof s.runId !== 'string' || !Array.isArray(s.writes)) {
      throw new TypeError('malformed memory snapshot: expected { runId: string, writes: [] }');
    }
    const store = new MemoryStore(s.runId, stepOf);
    for (let i = 0; i < s.writes.length; i++) {
      const w = s.writes[i] as unknown as Record<string, unknown> | null;
      if (
        w === null ||
        typeof w !== 'object' ||
        typeof w.key !== 'string' ||
        typeof w.writer !== 'string' ||
        typeof w.version !== 'number' ||
        !Number.isInteger(w.version) ||
        typeof w.step !== 'number' ||
        !Number.isFinite(w.step) ||
        !isPlainValue(w.value)
      ) {
        throw new TypeError(`malformed memory snapshot: bad write at index ${i}`);
      }
      const list = store.byKey.get(w.key);
      const expected = list ? list[list.length - 1].version + 1 : 1;
      if (w.version !== expected) {
        throw new TypeError(`malformed memory snapshot: write ${i} of "${w.key}" has version ${w.version}, expected ${expected}`);
      }
      let value: object | unknown[] | null;
      try {
        value = copyValue(w.value as object | unknown[] | null);
      } catch {
        throw new TypeError(`malformed memory snapshot: value at index ${i} is not JSON-safe`);
      }
      store.append({ key: w.key, version: w.version, writer: w.writer, step: w.step, value });
    }
    return store;
  }
}
