/**
 * Worker: the polling loop that claims ready jobs, runs their handlers with
 * bounded concurrency, and orchestrates retries, timeouts, and stalled recovery.
 *
 * The loop is deterministic-testable: {@link Worker.tickOnce} performs a single
 * synchronous-ish pass (recover + drain all currently-ready jobs) so tests can
 * drive it with a `FakeClock` instead of real timers.
 */
import type { Clock } from "./clock.ts";
import type { TypedEmitter } from "./events.ts";
import type { StorageAdapter } from "../storage/adapter.ts";
import type { Job, JobContext, Logger } from "../types/job.ts";
import type { RetryPolicy, WorkerConfig } from "../types/config.ts";
import type { JobDefinition } from "../types/definition.ts";
import { backoffDelay } from "./retry.ts";
import { ConfigError, HandlerError } from "./errors.ts";
import { serializeError, toError } from "../util/json.ts";

/** A job definition paired with its fully-resolved retry policy. */
export interface ResolvedJob {
  definition: JobDefinition;
  retry: RetryPolicy;
}

export interface WorkerDeps {
  adapter: StorageAdapter;
  clock: Clock;
  events: TypedEmitter;
  logger: Logger;
  instanceId: string;
  registry: Map<string, ResolvedJob>;
  config: WorkerConfig;
}

interface ResolvedWorkerConfig {
  concurrency: number;
  pollIntervalMs: number;
  leaseDurationMs: number;
  recoverIntervalMs: number;
  timeoutMs: number;
  names: string[] | undefined;
}

export class Worker {
  private readonly cfg: ResolvedWorkerConfig;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private shutdown = new AbortController();
  private lastRecoverAt = 0;

  constructor(private readonly deps: WorkerDeps) {
    const c = deps.config;
    const leaseDurationMs = c.leaseDurationMs ?? 30_000;
    this.cfg = {
      concurrency: Math.max(1, c.concurrency ?? 1),
      pollIntervalMs: c.pollIntervalMs ?? 1000,
      leaseDurationMs,
      recoverIntervalMs: c.recoverIntervalMs ?? Math.floor(leaseDurationMs / 2),
      timeoutMs: c.timeoutMs ?? 0,
      names: c.names && c.names.length > 0 ? c.names : undefined,
    };
  }

  /** Begin the polling loop in the background. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.shutdown = new AbortController();
    this.loopPromise = this.loop();
  }

  /**
   * Stop the loop. By default waits for in-flight jobs to finish (`drain`).
   * The shutdown signal is aborted so handlers observing `ctx.signal` can bail.
   */
  async stop(opts: { drain?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.shutdown.abort();
    await this.loopPromise?.catch(() => {});
    if (opts.drain !== false) {
      const drain = Promise.allSettled([...this.inFlight]);
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        await Promise.race([drain, this.deps.clock.sleep(opts.timeoutMs)]);
      } else {
        await drain;
      }
    }
  }

  /**
   * Run a single deterministic pass: recover stalled jobs, then claim and fully
   * process every currently-ready job (up to nothing-left). For tests.
   */
  async tickOnce(): Promise<void> {
    await this.maybeRecover(true);
    for (;;) {
      const job = await this.claim();
      if (!job) break;
      await this.runJob(job);
    }
  }

