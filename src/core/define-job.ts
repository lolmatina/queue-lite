/**
 * `defineJob` — the typed constructor for a job definition.
 *
 * It is an identity function whose generic signature captures the literal `name`
 * and the exact Zod schema type. Those captured types are what later let
 * `createQueue([...])` build a name-keyed registry and type-check `enqueue`.
 */
import type { ZodType, infer as ZodInfer } from "zod";
import type { JobContext } from "../types/job.ts";
import type { RetryPolicy } from "../types/config.ts";
import type { JobDefinition } from "../types/definition.ts";

export function defineJob<TName extends string, TSchema extends ZodType>(def: {
  /** Unique job type name. */
  name: TName;
  /** Zod schema validating and typing the payload. */
  schema: TSchema;
  /** Handler invoked when a job is ready. Throwing schedules a retry. */
  handler: (ctx: JobContext<ZodInfer<TSchema>>) => Promise<void> | void;
  /** Per-type retry policy (merged over the queue default). */
  retry?: Partial<RetryPolicy>;
  /** Default priority for this job type. */
  priority?: number;
  /** Per-attempt handler timeout, in ms. */
  timeoutMs?: number;
}): JobDefinition<TName, TSchema> {
  return def;
}