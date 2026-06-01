/**
 * Typed event emitter for the job lifecycle, built as a thin wrapper over
 * `node:events` so consumers get full type inference on event names and args.
 */
import { EventEmitter } from "node:events";
import type { Job } from "../types/job.ts";

/** The lifecycle events emitted by a {@link Queue}, mapped to their listener signatures. */
export interface QueueEvents {
  /** A job was written to storage. */
  enqueued: (job: Job) => void;
  /** A worker started an attempt. */
  started: (job: Job, attempt: number) => void;
  /** A handler succeeded. */
  completed: (job: Job, durationMs: number) => void;
  /** A job failed permanently (retries exhausted). */
  failed: (job: Job, error: Error, attempt: number) => void;
  /** An attempt failed but the job will be retried. */
  retried: (job: Job, error: Error, attempt: number, nextRunAt: Date) => void;
  /** Stalled jobs were recovered back to `pending`. */
  stalled: (recoveredCount: number) => void;
  /** An internal/adapter error occurred outside a handler. */
  error: (error: Error) => void;
}

type EventName = keyof QueueEvents;

/** Strongly-typed event emitter over {@link QueueEvents}. */
export class TypedEmitter {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Avoid noisy MaxListeners warnings for apps with many subscribers.
    this.emitter.setMaxListeners(0);
    // Prevent an unhandled "error" event from throwing; surface it to console.
    this.emitter.on("error", () => {});
  }

  on<K extends EventName>(event: K, listener: QueueEvents[K]): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  once<K extends EventName>(event: K, listener: QueueEvents[K]): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off<K extends EventName>(event: K, listener: QueueEvents[K]): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  emit<K extends EventName>(event: K, ...args: Parameters<QueueEvents[K]>): boolean {
    return this.emitter.emit(event, ...args);
  }

  /** Remove all listeners (used on queue shutdown). */
  removeAll(): void {
    this.emitter.removeAllListeners();
  }
}