/**
 * Postgres storage adapter for multi-server deployments. Built on the `postgres`
 * (porsager) driver, which is an optional peer dependency — imported dynamically
 * in {@link PostgresAdapter.init} so non-Postgres users never need it installed.
 *
 * Concurrency safety comes from `SELECT ... FOR UPDATE SKIP LOCKED`: each
 * connection claims a distinct row, so many workers across many servers poll the
 * same table without ever double-processing a job.
 */
import type { Sql } from "postgres";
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
import { type JobFilter, type QueueStats, emptyStats } from "../../types/stats.ts";
import { AdapterError } from "../../core/errors.ts";
import { newId } from "../../util/id.ts";
import { asJsonValue } from "../../util/json.ts";
import { SCHEMA_SQL } from "./schema.ts";

/** Row shape returned by Postgres (snake_case; Dates/objects already mapped by the driver). */
interface JobRow {
  id: string;
  name: string;
  payload: unknown;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  lease_expires_at: Date | null;
  locked_by: string | null;
  last_error: string | null;
  schedule_id: string | null;
  idempotency_key: string | null;
  created_at: Date;
  updated_at: Date;
}

interface AttemptRow {
  id: string;
  job_id: string;
  attempt: number;
  status: "completed" | "failed";
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
  duration_ms: number | null;
}

interface ScheduleRow {
  id: string;
  name: string;
  cron: string;
  payload: unknown;
  next_run_at: Date;
  last_run_at: Date | null;
  locked_by: string | null;
  locked_until: Date | null;
  enabled: boolean;
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    name: row.name,
    payload: row.payload,
    status: row.status,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at,
    leaseExpiresAt: row.lease_expires_at,
    lockedBy: row.locked_by,
    lastError: row.last_error,
    scheduleId: row.schedule_id,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToAttempt(row: AttemptRow): JobAttempt {
  return {
    id: row.id,
    jobId: row.job_id,
    attempt: row.attempt,
    status: row.status,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
  };
}

function rowToSchedule(row: ScheduleRow): ScheduleRecord {
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    payload: row.payload,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lockedBy: row.locked_by,
    lockedUntil: row.locked_until,
    enabled: row.enabled,
  };
}

export interface PostgresAdapterOptions {
  /** Postgres connection string, e.g. `postgres://user:pass@host:5432/db`. */
  connectionString: string;
  /** Extra options forwarded to the `postgres` driver (pool size, ssl, ...). */
  options?: Record<string, unknown>;
}

export class PostgresAdapter implements StorageAdapter {
  readonly capabilities: AdapterCapabilities = {
    skipLocked: true,
    listenNotify: true, // available for future push-based wakeups
  };

  private sql: Sql | null = null;
  private readonly connectionString: string;
  private readonly extraOptions: Record<string, unknown>;

  constructor(options: string | PostgresAdapterOptions) {
    if (typeof options === "string") {
      this.connectionString = options;
      this.extraOptions = {};
    } else {
      this.connectionString = options.connectionString;
      this.extraOptions = options.options ?? {};
    }
  }

  private get db(): Sql {
    if (!this.sql) throw new AdapterError("PostgresAdapter used before init()");
    return this.sql;
  }

