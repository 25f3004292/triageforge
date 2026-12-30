// Daily run limits for POST /api/triage: one counter per visitor and one in total.
// In memory and per process; the counters reset when the UTC date of now() changes.

/** 0 means no limit for that scope. */
export interface DailyLimits {
  perVisitor: number;
  total: number;
}

export type LimitDecision =
  | { ok: true }
  | { ok: false; scope: 'visitor' | 'total'; limit: number; retryAfterSec: number };

const DAY_MS = 86_400_000;

/** UTC date of a timestamp as YYYY-MM-DD. */
function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class DailyLimiter {
  private readonly limits: DailyLimits;
  private readonly now: () => number;
  private day: string;
  private total = 0;
  private visitors = new Map<string, number>();

  constructor(limits: DailyLimits, now: () => number = Date.now) {
    this.limits = { perVisitor: Math.max(0, limits.perVisitor), total: Math.max(0, limits.total) };
    this.now = now;
    this.day = utcDay(now());
  }

  /** Resets the counters (and frees the visitor map) when the UTC day changed. */
  private roll(ms: number): void {
    const day = utcDay(ms);
    if (day === this.day) return;
    this.day = day;
    this.total = 0;
    this.visitors = new Map();
  }

  /** Counts one run when allowed; a refusal counts nothing. */
  take(visitor: string): LimitDecision {
    const ms = this.now();
    this.roll(ms);
    const { perVisitor, total } = this.limits;
    const used = this.visitors.get(visitor) ?? 0;
    if (total > 0 && this.total >= total) {
      return { ok: false, scope: 'total', limit: total, retryAfterSec: secondsToUtcMidnight(ms) };
    }
    if (perVisitor > 0 && used >= perVisitor) {
      return { ok: false, scope: 'visitor', limit: perVisitor, retryAfterSec: secondsToUtcMidnight(ms) };
    }
    this.total += 1;
    this.visitors.set(visitor, used + 1);
    return { ok: true };
  }

  usage(visitor: string): { visitor: number; total: number; day: string } {
    this.roll(this.now());
    return { visitor: this.visitors.get(visitor) ?? 0, total: this.total, day: this.day };
  }
}

/** Whole seconds until the next 00:00 UTC, at least 1. */
export function secondsToUtcMidnight(ms: number): number {
  const next = (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
  return Math.max(1, Math.ceil((next - ms) / 1000));
}
