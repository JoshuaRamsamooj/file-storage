/**
 * In-memory fixed-window limiter for failed attempts (e.g. sign-in per email).
 * Per-process only: put a shared store (Redis) behind the same interface when
 * running multiple instances.
 */
export class AttemptLimiter {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until `key` may try again, or 0 if allowed. */
  retryAfter(key: string): number {
    const entry = this.attempts.get(key);
    if (!entry) return 0;
    const now = this.now();
    if (now >= entry.resetAt) {
      this.attempts.delete(key);
      return 0;
    }
    return entry.count >= this.maxAttempts ? entry.resetAt - now : 0;
  }

  recordFailure(key: string): void {
    const now = this.now();
    const entry = this.attempts.get(key);
    if (!entry || now >= entry.resetAt) this.attempts.set(key, { count: 1, resetAt: now + this.windowMs });
    else entry.count++;
    if (this.attempts.size > 100_000) this.prune();
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.attempts) if (now >= v.resetAt) this.attempts.delete(k);
  }
}
