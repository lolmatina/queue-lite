/**
 * Core job record types shared across the queue, adapters, and CLI.
 */

/**
 * Lifecycle status of a job.
 *
 * - `pending`   — ready to run (`runAt <= now`), waiting for a worker.
 * - `delayed`   — scheduled for the future (`runAt > now`); becomes claimable once due.
 * - `active`    — claimed by a worker and currently leased.
 * - `completed` — handler succeeded (terminal).
 * - `failed`    — retries exhausted (terminal).
 * - `cancelled` — cancelled by a user before running (terminal).
 */
export type JobStatus =
  | "pending"
  | "delayed"
  | "active"
  | "completed"
  | "failed"
  | "cancelled";

/** Terminal statuses a job can no longer leave on its own. */
export const TERMINAL_STATUSES: readonly JobStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

/** A durable job record as stored and read back from a {@link StorageAdapter}. */
export interface Job<TName extends string = string, TPayload = unknown> {
  /** Globally unique id (UUID v4). */
  id: string;
  /** Job type name; selects the registered handler. */
  name: TName;
  /** Validated, deserialized payload passed to the handler. */
  payload: TPayload;
  status: JobStatus;
  /** Higher runs sooner. Default `0`. */
  priority: number;
  /** Number of attempts made so far (incremented when an attempt starts). */
  attempts: number;
  /** Maximum attempts before the job is marked permanently `failed`. */
  maxAttempts: number;
  /** Earliest time the job is eligible to run. */
  runAt: Date;
  /** When the current `active` lease expires (used for stalled-job recovery). */
  leaseExpiresAt: Date | null;
  /** Worker/instance id currently holding the job, if `active`. */
  lockedBy: string | null;
  /** Serialized message + stack of the most recent failure. */
  lastError: string | null;
  /** Set when the job was produced by a cron schedule. */
  scheduleId: string | null;
  /** Optional dedupe key; enqueueing a duplicate key is a no-op. */
  idempotencyKey: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A single execution attempt of a job, recorded for history/inspection. */
export interface JobAttempt {
  id: string;
  jobId: string;
  /** 1-based attempt number. */
  attempt: number;
  status: "completed" | "failed";
  /** Serialized error for failed attempts; `null` on success. */
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
}

/** Minimal logger interface; defaults to `console`. */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/** Context object passed to a job handler. */
export interface JobContext<TPayload = unknown> {
  /** The job being processed (read-only snapshot). */
  readonly job: Readonly<Job<string, TPayload>>;
  /** Convenience accessor for `job.payload`. */
  readonly payload: TPayload;
  /** Current attempt number (1-based). */
  readonly attempt: number;
  /** Aborted when the queue is shutting down or the handler exceeds `timeoutMs`. */
  readonly signal: AbortSignal;
  /** Logger scoped to this job. */
  readonly logger: Logger;
}

/** Per-enqueue options that override job-definition defaults. */
export interface JobOptions {
  /** Higher runs sooner. Overrides the job definition's default priority. */
  priority?: number;
  /** Delay before the job becomes eligible, in milliseconds. Mutually exclusive with `runAt`. */
  delayMs?: number;
  /** Absolute time the job becomes eligible. Mutually exclusive with `delayMs`. */
  runAt?: Date;
  /** Override the job definition's `maxAttempts`. */
  maxAttempts?: number;
  /** Dedupe key; a second enqueue with the same key is ignored. */
  idempotencyKey?: string;
}