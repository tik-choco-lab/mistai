/** Hello spacing while a request waits for a provider. Providers may throttle
 * replies to one peer (mistl: one per 5 s), and every consumer on a shared node
 * is the same peer, so a single hello can go unanswered. Two intervals span
 * that window and still fit inside the default 10 s provider wait. */
export const DISCOVERY_RETRY_INTERVAL_MS = 2_500;

/** Repeats a hello while at least one request is waiting; one timer per session. */
export class DiscoveryRetry {
  private holders = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly sendHello: () => void) {}

  /** Starts (or shares) the retry loop. The returned release is idempotent. */
  hold(): () => void {
    this.holders += 1;
    this.timer ??= setInterval(() => {
      // A failed discovery hint must not escape the timer; the wait still times out.
      try { this.sendHello(); } catch { /* retry on the next tick */ }
    }, DISCOVERY_RETRY_INTERVAL_MS);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holders -= 1;
      if (this.holders === 0) { clearInterval(this.timer); this.timer = undefined; }
    };
  }
}
