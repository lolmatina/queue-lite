/**
 * Postgres schema DDL. Unlike SQLite, Postgres stores timestamps as `timestamptz`
 * and payloads as `jsonb` natively — the `postgres` driver maps these to/from JS
 * `Date` and objects, so no manual epoch-ms conversion is needed.
 */

export const SCHEMA_VERSION = 1;

/** Idempotent DDL run on init. */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  payload          JSONB NOT NULL,
  status           TEXT NOT NULL,
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  run_at           TIMESTAMPTZ NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  locked_by        TEXT,
  last_error       TEXT,
  schedule_id      TEXT,
  idempotency_key  TEXT,
  created_at       TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS job_attempts (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt     INTEGER NOT NULL,
  status      TEXT NOT NULL,
  error       TEXT,
  started_at  TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER
);

CREATE TABLE IF NOT EXISTS schedules (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  cron         TEXT NOT NULL,
  payload      JSONB NOT NULL,
  next_run_at  TIMESTAMPTZ NOT NULL,
  last_run_at  TIMESTAMPTZ,
  locked_by    TEXT,
  locked_until TIMESTAMPTZ,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_jobs_claim
  ON jobs (priority DESC, run_at ASC, created_at ASC)
  WHERE status IN ('pending', 'delayed');

CREATE INDEX IF NOT EXISTS idx_jobs_active_lease
  ON jobs (lease_expires_at) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_jobs_status      ON jobs (status);
CREATE INDEX IF NOT EXISTS idx_jobs_name_status ON jobs (name, status);
CREATE INDEX IF NOT EXISTS idx_attempts_job     ON job_attempts (job_id, attempt);

CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_idem
  ON jobs (idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sched_due ON schedules (next_run_at) WHERE enabled = TRUE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sched_name ON schedules (name);
`;