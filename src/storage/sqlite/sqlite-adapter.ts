/**
 * SQLite storage adapter. Runs on any runtime via a small driver abstraction
 * (see {@link openSqliteDriver}): `bun:sqlite` on Bun, `node:sqlite` on Node
 * >= 22.5, or `better-sqlite3` as a fallback — all with zero changes to this
 * adapter or your code.
 *
 * `claimNext` is atomic via a single `UPDATE ... WHERE id = (SELECT ... LIMIT 1)
 * RETURNING *` statement. SQLite serializes writers (a single write transaction
 * at a time), so two workers can never claim the same row.
 *
 * The concrete driver is imported dynamically in {@link SqliteAdapter.init} so
 * that merely importing this module never hard-fails on a runtime that lacks a
 * given driver.
 */
import { type SqliteDriver, type SqlParam, openSqliteDriver } from "./driver.ts";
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
import { PRAGMAS, SCHEMA_SQL, SCHEMA_VERSION } from "./schema.ts";

/** Raw `jobs` row shape as returned by SQLite. */
interface JobRow {
  id: string;
  name: string;
  payload: string;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_at: number;
  lease_expires_at: number | null;
  locked_by: string | null;
  last_error: string | null;
  schedule_id: string | null;
  idempotency_key: string | null;
  created_at: number;
  updated_at: number;
}

interface AttemptRow {
  id: string;
  job_id: string;
  attempt: number;
  status: "completed" | "failed";
  error: string | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
}

interface ScheduleRow {
  id: string;
  name: string;
  cron: string;
  payload: string;
  next_run_at: number;
  last_run_at: number | null;
  locked_by: string | null;
  locked_until: number | null;
  enabled: number;
}

const toDate = (ms: number | null): Date | null => (ms == null ? null : new Date(ms));

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    name: row.name,
    payload: JSON.parse(row.payload) as unknown,
    status: row.status,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: new Date(row.run_at),
    leaseExpiresAt: toDate(row.lease_expires_at),
    lockedBy: row.locked_by,
    lastError: row.last_error,
    scheduleId: row.schedule_id,
    idempotencyKey: row.idempotency_key,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function rowToAttempt(row: AttemptRow): JobAttempt {
  return {
    id: row.id,
    jobId: row.job_id,
    attempt: row.attempt,
    status: row.status,
    error: row.error,
    startedAt: new Date(row.started_at),
    finishedAt: toDate(row.finished_at),
    durationMs: row.duration_ms,
  };
}

function rowToSchedule(row: ScheduleRow): ScheduleRecord {
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    payload: JSON.parse(row.payload) as unknown,
    nextRunAt: new Date(row.next_run_at),
    lastRunAt: toDate(row.last_run_at),
    lockedBy: row.locked_by,
    lockedUntil: toDate(row.locked_until),
    enabled: row.enabled === 1,
  };
}

export interface SqliteAdapterOptions {
  /** Database file path, or `:memory:` for an ephemeral in-process DB. */
  path?: string;
}

export class SqliteAdapter implements StorageAdapter {
  readonly capabilities: AdapterCapabilities = {
    skipLocked: true, // single-writer model is collision-free
    listenNotify: false,
  };

  private driver: SqliteDriver | null = null;
  private readonly path: string;

  constructor(options: string | SqliteAdapterOptions = {}) {
    this.path = typeof options === "string" ? options : (options.path ?? ":memory:");
  }

  private get conn(): SqliteDriver {
    if (!this.driver) throw new AdapterError("SqliteAdapter used before init()");
    return this.driver;
  }

  async init(): Promise<void> {
    if (this.driver) return;
    const driver = await openSqliteDriver(this.path);
    driver.exec(PRAGMAS);
    driver.exec(SCHEMA_SQL);
    driver.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    this.driver = driver;
  }

  close(): Promise<void> {
    this.driver?.close();
    this.driver = null;
    return Promise.resolve();
  }

