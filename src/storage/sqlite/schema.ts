/**
 * SQLite schema DDL and migration. Timestamps are stored as epoch-ms INTEGERs
 * (sortable, comparison-friendly, timezone-free). `PRAGMA user_version` tracks
 * the schema version for future migrations.
 */

/** Current schema version. Bump and add a migration step when the DDL changes. */
export const SCHEMA_VERSION = 1;

/** Connection-level pragmas applied on open. */
export const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
`;

/** Table + index DDL. All statements are idempotent (`IF NOT EXISTS`). */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  payload          TEXT NOT NULL,
  status           TEXT NOT NULL,
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  run_at           INTEGER NOT NULL,
  lease_expires_at INTEGER,
  locked_by        TEXT,
  last_error       TEXT,
  schedule_id      TEXT,
  idempotency_key  TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_attempts (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt     INTEGER NOT NULL,
  status      TEXT NOT NULL,
  error       TEXT,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER
);

CREATE TABLE IF NOT EXISTS schedules (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  cron         TEXT NOT NULL,
  payload      TEXT NOT NULL,
  next_run_at  INTEGER NOT NULL,
  last_run_at  INTEGER,
  locked_by    TEXT,
  locked_until INTEGER,
  enabled      INTEGER NOT NULL DEFAULT 1
);

-- Hot path for claimNext: only claimable rows, ordered exactly as the claim
-- query needs, so candidate selection is an index seek.
CREATE INDEX IF NOT EXISTS idx_jobs_claim
  ON jobs (priority DESC, run_at ASC, created_at ASC)
  WHERE status IN ('pending', 'delayed');

-- Stalled-job recovery scan.
CREATE INDEX IF NOT EXISTS idx_jobs_active_lease
  ON jobs (lease_expires_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_jobs_status      ON jobs (status);
CREATE INDEX IF NOT EXISTS idx_jobs_name_status ON jobs (name, status);
CREATE INDEX IF NOT EXISTS idx_attempts_job     ON job_attempts (job_id, attempt);

-- Idempotent enqueue (NULL keys are never deduped).
CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_idem
  ON jobs (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Schedule "due" lookup + one schedule per job name.
CREATE INDEX IF NOT EXISTS idx_sched_due ON schedules (next_run_at) WHERE enabled = 1;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sched_name ON schedules (name);
`;