/**
 * Scheduler: fires cron schedules exactly once across all instances.
 *
 * Each tick atomically leases one due schedule (`claimDueSchedule`), enqueues the
 * corresponding job with an idempotency key derived from the fired slot, then
 * advances `nextRunAt`. Two layers guarantee exactly-once delivery:
 *   1. only one instance can lease a given due schedule at a time;
 *   2. the idempotency key makes a crash-retried enqueue a no-op.
 */
import type { Clock } from "./clock.ts";
import type { TypedEmitter } from "./events.ts";
import type { StorageAdapter, ScheduleRecord } from "../storage/adapter.ts";
import type { SchedulerConfig } from "../types/config.ts";
import { nextCronRun } from "../util/cron.ts";
import { toError } from "../util/json.ts";

/** Enqueue a job produced by a fired schedule. Provided by the Queue. */
export type ScheduleEnqueue = (input: {
  name: string;
  payload: unknown;
  scheduleId: string;
  idempotencyKey: string;
}) => Promise<void>;

export interface SchedulerDeps {
  adapter: StorageAdapter;
  clock: Clock;
  events: TypedEmitter;
  instanceId: string;
  config: SchedulerConfig;
  enqueue: ScheduleEnqueue;
}

export class Scheduler {
  private readonly tickIntervalMs: number;
  private readonly lockDurationMs: number;
  private readonly timezone: string | undefined;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private shutdown = new AbortController();

  constructor(private readonly deps: SchedulerDeps) {
    this.tickIntervalMs = deps.config.tickIntervalMs ?? 5000;
    this.lockDurationMs = deps.config.lockDurationMs ?? 30_000;
    this.timezone = deps.config.timezone;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.shutdown = new AbortController();
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.shutdown.abort();
    await this.loopPromise?.catch(() => {});
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.tickOnce();
      } catch (err) {
        this.deps.events.emit("error", toError(err));
      }
      await this.deps.clock.sleep(this.tickIntervalMs, this.shutdown.signal);
    }
  }

  /** Fire all currently-due schedules. Deterministic for tests. */
  async tickOnce(): Promise<void> {
    for (;;) {
      const now = this.deps.clock.now();
      const schedule = await this.deps.adapter.claimDueSchedule({
        now,
        lockUntil: new Date(now.getTime() + this.lockDurationMs),
        instanceId: this.deps.instanceId,
      });
      if (!schedule) break;
      await this.fire(schedule, now);
    }
  }

  private async fire(schedule: ScheduleRecord, now: Date): Promise<void> {
    // Slot identity: the run that was due. Makes a retried enqueue idempotent.
    const firedSlot = schedule.nextRunAt.toISOString();
    await this.deps.enqueue({
      name: schedule.name,
      payload: schedule.payload,
      scheduleId: schedule.id,
      idempotencyKey: `${schedule.id}:${firedSlot}`,
    });

    // Advance from `now` so a backlog never triggers a catch-up storm — a missed
    // window fires once, then resumes its normal cadence.
    const nextRunAt = nextCronRun(schedule.cron, now, this.timezone);
    await this.deps.adapter.completeScheduleTick({
      scheduleId: schedule.id,
      nextRunAt,
      lastRunAt: now,
    });
  }
}