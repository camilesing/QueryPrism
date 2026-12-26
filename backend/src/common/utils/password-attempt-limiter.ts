// password-attempt-limiter — an in-memory throttle of wrong passwords per
// key (an embed link's password gate, a login account — SECX-05).
// `maxAttempts` failures inside `windowMs` lock the key for `lockMs`; a
// success calls `reset`. Known limitation: one process — behind several
// instances each one counts for itself (the embed gate and the login share
// that caveat; a shared store is a deployment concern, not a code one).
export class PasswordAttemptLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly lockedAt = new Map<string, number>();

  constructor(
    private readonly opts = {
      maxAttempts: 10,
      windowMs: 10 * 60_000,
      lockMs: 5 * 60_000,
    },
  ) {}

  isLocked(key: string, now: number = Date.now()): boolean {
    const locked = this.lockedAt.get(key);
    if (locked === undefined) return false;
    if (now - locked >= this.opts.lockMs) {
      this.lockedAt.delete(key);
      this.failures.delete(key);
      return false;
    }
    return true;
  }

  /** Drop every failure window that fully aged out without reaching the lock.
   *  A key that sees 1..maxAttempts-1 wrong passwords and is then abandoned
   *  (or deleted) kept its timestamps forever; the content limiter prunes on
   *  every call, this one only on lock expiry. */
  prune(now: number = Date.now()): void {
    for (const [key, ats] of this.failures) {
      if (ats.every((at) => now - at >= this.opts.windowMs)) {
        this.failures.delete(key);
      }
    }
  }

  /** Count one wrong password; the maxAttempts-th failure locks the key. */
  recordFailure(key: string, now: number = Date.now()): void {
    if (this.isLocked(key, now)) return;
    this.prune(now);
    const recent = (this.failures.get(key) ?? []).filter(
      (at) => now - at < this.opts.windowMs,
    );
    recent.push(now);
    if (recent.length >= this.opts.maxAttempts) {
      this.lockedAt.set(key, now);
      this.failures.delete(key);
      return;
    }
    this.failures.set(key, recent);
  }

  reset(key: string): void {
    this.failures.delete(key);
    this.lockedAt.delete(key);
  }

  get size(): number {
    return this.failures.size + this.lockedAt.size;
  }
}
