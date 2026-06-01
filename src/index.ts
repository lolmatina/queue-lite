/**
 * queue-lite — a TypeScript-first, durable job queue for Node/Bun.
 *
 * Public API barrel. Storage adapters are also exposed via their own subpaths
 * (`queue-lite/storage/sqlite`, `.../memory`, `.../postgres`) so importing one
 * never forces the others (or their optional deps) to load.
 */

// Core
export { createQueue, Queue } from "./core/queue.ts";
export { defineJob } from "./core/define-job.ts";
export { backoffDelay } from "./core/retry.ts";
export { SystemClock, FakeClock, type Clock } from "./core/clock.ts";
export {
  QueueError,
  ConfigError,
  AdapterError,
  HandlerError,
} from "./core/errors.ts";
export type { QueueEvents } from "./core/events.ts";

// Types
export type {
  Job,
  JobAttempt,
  JobContext,
  JobOptions,
  JobStatus,
  Logger,
} from "./types/job.ts";
export type {
  JobDefinition,
  JobRegistry,
  JobName,
  PayloadOf,
} from "./types/definition.ts";
export type {
  QueueConfig,
  WorkerConfig,
  SchedulerConfig,
  RetryPolicy,
  BackoffStrategy,
} from "./types/config.ts";
export { DEFAULT_RETRY } from "./types/config.ts";
export type { QueueStats, JobFilter, JobOrderBy } from "./types/stats.ts";

// Storage contract + adapters
export type {
  StorageAdapter,
  AdapterCapabilities,
  NewJobInput,
  ScheduleRecord,
} from "./storage/adapter.ts";
export { MemoryAdapter } from "./storage/memory/memory-adapter.ts";
export { SqliteAdapter, type SqliteAdapterOptions } from "./storage/sqlite/sqlite-adapter.ts";
export {
  PostgresAdapter,
  type PostgresAdapterOptions,
} from "./storage/postgres/postgres-adapter.ts";