  enqueue(input: NewJobInput): Promise<Job> {
    const now = Date.now();
    const runAtMs = input.runAt.getTime();
    const status: JobStatus = runAtMs > now ? "delayed" : "pending";

    // Honor idempotency: return the existing job if the key already exists.
    if (input.idempotencyKey != null) {
      const existing = this.conn
        .prepare(`SELECT * FROM jobs WHERE idempotency_key = ?`)
        .get<JobRow>([input.idempotencyKey]);
      if (existing) return Promise.resolve(rowToJob(existing));
    }

    const row = this.conn
      .prepare(
        `INSERT INTO jobs
           (id, name, payload, status, priority, attempts, max_attempts,
            run_at, lease_expires_at, locked_by, last_error, schedule_id,
            idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get<JobRow>([
        newId(),
        input.name,
        JSON.stringify(input.payload ?? null),
        status,
        input.priority,
        input.maxAttempts,
        runAtMs,
        input.scheduleId ?? null,
        input.idempotencyKey ?? null,
        now,
        now,
      ])!;
    return Promise.resolve(rowToJob(row));
  }

  claimNext(opts: ClaimOptions): Promise<Job | null> {
    const nowMs = opts.now.getTime();
    const hasNames = opts.names != null && opts.names.length > 0;
    const nameClause = hasNames
      ? `AND name IN (${opts.names!.map(() => "?").join(", ")})`
      : "";

    const params: SqlParam[] = [
      opts.leaseUntil.getTime(),
      opts.instanceId,
      nowMs,
      nowMs,
      ...(hasNames ? opts.names! : []),
    ];
    const row = this.conn
      .prepare(
        `UPDATE jobs
           SET status = 'active',
               attempts = attempts + 1,
               lease_expires_at = ?,
               locked_by = ?,
               updated_at = ?
         WHERE id = (
           SELECT id FROM jobs
           WHERE status IN ('pending', 'delayed')
             AND run_at <= ?
             ${nameClause}
           ORDER BY priority DESC, run_at ASC, created_at ASC
           LIMIT 1
         )
         RETURNING *`,
      )
      .get<JobRow>(params);
    return Promise.resolve(row ? rowToJob(row) : null);
  }

  markCompleted(jobId: string, finishedAt: Date): Promise<void> {
    this.conn
      .prepare(
        `UPDATE jobs
           SET status = 'completed', lease_expires_at = NULL, locked_by = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run([finishedAt.getTime(), jobId]);
    return Promise.resolve();
  }

  markFailedRetry(args: FailRetryArgs): Promise<void> {
    const nextMs = args.nextRunAt.getTime();
    // Compare against the clock-derived finish time, not wall time.
    const status: JobStatus = nextMs > args.finishedAt.getTime() ? "delayed" : "pending";
    this.conn
      .prepare(
        `UPDATE jobs
           SET status = ?, run_at = ?, last_error = ?,
               lease_expires_at = NULL, locked_by = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run([status, nextMs, args.error, args.finishedAt.getTime(), args.jobId]);
    return Promise.resolve();
  }

  markFailedTerminal(args: FailTerminalArgs): Promise<void> {
    this.conn
      .prepare(
        `UPDATE jobs
           SET status = 'failed', last_error = ?,
               lease_expires_at = NULL, locked_by = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run([args.error, args.finishedAt.getTime(), args.jobId]);
    return Promise.resolve();
  }

  recoverStalled(now: Date): Promise<number> {
    const nowMs = now.getTime();
    // Past-due jobs go back to 'pending'; future-dated (rare) back to 'delayed'.
    const { changes } = this.conn
      .prepare(
        `UPDATE jobs
           SET status = CASE WHEN run_at > ? THEN 'delayed' ELSE 'pending' END,
               lease_expires_at = NULL, locked_by = NULL, updated_at = ?
         WHERE status = 'active' AND lease_expires_at < ?`,
      )
      .run([nowMs, nowMs, nowMs]);
    return Promise.resolve(changes);
  }

  recordAttemptStart(args: {
    jobId: string;
    attempt: number;
    startedAt: Date;
  }): Promise<string> {
    const id = newId();
    this.conn
      .prepare(
        `INSERT INTO job_attempts (id, job_id, attempt, status, started_at)
         VALUES (?, ?, ?, 'failed', ?)`,
      )
      .run([id, args.jobId, args.attempt, args.startedAt.getTime()]);
    return Promise.resolve(id);
  }

  recordAttemptEnd(args: {
    attemptId: string;
    status: "completed" | "failed";
    error: string | null;
    finishedAt: Date;
  }): Promise<void> {
    this.conn
      .prepare(
        `UPDATE job_attempts
           SET status = ?, error = ?, finished_at = ?,
               duration_ms = ? - started_at
         WHERE id = ?`,
      )
      .run([args.status, args.error, args.finishedAt.getTime(), args.finishedAt.getTime(), args.attemptId]);
    return Promise.resolve();
  }

  upsertSchedule(input: NewScheduleInput): Promise<ScheduleRecord> {
    const existing = this.conn
      .prepare(`SELECT * FROM schedules WHERE name = ?`)
      .get<ScheduleRow>([input.name]);

    if (existing) {
      const row = this.conn
        .prepare(
          `UPDATE schedules
             SET cron = ?, payload = ?, next_run_at = ?, enabled = 1
           WHERE id = ?
           RETURNING *`,
        )
        .get<ScheduleRow>([
          input.cron,
          JSON.stringify(input.payload ?? null),
          input.nextRunAt.getTime(),
          existing.id,
        ])!;
      return Promise.resolve(rowToSchedule(row));
    }

    const row = this.conn
      .prepare(
        `INSERT INTO schedules (id, name, cron, payload, next_run_at, last_run_at, locked_by, locked_until, enabled)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 1)
         RETURNING *`,
      )
      .get<ScheduleRow>([
        newId(),
        input.name,
        input.cron,
        JSON.stringify(input.payload ?? null),
        input.nextRunAt.getTime(),
      ])!;
    return Promise.resolve(rowToSchedule(row));
  }

  claimDueSchedule(opts: ClaimScheduleOptions): Promise<ScheduleRecord | null> {
    const nowMs = opts.now.getTime();
    const row = this.conn
      .prepare(
        `UPDATE schedules
           SET locked_by = ?, locked_until = ?
         WHERE id = (
           SELECT id FROM schedules
           WHERE enabled = 1
             AND next_run_at <= ?
             AND (locked_until IS NULL OR locked_until < ?)
           ORDER BY next_run_at ASC
           LIMIT 1
         )
         RETURNING *`,
      )
      .get<ScheduleRow>([opts.instanceId, opts.lockUntil.getTime(), nowMs, nowMs]);
    return Promise.resolve(row ? rowToSchedule(row) : null);
  }

  completeScheduleTick(args: {
    scheduleId: string;
    nextRunAt: Date;
    lastRunAt: Date;
  }): Promise<void> {
    this.conn
      .prepare(
        `UPDATE schedules
           SET next_run_at = ?, last_run_at = ?, locked_by = NULL, locked_until = NULL
         WHERE id = ?`,
      )
      .run([args.nextRunAt.getTime(), args.lastRunAt.getTime(), args.scheduleId]);
    return Promise.resolve();
  }

  listSchedules(): Promise<ScheduleRecord[]> {
    const rows = this.conn
      .prepare(`SELECT * FROM schedules ORDER BY name ASC`)
      .all<ScheduleRow>();
    return Promise.resolve(rows.map(rowToSchedule));
  }

  getJob(id: string): Promise<Job | null> {
    const row = this.conn.prepare(`SELECT * FROM jobs WHERE id = ?`).get<JobRow>([id]);
    return Promise.resolve(row ? rowToJob(row) : null);
  }

  getAttempts(jobId: string): Promise<JobAttempt[]> {
    const rows = this.conn
      .prepare(`SELECT * FROM job_attempts WHERE job_id = ? ORDER BY attempt ASC, started_at ASC`)
      .all<AttemptRow>([jobId]);
    return Promise.resolve(rows.map(rowToAttempt));
  }

  listJobs(filter: JobFilter): Promise<Job[]> {
    const where: string[] = [];
    const params: SqlParam[] = [];

    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
    if (filter.name) {
      where.push(`name = ?`);
      params.push(filter.name);
    }

    const orderColumn = { createdAt: "created_at", runAt: "run_at", priority: "priority" }[
      filter.orderBy ?? "createdAt"
    ];
    const dir = (filter.order ?? "desc").toUpperCase() === "ASC" ? "ASC" : "DESC";
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;

    const sql =
      `SELECT * FROM jobs` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY ${orderColumn} ${dir} LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = this.conn.prepare(sql).all<JobRow>(params);
    return Promise.resolve(rows.map(rowToJob));
  }

  countByStatus(): Promise<QueueStats> {
    const rows = this.conn
      .prepare(`SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`)
      .all<{ status: JobStatus; n: number }>();
    const stats = emptyStats();
    for (const { status, n } of rows) {
      stats[status] += n;
      stats.total += n;
    }
    return Promise.resolve(stats);
  }

  requeueJob(id: string, now: Date): Promise<boolean> {
    const { changes } = this.conn
      .prepare(
        `UPDATE jobs
           SET status = 'pending', run_at = ?, lease_expires_at = NULL,
               locked_by = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND status IN ('failed', 'cancelled')`,
      )
      .run([now.getTime(), now.getTime(), id]);
    return Promise.resolve(changes > 0);
  }

  cancelJob(id: string): Promise<boolean> {
    const { changes } = this.conn
      .prepare(
        `UPDATE jobs SET status = 'cancelled', updated_at = ?
         WHERE id = ? AND status IN ('pending', 'delayed')`,
      )
      .run([Date.now(), id]);
    return Promise.resolve(changes > 0);
  }
}