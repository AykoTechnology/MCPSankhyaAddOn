import { ToolError } from "../sankhya/errors.js";

export interface LimitOptions {
  /** Sustained calls per user per minute (token bucket; the bucket holds one minute of burst). */
  perMinute: number;
  /** Calls in flight per user at the same time. */
  maxConcurrent: number;
  /** Calls per user per UTC day. */
  dailyCalls: number;
  now?: () => number;
}

interface Bucket {
  tokens: number;
  at: number;
}

const MAX_TRACKED = 10_000;

/**
 * Per-user protection of the ERP and of the quota: rate (token bucket), concurrency and a daily
 * budget. In-memory: with N replicas the effective limit is N times higher; a shared store is a
 * later step (see docs/blueprint/05). Keys are user ids, never tokens.
 */
export class UsageLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly inflight = new Map<string, number>();
  private readonly daily = new Map<string, { day: string; count: number }>();
  private readonly now: () => number;

  constructor(private readonly options: LimitOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Counts one call against rate and daily budget. Throws RATE_LIMITED with a retry hint. */
  admit(user: string): void {
    const now = this.now();

    const day = new Date(now).toISOString().slice(0, 10);
    const d = this.daily.get(user);
    if (d && d.day === day && d.count >= this.options.dailyCalls) {
      throw new ToolError(
        "RATE_LIMITED",
        "Daily query budget reached for this user. It resets at 00:00 UTC.",
      );
    }

    const capacity = this.options.perMinute;
    const refillPerMs = capacity / 60_000;
    const b = this.buckets.get(user) ?? { tokens: capacity, at: now };
    b.tokens = Math.min(capacity, b.tokens + (now - b.at) * refillPerMs);
    b.at = now;
    if (b.tokens < 1) {
      const retryAfterSeconds = Math.max(1, Math.ceil((1 - b.tokens) / refillPerMs / 1000));
      this.buckets.set(user, b);
      throw new ToolError(
        "RATE_LIMITED",
        `Too many requests. Retry in ${String(retryAfterSeconds)} seconds.`,
        `retryAfterSeconds=${String(retryAfterSeconds)}`,
      );
    }
    b.tokens -= 1;
    this.buckets.set(user, b);
    this.daily.set(user, { day, count: d && d.day === day ? d.count + 1 : 1 });
    if (this.buckets.size > MAX_TRACKED) this.prune(now);
  }

  /** Runs `fn` holding one of the user's concurrency slots; always releases it. */
  async withSlot<T>(user: string, fn: () => Promise<T>): Promise<T> {
    const current = this.inflight.get(user) ?? 0;
    if (current >= this.options.maxConcurrent) {
      throw new ToolError(
        "RATE_LIMITED",
        "Too many simultaneous requests. Wait for the previous ones to finish.",
      );
    }
    this.inflight.set(user, current + 1);
    try {
      return await fn();
    } finally {
      const left = (this.inflight.get(user) ?? 1) - 1;
      if (left <= 0) this.inflight.delete(user);
      else this.inflight.set(user, left);
    }
  }

  private prune(now: number): void {
    for (const [user, b] of this.buckets) {
      if (now - b.at > 120_000 && !this.inflight.has(user)) this.buckets.delete(user);
    }
    const today = new Date(now).toISOString().slice(0, 10);
    for (const [user, d] of this.daily) if (d.day !== today) this.daily.delete(user);
  }
}