  // ── internal loop ──────────────────────────────────────────────────────────

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.maybeRecover(false);
        let claimedAny = false;
        while (this.running && this.inFlight.size < this.cfg.concurrency) {
          const job = await this.claim();
          if (!job) break;
          claimedAny = true;
          this.track(this.runJob(job));
        }
        if (!claimedAny) {
          await this.deps.clock.sleep(this.cfg.pollIntervalMs, this.shutdown.signal);
        }
      } catch (err) {
        // Adapter/loop-level failure: surface and back off briefly.
        this.deps.events.emit("error", toError(err));
        await this.deps.clock.sleep(this.cfg.pollIntervalMs, this.shutdown.signal);
      }
    }
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  private claim(): Promise<Job | null> {
    const now = this.deps.clock.now();
    return this.deps.adapter.claimNext({
      now,
      leaseUntil: new Date(now.getTime() + this.cfg.leaseDurationMs),
      instanceId: this.deps.instanceId,
      names: this.cfg.names,
    });
  }

  private async maybeRecover(force: boolean): Promise<void> {
    const nowMs = this.deps.clock.now().getTime();
    if (!force && nowMs - this.lastRecoverAt < this.cfg.recoverIntervalMs) return;
    this.lastRecoverAt = nowMs;
    const recovered = await this.deps.adapter.recoverStalled(this.deps.clock.now());
    if (recovered > 0) this.deps.events.emit("stalled", recovered);
  }

  // ── job execution ───────────────────────────────────────────────────────────

  private async runJob(job: Job): Promise<void> {
    const { adapter, clock, events } = this.deps;
    const attempt = job.attempts; // claimNext already incremented this
    const resolved = this.deps.registry.get(job.name);

    if (!resolved) {
      // Claimed a job with no registered handler — fail terminally rather than
      // reclaim forever. (Normally prevented by the worker `names` filter.)
      const now = clock.now();
      const error = serializeError(
        new ConfigError(`No handler registered for job "${job.name}"`),
      );
      const attemptId = await adapter.recordAttemptStart({ jobId: job.id, attempt, startedAt: now });
      await adapter.recordAttemptEnd({ attemptId, status: "failed", error, finishedAt: now });
      await adapter.markFailedTerminal({ jobId: job.id, error, attempt, finishedAt: now });
      events.emit("failed", job, new ConfigError(error), attempt);
      return;
    }

    // Re-validate the payload through the job's schema before handing it to the
    // handler. A schema failure is a poison payload: fail terminally (retrying
    // can't fix malformed data).
    let payload: unknown;
    try {
      payload = resolved.definition.schema.parse(job.payload);
    } catch (err) {
      const now = clock.now();
      const error = serializeError(err);
      const attemptId = await adapter.recordAttemptStart({ jobId: job.id, attempt, startedAt: now });
      await adapter.recordAttemptEnd({ attemptId, status: "failed", error, finishedAt: now });
      await adapter.markFailedTerminal({ jobId: job.id, error, attempt, finishedAt: now });
      events.emit("failed", job, toError(err), attempt);
      return;
    }

    const startedAt = clock.now();
    const attemptId = await adapter.recordAttemptStart({ jobId: job.id, attempt, startedAt });
    events.emit("started", job, attempt);

    const controller = new AbortController();
    const onShutdown = () => controller.abort();
    this.shutdown.signal.addEventListener("abort", onShutdown, { once: true });

    const ctx: JobContext = {
      job: { ...job, payload },
      payload,
      attempt,
      signal: controller.signal,
      logger: this.deps.logger,
    };

    try {
      await this.invokeHandler(resolved.definition, ctx, controller);
      const finishedAt = clock.now();
      await adapter.recordAttemptEnd({ attemptId, status: "completed", error: null, finishedAt });
      await adapter.markCompleted(job.id, finishedAt);
      events.emit("completed", job, finishedAt.getTime() - startedAt.getTime());
    } catch (err) {
      const finishedAt = clock.now();
      const error = serializeError(err);
      await adapter.recordAttemptEnd({ attemptId, status: "failed", error, finishedAt });

      if (attempt >= job.maxAttempts) {
        await adapter.markFailedTerminal({ jobId: job.id, error, attempt, finishedAt });
        events.emit("failed", job, toError(err), attempt);
      } else {
        const delay = backoffDelay(resolved.retry.backoff, attempt, resolved.retry.jitter ?? true);
        const nextRunAt = new Date(finishedAt.getTime() + delay);
        await adapter.markFailedRetry({ jobId: job.id, nextRunAt, error, attempt, finishedAt });
        events.emit("retried", job, toError(err), attempt, nextRunAt);
      }
    } finally {
      this.shutdown.signal.removeEventListener("abort", onShutdown);
    }
  }

  /** Invoke the handler, enforcing a per-attempt timeout if configured. */
  private async invokeHandler(
    definition: JobDefinition,
    ctx: JobContext,
    controller: AbortController,
  ): Promise<void> {
    const timeoutMs = definition.timeoutMs ?? this.cfg.timeoutMs;
    const run = Promise.resolve().then(() => definition.handler(ctx));

    if (timeoutMs <= 0) {
      await run;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new HandlerError(definition.name, ctx.attempt, new Error(`timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
    });

    try {
      await Promise.race([run, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}