/**
 * In-memory storage adapter. Holds all state in JS structures; nothing is
 * persisted. Intended for tests and ephemeral workloads. Because JavaScript is
 * single-threaded, claim operations are trivially atomic — no row locking needed.
 *
 * Single-process only: state lives in this instance's memory, so it is NOT shared
 * across processes. A worker started in a separate process gets its own empty
 * store and will never see jobs enqueued elsewhere. (Multiple `Queue` instances
 * in the SAME process can share one `MemoryAdapter` instance.) To run a worker as
 * a separate process, use the SQLite or Postgres adapter instead.
 *
 * It is the reference implementation: SQLite and Postgres adapters must exhibit
 * identical behaviour under the shared conformance suite.
 */
import type {
  AdapterCapabilities,
  ClaimOptions,
  ClaimScheduleOptions,
  FailRetryArgs,
  FailTerminalArgs,
  NewJobInput,
  NewScheduleInput,
  ScheduleRecord,
  StorageAdapter,
} from "../adapter.ts";
import type { Job, JobAttempt, JobStatus } from "../../types/job.ts";
import { TERMINAL_STATUSES } from "../../types/job.ts";
import { type JobFilter, type QueueStats, emptyStats } from "../../types/stats.ts";
import { newId } from "../../util/id.ts";

/** Deep-clone a job so callers can't mutate internal state. */
function cloneJob(job: Job): Job {
  return { ...job };
}

export class MemoryAdapter implements StorageAdapter {
  readonly capabilities: AdapterCapabilities = {
    skipLocked: true, // single-threaded: claims never collide
    listenNotify: false,
  };

  private readonly jobs = new Map<string, Job>();
  private readonly attempts = new Map<string, JobAttempt>();
  private readonly schedules = new Map<string, ScheduleRecord>();
  /** Maps idempotency key -> job id for O(1) dedupe. */
  private readonly idempotencyIndex = new Map<string, string>();

  init(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.jobs.clear();
    this.attempts.clear();
    this.schedules.clear();
    this.idempotencyIndex.clear();
    return Promise.resolve();
  }

