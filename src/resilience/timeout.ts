// Per-call timeout: race a promise-returning function against a timer that is always cleared.

export class TimeoutError extends Error {
  readonly timeoutMs: number;
  readonly label: string;

  constructor(timeoutMs: number, label: string) {
    super(`${label} timed out after ${timeoutMs} ms`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
    this.label = label;
  }
}

/** Run fn and reject with a TimeoutError if it has not settled after timeoutMs. The timer is always cleared. */
export function withTimeout<T>(fn: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new TimeoutError(timeoutMs, label));
    }, timeoutMs);
    const finish = (): boolean => {
      globalThis.clearTimeout(timer);
      if (settled) return false;
      settled = true;
      return true;
    };
    let p: Promise<T>;
    try {
      p = Promise.resolve(fn());
    } catch (err) {
      if (finish()) reject(err);
      return;
    }
    p.then(
      (value) => {
        if (finish()) resolve(value);
      },
      (err: unknown) => {
        if (finish()) reject(err);
      },
    );
  });
}
