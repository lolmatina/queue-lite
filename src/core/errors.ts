/**
 * Error hierarchy for queue-lite. All errors extend {@link QueueError} so callers
 * can `catch (e) { if (e instanceof QueueError) ... }`.
 */

/** Base class for all errors thrown by queue-lite. */
export class QueueError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Invalid configuration, registration, or enqueue input. */
export class ConfigError extends QueueError {}

/** A storage backend operation failed. */
export class AdapterError extends QueueError {}

/**
 * A job handler threw. The original error is preserved as {@link QueueError.cause}
 * / `handlerError.cause` and the job name/attempt are attached for context.
 */
export class HandlerError extends QueueError {
  constructor(
    readonly jobName: string,
    readonly attempt: number,
    cause: unknown,
  ) {
    super(`Handler for job "${jobName}" threw on attempt ${attempt}`, { cause });
  }
}