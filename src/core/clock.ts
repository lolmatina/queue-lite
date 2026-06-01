/**
 * Clock abstraction so all time-dependent logic (run_at, leases, backoff,
 * scheduler ticks) reads from an injectable source. Tests use {@link FakeClock}
 * to drive time deterministically without real timers.
 */

export interface Clock {
  /** Current time. */
  now(): Date;
  /** Resolve after `ms`, respecting `signal` if provided. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** Real wall-clock backed by `Date.now` and `setTimeout`. */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          resolve();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
}

/**
 * Manually-advanced clock for tests. `sleep` resolves immediately so loops run
 * without real delays; call {@link FakeClock.advance} to move time forward.
 */
export class FakeClock implements Clock {
  private current: number;

  constructor(startMs = 0) {
    this.current = startMs;
  }

  now(): Date {
    return new Date(this.current);
  }

  /** Move the clock forward by `ms`. */
  advance(ms: number): void {
    this.current += ms;
  }

  /** Set the clock to an absolute epoch-ms time. */
  set(ms: number): void {
    this.current = ms;
  }

  sleep(): Promise<void> {
    // Deterministic: never actually waits. Tests advance time explicitly.
    return Promise.resolve();
  }
}