/**
 * The `StorageAdapter` interface — the single seam every storage backend
 * implements. The queue core depends only on this contract and never on a
 * specific dialect, so new backends (MySQL, LibSQL, Mongo, ...) drop in by
 * implementing it and passing the shared conformance test suite.
 *
 * Adapters traffic in plain row DTOs with `unknown` payloads; all generic typing
 * and Zod validation live in the `Queue` layer above.
 */
import type { Job, JobAttempt } from "../types/job.ts";
import type { JobFilter, QueueStats } from "../types/stats.ts";

/** Optional backend capabilities the worker can opt into. Absent = all false. */
export interface AdapterCapabilities {
  /**
   * Backend supports skip-locked-style concurrent claiming across connections
   * (e.g. Postgres `FOR UPDATE SKIP LOCKED`). SQLite/Memory are safe via a single
   * writer / single thread and report `true` for their own model.
   */
  readonly skipLocked: boolean;
  /** Backend can push change notifications (e.g. Postgres `LISTEN/NOTIFY`). */
  readonly listenNotify: boolean;
}

/** Input for enqueueing a new job. Payload is already validated + serialized upstream. */
export interface NewJobInput {
  name: string;
  /** JSON-serializable, schema-validated payload. */
  payload: unknown;
  priority: number;
  runAt: Date;
  maxAttempts: number;
  scheduleId?: string | null;
  idempotencyKey?: string | null;
}

/** Options for {@link StorageAdapter.claimNext}. */
export interface ClaimOptions {
  now: Date;
  /** Lease expiry to set on the claimed job. */
  leaseUntil: Date;
  /** Identifies the claiming worker/instance. */
  instanceId: string;
  /** Restrict to these job names, if provided. */
  names?: string[];
}

/** Arguments for marking an attempt as failed-but-retryable. */
export interface FailRetryArgs {
  jobId: string;
  /** When the job should next become eligible. */
  nextRunAt: Date;
  error: string;
  /** The attempt number that just failed (1-based). */
  attempt: number;
  finishedAt: Date;
}

/** Arguments for marking an attempt as permanently failed. */
export interface FailTerminalArgs {
  jobId: string;
  error: string;
  attempt: number;
  finishedAt: Date;
}

/** A recurring schedule record. */
export interface ScheduleRecord {
  id: string;
  /** Job name to enqueue when the schedule fires. */
  name: string;
  cron: string;
  payload: unknown;
  nextRunAt: Date;
  lastRunAt: Date | null;
  /** Instance currently holding the firing lease. */
  lockedBy: string | null;
  lockedUntil: Date | null;
  enabled: boolean;
}

/** Input for creating or updating a schedule (keyed by `name`). */
export interface NewScheduleInput {
  name: string;
  cron: string;
  payload: unknown;
  nextRunAt: Date;
}

/** Options for {@link StorageAdapter.claimDueSchedule}. */
export interface ClaimScheduleOptions {
  now: Date;
  lockUntil: Date;
  instanceId: string;
}

/**
 * Durable storage contract. Every method is async so async backends (Postgres)
 * fit without changing the interface. SQLite/Memory implement them synchronously
 * under the hood and resolve immediately.
 */
export interface StorageAdapter {
  /** Declares optional backend features the worker may use. */
  readonly capabilities: AdapterCapabilities;

  // ── lifecycle ──────────────────────────────────────────────────────────────
  /** Create tables / run migrations. Idempotent. */
  init(): Promise<void>;
  /** Release connections and resources. */
  close(): Promise<void>;

  // ── enqueue ──────────────────────────────────────────────────────────────
  /**
   * Insert a new job. If `idempotencyKey` is set and already exists, the existing
   * job is returned unchanged (no duplicate is created).
   */
  enqueue(input: NewJobInput): Promise<Job>;

  // ── worker claim/complete ──────────────────────────────────────────────────
  /**
   * Atomically select the single highest-priority eligible job
   * (`status IN ('pending','delayed') AND runAt <= now`), flip it to `active`
   * with the given lease, increment `attempts`, and return it. Returns `null`
   * when nothing is ready. Must be safe against concurrent callers.
   */
  claimNext(opts: ClaimOptions): Promise<Job | null>;
  /** Mark a job completed. */
  markCompleted(jobId: string, finishedAt: Date): Promise<void>;
  /** Mark a failed attempt that will be retried; reschedules to `nextRunAt`. */
  markFailedRetry(args: FailRetryArgs): Promise<void>;
  /** Mark a job permanently failed (retries exhausted). */
  markFailedTerminal(args: FailTerminalArgs): Promise<void>;

  // ── stalled recovery ───────────────────────────────────────────────────────
  /**
   * Reset `active` jobs whose lease expired before `now` back to `pending`.
   * Returns the number recovered.
   */
  recoverStalled(now: Date): Promise<number>;

  // ── attempt history ────────────────────────────────────────────────────────
  /** Record the start of an attempt; returns the new attempt's id. */
  recordAttemptStart(args: {
    jobId: string;
    attempt: number;
    startedAt: Date;
  }): Promise<string>;
  /** Record the end of an attempt. */
  recordAttemptEnd(args: {
    attemptId: string;
    status: "completed" | "failed";
    error: string | null;
    finishedAt: Date;
  }): Promise<void>;

  // ── scheduler ──────────────────────────────────────────────────────────────
  /** Create or update a schedule, keyed by `name`. */
  upsertSchedule(input: NewScheduleInput): Promise<ScheduleRecord>;
  /**
   * Atomically lease one due, unlocked schedule (`nextRunAt <= now`). Returns
   * `null` if none are due. The caller enqueues the job, then calls
   * {@link completeScheduleTick} to advance `nextRunAt`.
   */
  claimDueSchedule(opts: ClaimScheduleOptions): Promise<ScheduleRecord | null>;
  /** Advance a schedule's `nextRunAt`/`lastRunAt` and release its lease. */
  completeScheduleTick(args: {
    scheduleId: string;
    nextRunAt: Date;
    lastRunAt: Date;
  }): Promise<void>;
  /** List all schedules. */
  listSchedules(): Promise<ScheduleRecord[]>;

  // ── inspection (CLI / future web) ──────────────────────────────────────────
  getJob(id: string): Promise<Job | null>;
  getAttempts(jobId: string): Promise<JobAttempt[]>;
  listJobs(filter: JobFilter): Promise<Job[]>;
  countByStatus(): Promise<QueueStats>;

  // ── management mutations (CLI / future web) ────────────────────────────────
  /** Requeue a failed/cancelled job back to `pending`. Returns false if not applicable. */
  requeueJob(id: string, now: Date): Promise<boolean>;
  /** Cancel a pending/delayed job. Returns false if not applicable. */
  cancelJob(id: string): Promise<boolean>;
}