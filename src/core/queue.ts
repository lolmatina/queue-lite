/**
 * `Queue` — the public entry point. Wires the storage adapter, worker, and
 * scheduler together and exposes a fully type-safe `enqueue`/`schedule` surface
 * derived from the registered job definitions.
 *
 * Create one with {@link createQueue}, which uses a `const` type parameter to
 * turn the array of definitions into a name-keyed registry, so `enqueue(name,
 * payload)` is checked against the matching job's Zod schema at compile time and
 * validated again at runtime.
 */
import { TypedEmitter } from "./events.ts";
import { Worker, type ResolvedJob } from "./worker.ts";
import { Scheduler } from "./scheduler.ts";
import { SystemClock, type Clock } from "./clock.ts";
import { ConfigError } from "./errors.ts";
import { resolveRetryPolicy } from "./retry.ts";
import { DEFAULT_RETRY, type QueueConfig } from "../types/config.ts";
import type { StorageAdapter, ScheduleRecord } from "../storage/adapter.ts";
import type { Job, JobOptions, Logger } from "../types/job.ts";
import type { JobFilter, QueueStats } from "../types/stats.ts";
import type {
  JobDefinitionArray,
  JobName,
  JobRegistry,
  PayloadOf,
  RegistryFromArray,
} from "../types/definition.ts";
import { newId } from "../util/id.ts";
import { serializePayload } from "../util/json.ts";
import { assertValidCron, nextCronRun } from "../util/cron.ts";

const consoleLogger: Logger = {
  debug: (...a) => console.debug(...a),
  info: (...a) => console.info(...a),
  warn: (...a) => console.warn(...a),
  error: (...a) => console.error(...a),
};

export class Queue<TJobs extends JobRegistry = JobRegistry> {
  /** Subscribe to lifecycle events (enqueued, started, completed, failed, ...). */
  readonly events = new TypedEmitter();

  private readonly adapter: StorageAdapter;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly instanceId: string;
  private readonly registry = new Map<string, ResolvedJob>();
  private readonly timezone: string | undefined;

  private readonly worker: Worker;
  private readonly scheduler: Scheduler;

  private initPromise: Promise<void> | null = null;
  private running = false;

  constructor(config: QueueConfig<JobDefinitionArray>) {
    this.adapter = config.storage;
    this.clock = config.clock ?? new SystemClock();
    this.logger = config.logger ?? consoleLogger;
    this.instanceId = config.instanceId ?? newId();
    this.timezone = config.scheduler?.timezone;

    const defaultRetry = config.defaultRetry ?? DEFAULT_RETRY;
    for (const definition of config.jobs) {
      if (this.registry.has(definition.name)) {
        throw new ConfigError(`Duplicate job definition for "${definition.name}".`);
      }
      this.registry.set(definition.name, {
        definition,
        retry: resolveRetryPolicy(defaultRetry, definition.retry),
      });
    }

    this.worker = new Worker({
      adapter: this.adapter,
      clock: this.clock,
      events: this.events,
      logger: this.logger,
      instanceId: this.instanceId,
      registry: this.registry,
      config: config.worker ?? {},
    });

    this.scheduler = new Scheduler({
      adapter: this.adapter,
      clock: this.clock,
      events: this.events,
      instanceId: this.instanceId,
      config: config.scheduler ?? {},
      enqueue: ({ name, payload, scheduleId, idempotencyKey }) =>
        this.enqueueInternal(name, payload, { idempotencyKey }, { scheduleId }).then(() => undefined),
    });
  }

  /** Ensure the storage backend is initialized exactly once. */
  private ensureInit(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.adapter.init();
    return this.initPromise;
  }

  /**
   * Initialize storage and start the worker + scheduler loops. Idempotent.
   * A process that only enqueues (e.g. a web server) can skip this entirely.
   */
  async start(opts: { worker?: boolean; scheduler?: boolean } = {}): Promise<void> {
    await this.ensureInit();
    if (this.running) return;
    this.running = true;
    if (opts.worker !== false) this.worker.start();
    if (opts.scheduler !== false) this.scheduler.start();
  }

  /** Stop the loops and close the storage backend. */
  async stop(opts: { drain?: boolean; timeoutMs?: number } = {}): Promise<void> {
    await this.scheduler.stop();
    await this.worker.stop(opts);
    this.running = false;
    await this.adapter.close();
    this.events.removeAll();
  }

