/**
 * Configuration types for the queue, worker, scheduler, and retries.
 */
import type { StorageAdapter } from "../storage/adapter.ts";
import type { Clock } from "../core/clock.ts";
import type { JobDefinition, JobDefinitionArray } from "./definition.ts";
import type { Logger } from "./job.ts";

/** Backoff strategy controlling the delay between retries. */
export type BackoffStrategy =
  | { type: "fixed"; delayMs: number }
  | {
      type: "exponential";
      /** Delay for the first retry, in ms. */
      baseMs: number;
      /** Growth factor per attempt. Default `2`. */
      factor?: number;
      /** Upper bound on the computed delay, in ms. */
      maxMs?: number;
    };

/** How a job type retries after a failed attempt. */
export interface RetryPolicy {
  /** Total attempts allowed (including the first). Default `3`. */
  maxAttempts: number;
  backoff: BackoffStrategy;
  /** Randomize the delay by ±50% to avoid thundering herds. Default `true`. */
  jitter?: boolean;
}

/** Tuning for the worker polling loop. */
export interface WorkerConfig {
  /** Max jobs processed concurrently by this instance. Default `1`. */
  concurrency?: number;
  /** Delay between polls when no work was found, in ms. Default `1000`. */
  pollIntervalMs?: number;
  /** How long a claimed job is leased before it's considered stalled, in ms. Default `30000`. */
  leaseDurationMs?: number;
  /** How often stalled jobs are recovered, in ms. Default `leaseDurationMs / 2`. */
  recoverIntervalMs?: number;
  /** Default per-attempt handler timeout, in ms. `0` disables. Default `0`. */
  timeoutMs?: number;
  /** Restrict this worker to a subset of job names. Default: all registered. */
  names?: string[];
}

/** Tuning for the cron scheduler loop. */
export interface SchedulerConfig {
  /** How often due schedules are checked, in ms. Default `5000`. */
  tickIntervalMs?: number;
  /** How long a schedule is leased while firing, in ms. Default `30000`. */
  lockDurationMs?: number;
  /** IANA timezone used to compute cron next-run times. Default: system local. */
  timezone?: string;
}

/**
 * Configuration for {@link createQueue}.
 *
 * @typeParam TDefs - the tuple of job definitions; payload/name types are inferred from it.
 */
export interface QueueConfig<TDefs extends JobDefinitionArray = JobDefinition[]> {
  /** Storage backend (SQLite, Postgres, or Memory). */
  storage: StorageAdapter;
  /** Registered job definitions, created with `defineJob`. */
  jobs: TDefs;
  worker?: WorkerConfig;
  scheduler?: SchedulerConfig;
  /** Default retry policy applied to jobs that don't specify their own. */
  defaultRetry?: RetryPolicy;
  /** Identifies this process for leases and schedule locks. Default: random uuid. */
  instanceId?: string;
  /** Injectable clock for deterministic tests. Default: system clock. */
  clock?: Clock;
  logger?: Logger;
}

/** The built-in default retry policy. */
export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 3,
  backoff: { type: "exponential", baseMs: 1000, factor: 2, maxMs: 60_000 },
  jitter: true,
};