  enqueue(input: NewJobInput): Promise<Job> {
    if (input.idempotencyKey != null) {
      const existingId = this.idempotencyIndex.get(input.idempotencyKey);
      if (existingId) {
        return Promise.resolve(cloneJob(this.jobs.get(existingId)!));
      }
    }

    const now = new Date();
    const status: JobStatus = input.runAt.getTime() > now.getTime() ? "delayed" : "pending";
    const job: Job = {
      id: newId(),
      name: input.name,
      payload: input.payload,
      status,
      priority: input.priority,
      attempts: 0,
      maxAttempts: input.maxAttempts,
      runAt: input.runAt,
      leaseExpiresAt: null,
      lockedBy: null,
      lastError: null,
      scheduleId: input.scheduleId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    if (job.idempotencyKey != null) {
      this.idempotencyIndex.set(job.idempotencyKey, job.id);
    }
    return Promise.resolve(cloneJob(job));
  }

  claimNext(opts: ClaimOptions): Promise<Job | null> {
    const nowMs = opts.now.getTime();
    const nameSet = opts.names && opts.names.length > 0 ? new Set(opts.names) : null;

    const candidates: Job[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "pending" && job.status !== "delayed") continue;
      if (job.runAt.getTime() > nowMs) continue;
      if (nameSet && !nameSet.has(job.name)) continue;
      candidates.push(job);
    }

    if (candidates.length === 0) return Promise.resolve(null);

    // priority DESC, runAt ASC, createdAt ASC
    candidates.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.runAt.getTime() !== b.runAt.getTime()) return a.runAt.getTime() - b.runAt.getTime();
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    const job = candidates[0]!;
    job.status = "active";
    job.attempts += 1;
    job.leaseExpiresAt = opts.leaseUntil;
    job.lockedBy = opts.instanceId;
    job.updatedAt = opts.now;
    return Promise.resolve(cloneJob(job));
  }

  markCompleted(jobId: string, finishedAt: Date): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      job.status = "completed";
      job.leaseExpiresAt = null;
      job.lockedBy = null;
      job.updatedAt = finishedAt;
    }
    return Promise.resolve();
  }

  markFailedRetry(args: FailRetryArgs): Promise<void> {
    const job = this.jobs.get(args.jobId);
    if (job) {
      // Compare against the (clock-derived) finish time, not wall time, so the
      // label is correct under any injected clock.
      job.status = args.nextRunAt.getTime() > args.finishedAt.getTime() ? "delayed" : "pending";
      job.runAt = args.nextRunAt;
      job.lastError = args.error;
      job.leaseExpiresAt = null;
      job.lockedBy = null;
      job.updatedAt = args.finishedAt;
    }
    return Promise.resolve();
  }

  markFailedTerminal(args: FailTerminalArgs): Promise<void> {
    const job = this.jobs.get(args.jobId);
    if (job) {
      job.status = "failed";
      job.lastError = args.error;
      job.leaseExpiresAt = null;
      job.lockedBy = null;
      job.updatedAt = args.finishedAt;
    }
    return Promise.resolve();
  }

  recoverStalled(now: Date): Promise<number> {
    const nowMs = now.getTime();
    let recovered = 0;
    for (const job of this.jobs.values()) {
      if (
        job.status === "active" &&
        job.leaseExpiresAt != null &&
        job.leaseExpiresAt.getTime() < nowMs
      ) {
        job.status = job.runAt.getTime() > nowMs ? "delayed" : "pending";
        job.leaseExpiresAt = null;
        job.lockedBy = null;
        job.updatedAt = now;
        recovered += 1;
      }
    }
    return Promise.resolve(recovered);
  }

  recordAttemptStart(args: {
    jobId: string;
    attempt: number;
    startedAt: Date;
  }): Promise<string> {
    const attempt: JobAttempt = {
      id: newId(),
      jobId: args.jobId,
      attempt: args.attempt,
      status: "failed", // provisional until recordAttemptEnd
      error: null,
      startedAt: args.startedAt,
      finishedAt: null,
      durationMs: null,
    };
    this.attempts.set(attempt.id, attempt);
    return Promise.resolve(attempt.id);
  }

  recordAttemptEnd(args: {
    attemptId: string;
    status: "completed" | "failed";
    error: string | null;
    finishedAt: Date;
  }): Promise<void> {
    const attempt = this.attempts.get(args.attemptId);
    if (attempt) {
      attempt.status = args.status;
      attempt.error = args.error;
      attempt.finishedAt = args.finishedAt;
      attempt.durationMs = args.finishedAt.getTime() - attempt.startedAt.getTime();
    }
    return Promise.resolve();
  }

  upsertSchedule(input: NewScheduleInput): Promise<ScheduleRecord> {
    const existing = [...this.schedules.values()].find((s) => s.name === input.name);
    if (existing) {
      existing.cron = input.cron;
      existing.payload = input.payload;
      existing.nextRunAt = input.nextRunAt;
      existing.enabled = true;
      return Promise.resolve({ ...existing });
    }
    const record: ScheduleRecord = {
      id: newId(),
      name: input.name,
      cron: input.cron,
      payload: input.payload,
      nextRunAt: input.nextRunAt,
      lastRunAt: null,
      lockedBy: null,
      lockedUntil: null,
      enabled: true,
    };
    this.schedules.set(record.id, record);
    return Promise.resolve({ ...record });
  }

  claimDueSchedule(opts: ClaimScheduleOptions): Promise<ScheduleRecord | null> {
    const nowMs = opts.now.getTime();
    const due = [...this.schedules.values()]
      .filter(
        (s) =>
          s.enabled &&
          s.nextRunAt.getTime() <= nowMs &&
          (s.lockedUntil == null || s.lockedUntil.getTime() < nowMs),
      )
      .sort((a, b) => a.nextRunAt.getTime() - b.nextRunAt.getTime());

    const schedule = due[0];
    if (!schedule) return Promise.resolve(null);

    schedule.lockedBy = opts.instanceId;
    schedule.lockedUntil = opts.lockUntil;
    return Promise.resolve({ ...schedule });
  }

  completeScheduleTick(args: {
    scheduleId: string;
    nextRunAt: Date;
    lastRunAt: Date;
  }): Promise<void> {
    const schedule = this.schedules.get(args.scheduleId);
    if (schedule) {
      schedule.nextRunAt = args.nextRunAt;
      schedule.lastRunAt = args.lastRunAt;
      schedule.lockedBy = null;
      schedule.lockedUntil = null;
    }
    return Promise.resolve();
  }

  listSchedules(): Promise<ScheduleRecord[]> {
    return Promise.resolve([...this.schedules.values()].map((s) => ({ ...s })));
  }

  getJob(id: string): Promise<Job | null> {
    const job = this.jobs.get(id);
    return Promise.resolve(job ? cloneJob(job) : null);
  }

  getAttempts(jobId: string): Promise<JobAttempt[]> {
    const list = [...this.attempts.values()]
      .filter((a) => a.jobId === jobId)
      .sort((a, b) => a.attempt - b.attempt)
      .map((a) => ({ ...a }));
    return Promise.resolve(list);
  }

  listJobs(filter: JobFilter): Promise<Job[]> {
    const statuses = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : null;
    let list = [...this.jobs.values()].filter((job) => {
      if (statuses && !statuses.has(job.status)) return false;
      if (filter.name && job.name !== filter.name) return false;
      return true;
    });

    const orderBy = filter.orderBy ?? "createdAt";
    const dir = (filter.order ?? "desc") === "asc" ? 1 : -1;
    list.sort((a, b) => {
      const av = orderBy === "priority" ? a.priority : a[orderBy].getTime();
      const bv = orderBy === "priority" ? b.priority : b[orderBy].getTime();
      return (av - bv) * dir;
    });

    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? 50;
    return Promise.resolve(list.slice(offset, offset + limit).map(cloneJob));
  }

  countByStatus(): Promise<QueueStats> {
    const stats = emptyStats();
    for (const job of this.jobs.values()) {
      stats[job.status] += 1;
      stats.total += 1;
    }
    return Promise.resolve(stats);
  }

  requeueJob(id: string, now: Date): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || (job.status !== "failed" && job.status !== "cancelled")) {
      return Promise.resolve(false);
    }
    job.status = "pending";
    job.runAt = now;
    job.leaseExpiresAt = null;
    job.lockedBy = null;
    job.lastError = null;
    job.updatedAt = now;
    return Promise.resolve(true);
  }

  cancelJob(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || (job.status !== "pending" && job.status !== "delayed")) {
      return Promise.resolve(false);
    }
    job.status = "cancelled";
    job.updatedAt = new Date();
    return Promise.resolve(true);
  }
}

/** Statuses that block re-enqueue (re-exported for adapter parity/tests). */
export { TERMINAL_STATUSES };