  /**
   * Add a job to the queue. `payload` is type-checked against the registered
   * job's Zod schema and validated at runtime.
   */
  async enqueue<K extends JobName<TJobs>>(
    name: K,
    payload: PayloadOf<TJobs, K>,
    options?: JobOptions,
  ): Promise<Job<K, PayloadOf<TJobs, K>>> {
    const job = await this.enqueueInternal(name, payload, options);
    return job as Job<K, PayloadOf<TJobs, K>>;
  }

  /**
   * Register a recurring schedule for a job (one schedule per job name). The
   * scheduler enqueues the job each time the cron expression is due.
   */
  async schedule<K extends JobName<TJobs>>(
    name: K,
    cron: string,
    payload: PayloadOf<TJobs, K>,
  ): Promise<ScheduleRecord> {
    await this.ensureInit();
    const resolved = this.requireJob(name);
    const parsed = resolved.definition.schema.parse(payload);
    serializePayload(parsed); // reject non-serializable payloads early
    assertValidCron(cron, this.timezone);
    const nextRunAt = nextCronRun(cron, this.clock.now(), this.timezone);
    return this.adapter.upsertSchedule({ name, cron, payload: parsed, nextRunAt });
  }

  // ── inspection (delegates to the adapter) ───────────────────────────────────

  async stats(): Promise<QueueStats> {
    await this.ensureInit();
    return this.adapter.countByStatus();
  }

  async getJob(id: string): Promise<Job | null> {
    await this.ensureInit();
    return this.adapter.getJob(id);
  }

  /** Full attempt history for a job, oldest first. */
  async history(id: string) {
    await this.ensureInit();
    return this.adapter.getAttempts(id);
  }

  async list(filter: JobFilter = {}): Promise<Job[]> {
    await this.ensureInit();
    return this.adapter.listJobs(filter);
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    await this.ensureInit();
    return this.adapter.listSchedules();
  }

  /** Requeue a failed/cancelled job. Returns false if not applicable. */
  async retry(id: string): Promise<boolean> {
    await this.ensureInit();
    return this.adapter.requeueJob(id, this.clock.now());
  }

  /** Cancel a pending/delayed job. Returns false if not applicable. */
  async cancel(id: string): Promise<boolean> {
    await this.ensureInit();
    return this.adapter.cancelJob(id);
  }

  // ── test/advanced hooks ─────────────────────────────────────────────────────

  /** Run a single deterministic worker pass (process all ready jobs). */
  async runWorkerOnce(): Promise<void> {
    await this.ensureInit();
    await this.worker.tickOnce();
  }

  /** Run a single deterministic scheduler pass (fire all due schedules). */
  async runSchedulerOnce(): Promise<void> {
    await this.ensureInit();
    await this.scheduler.tickOnce();
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private requireJob(name: string): ResolvedJob {
    const resolved = this.registry.get(name);
    if (!resolved) {
      throw new ConfigError(
        `Unknown job "${name}". Define it with defineJob and pass it to createQueue.`,
      );
    }
    return resolved;
  }

  private async enqueueInternal(
    name: string,
    payload: unknown,
    options: JobOptions | undefined,
    internal: { scheduleId?: string } = {},
  ): Promise<Job> {
    await this.ensureInit();
    const resolved = this.requireJob(name);
    const parsed = resolved.definition.schema.parse(payload);
    serializePayload(parsed); // reject non-serializable payloads early

    if (options?.runAt && options.delayMs != null) {
      throw new ConfigError("Provide either `runAt` or `delayMs`, not both.");
    }

    const now = this.clock.now();
    const runAt = options?.runAt
      ? options.runAt
      : options?.delayMs != null
        ? new Date(now.getTime() + options.delayMs)
        : now;

    const job = await this.adapter.enqueue({
      name,
      payload: parsed,
      priority: options?.priority ?? resolved.definition.priority ?? 0,
      runAt,
      maxAttempts: options?.maxAttempts ?? resolved.retry.maxAttempts,
      scheduleId: internal.scheduleId ?? null,
      idempotencyKey: options?.idempotencyKey ?? null,
    });
    this.events.emit("enqueued", job);
    return job;
  }
}

/**
 * Create a type-safe queue from an array of job definitions.
 *
 * The `const` type parameter preserves each definition's literal `name` and Zod
 * schema, so the returned queue's `enqueue`/`schedule` are checked against them.
 */
export function createQueue<const TDefs extends JobDefinitionArray>(
  config: QueueConfig<TDefs>,
): Queue<RegistryFromArray<TDefs>> {
  return new Queue(config as QueueConfig<JobDefinitionArray>) as Queue<
    RegistryFromArray<TDefs>
  >;
}