  async init(): Promise<void> {
    if (this.sql) return;
    const mod = await import("postgres");
    const postgres = (mod.default ?? mod) as (conn: string, opts?: unknown) => Sql;
    this.sql = postgres(this.connectionString, this.extraOptions);
    await this.sql.unsafe(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.sql?.end({ timeout: 5 });
    this.sql = null;
  }

  async enqueue(input: NewJobInput): Promise<Job> {
    const sql = this.db;
    const now = new Date();
    const status: JobStatus = input.runAt.getTime() > now.getTime() ? "delayed" : "pending";

    if (input.idempotencyKey != null) {
      const existing = await sql<JobRow[]>`
        SELECT * FROM jobs WHERE idempotency_key = ${input.idempotencyKey}`;
      if (existing.length > 0) return rowToJob(existing[0]!);
    }

    const rows = await sql<JobRow[]>`
      INSERT INTO jobs
        (id, name, payload, status, priority, attempts, max_attempts,
         run_at, schedule_id, idempotency_key, created_at, updated_at)
      VALUES (
        ${newId()}, ${input.name}, ${sql.json(asJsonValue(input.payload))}, ${status},
        ${input.priority}, 0, ${input.maxAttempts}, ${input.runAt},
        ${input.scheduleId ?? null}, ${input.idempotencyKey ?? null}, ${now}, ${now})
      RETURNING *`;
    return rowToJob(rows[0]!);
  }

  async claimNext(opts: ClaimOptions): Promise<Job | null> {
    const sql = this.db;
    const hasNames = opts.names != null && opts.names.length > 0;
    const nameFilter = hasNames ? sql`AND name = ANY(${opts.names as string[]})` : sql``;

    const rows = await sql<JobRow[]>`
      UPDATE jobs
         SET status = 'active',
             attempts = attempts + 1,
             lease_expires_at = ${opts.leaseUntil},
             locked_by = ${opts.instanceId},
             updated_at = ${opts.now}
       WHERE id = (
         SELECT id FROM jobs
         WHERE status IN ('pending', 'delayed')
           AND run_at <= ${opts.now}
           ${nameFilter}
         ORDER BY priority DESC, run_at ASC, created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`;
    return rows.length > 0 ? rowToJob(rows[0]!) : null;
  }

  async markCompleted(jobId: string, finishedAt: Date): Promise<void> {
    await this.db`
      UPDATE jobs SET status = 'completed', lease_expires_at = NULL,
                      locked_by = NULL, updated_at = ${finishedAt}
       WHERE id = ${jobId}`;
  }

  async markFailedRetry(args: FailRetryArgs): Promise<void> {
    // Compare against the clock-derived finish time, not wall time.
    const status: JobStatus = args.nextRunAt.getTime() > args.finishedAt.getTime() ? "delayed" : "pending";
    await this.db`
      UPDATE jobs SET status = ${status}, run_at = ${args.nextRunAt},
                      last_error = ${args.error}, lease_expires_at = NULL,
                      locked_by = NULL, updated_at = ${args.finishedAt}
       WHERE id = ${args.jobId}`;
  }

  async markFailedTerminal(args: FailTerminalArgs): Promise<void> {
    await this.db`
      UPDATE jobs SET status = 'failed', last_error = ${args.error},
                      lease_expires_at = NULL, locked_by = NULL, updated_at = ${args.finishedAt}
       WHERE id = ${args.jobId}`;
  }

  async recoverStalled(now: Date): Promise<number> {
    const result = await this.db`
      UPDATE jobs
         SET status = CASE WHEN run_at > ${now} THEN 'delayed' ELSE 'pending' END,
             lease_expires_at = NULL, locked_by = NULL, updated_at = ${now}
       WHERE status = 'active' AND lease_expires_at < ${now}`;
    return result.count;
  }

  async recordAttemptStart(args: {
    jobId: string;
    attempt: number;
    startedAt: Date;
  }): Promise<string> {
    const id = newId();
    await this.db`
      INSERT INTO job_attempts (id, job_id, attempt, status, started_at)
      VALUES (${id}, ${args.jobId}, ${args.attempt}, 'failed', ${args.startedAt})`;
    return id;
  }

  async recordAttemptEnd(args: {
    attemptId: string;
    status: "completed" | "failed";
    error: string | null;
    finishedAt: Date;
  }): Promise<void> {
    await this.db`
      UPDATE job_attempts
         SET status = ${args.status}, error = ${args.error}, finished_at = ${args.finishedAt},
             duration_ms = EXTRACT(EPOCH FROM (${args.finishedAt} - started_at)) * 1000
       WHERE id = ${args.attemptId}`;
  }

  async upsertSchedule(input: NewScheduleInput): Promise<ScheduleRecord> {
    const sql = this.db;
    const rows = await sql<ScheduleRow[]>`
      INSERT INTO schedules (id, name, cron, payload, next_run_at, enabled)
      VALUES (${newId()}, ${input.name}, ${input.cron}, ${sql.json(asJsonValue(input.payload))},
              ${input.nextRunAt}, TRUE)
      ON CONFLICT (name) DO UPDATE
        SET cron = EXCLUDED.cron, payload = EXCLUDED.payload,
            next_run_at = EXCLUDED.next_run_at, enabled = TRUE
      RETURNING *`;
    return rowToSchedule(rows[0]!);
  }

  async claimDueSchedule(opts: ClaimScheduleOptions): Promise<ScheduleRecord | null> {
    const rows = await this.db<ScheduleRow[]>`
      UPDATE schedules
         SET locked_by = ${opts.instanceId}, locked_until = ${opts.lockUntil}
       WHERE id = (
         SELECT id FROM schedules
         WHERE enabled = TRUE
           AND next_run_at <= ${opts.now}
           AND (locked_until IS NULL OR locked_until < ${opts.now})
         ORDER BY next_run_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`;
    return rows.length > 0 ? rowToSchedule(rows[0]!) : null;
  }

  async completeScheduleTick(args: {
    scheduleId: string;
    nextRunAt: Date;
    lastRunAt: Date;
  }): Promise<void> {
    await this.db`
      UPDATE schedules
         SET next_run_at = ${args.nextRunAt}, last_run_at = ${args.lastRunAt},
             locked_by = NULL, locked_until = NULL
       WHERE id = ${args.scheduleId}`;
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    const rows = await this.db<ScheduleRow[]>`SELECT * FROM schedules ORDER BY name ASC`;
    return rows.map(rowToSchedule);
  }

  async getJob(id: string): Promise<Job | null> {
    const rows = await this.db<JobRow[]>`SELECT * FROM jobs WHERE id = ${id}`;
    return rows.length > 0 ? rowToJob(rows[0]!) : null;
  }

  async getAttempts(jobId: string): Promise<JobAttempt[]> {
    const rows = await this.db<AttemptRow[]>`
      SELECT * FROM job_attempts WHERE job_id = ${jobId}
      ORDER BY attempt ASC, started_at ASC`;
    return rows.map(rowToAttempt);
  }

  async listJobs(filter: JobFilter): Promise<Job[]> {
    const sql = this.db;
    const statuses = filter.status
      ? Array.isArray(filter.status)
        ? filter.status
        : [filter.status]
      : null;

    const orderColumn = { createdAt: "created_at", runAt: "run_at", priority: "priority" }[
      filter.orderBy ?? "createdAt"
    ];
    const ascending = (filter.order ?? "desc") === "asc";
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;

    const rows = await sql<JobRow[]>`
      SELECT * FROM jobs
      WHERE ${statuses ? sql`status = ANY(${statuses})` : sql`TRUE`}
        AND ${filter.name ? sql`name = ${filter.name}` : sql`TRUE`}
      ORDER BY ${sql(orderColumn)} ${ascending ? sql`ASC` : sql`DESC`}
      LIMIT ${limit} OFFSET ${offset}`;
    return rows.map(rowToJob);
  }

  async countByStatus(): Promise<QueueStats> {
    const rows = await this.db<{ status: JobStatus; n: string }[]>`
      SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`;
    const stats = emptyStats();
    for (const { status, n } of rows) {
      const count = Number(n);
      stats[status] += count;
      stats.total += count;
    }
    return stats;
  }

  async requeueJob(id: string, now: Date): Promise<boolean> {
    const result = await this.db`
      UPDATE jobs SET status = 'pending', run_at = ${now}, lease_expires_at = NULL,
                      locked_by = NULL, last_error = NULL, updated_at = ${now}
       WHERE id = ${id} AND status IN ('failed', 'cancelled')`;
    return result.count > 0;
  }

  async cancelJob(id: string): Promise<boolean> {
    const result = await this.db`
      UPDATE jobs SET status = 'cancelled', updated_at = ${new Date()}
       WHERE id = ${id} AND status IN ('pending', 'delayed')`;
    return result.count > 0;
  }
}