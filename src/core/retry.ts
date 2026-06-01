/**
 * Backoff computation for retries.
 */
import type { BackoffStrategy, RetryPolicy } from "../types/config.ts";

const DEFAULT_FACTOR = 2;

/**
 * Compute the delay (ms) before the next retry.
 *
 * @param strategy - fixed or exponential backoff configuration.
 * @param attempt  - the attempt that just failed (1-based). The first retry uses `attempt = 1`.
 * @param jitter   - if true, randomize the result by ±50% to avoid thundering herds.
 */
export function backoffDelay(
  strategy: BackoffStrategy,
  attempt: number,
  jitter = true,
): number {
  let delay: number;

  if (strategy.type === "fixed") {
    delay = strategy.delayMs;
  } else {
    const factor = strategy.factor ?? DEFAULT_FACTOR;
    // attempt 1 -> baseMs, attempt 2 -> baseMs*factor, ...
    delay = strategy.baseMs * Math.pow(factor, Math.max(0, attempt - 1));
    if (strategy.maxMs != null) delay = Math.min(delay, strategy.maxMs);
  }

  if (jitter) {
    // ±50% uniform jitter.
    const spread = delay * 0.5;
    delay = delay - spread + Math.random() * spread * 2;
  }

  return Math.max(0, Math.round(delay));
}

/** Merge a per-job partial retry policy over the queue default. */
export function resolveRetryPolicy(
  base: RetryPolicy,
  override: Partial<RetryPolicy> | undefined,
): RetryPolicy {
  if (!override) return base;
  return {
    maxAttempts: override.maxAttempts ?? base.maxAttempts,
    backoff: override.backoff ?? base.backoff,
    jitter: override.jitter ?? base.jitter,
  };
}