/**
 * Job definition types and the generic machinery that makes `enqueue` type-safe.
 *
 * A {@link JobDefinition} pairs a literal `name` with a Zod schema and a handler.
 * Because `defineJob` captures both the literal name and the schema in the type,
 * an array of definitions can be turned into a name-keyed registry, letting
 * `Queue.enqueue(name, payload)` constrain `payload` to the matching schema's type.
 */
import type { ZodType, infer as ZodInfer } from "zod";
import type { JobContext, Logger } from "./job.ts";
import type { RetryPolicy } from "./config.ts";

/**
 * A typed job: a name, the Zod schema for its payload, and the handler that
 * processes it. Create with {@link defineJob} so the literal `name` and schema
 * types are preserved.
 */
export interface JobDefinition<
  TName extends string = string,
  TSchema extends ZodType = ZodType,
> {
  /** Unique job type name. */
  name: TName;
  /** Zod schema validating (and typing) the payload. */
  schema: TSchema;
  /**
   * Called when a job of this type is ready. Throwing triggers a retry.
   *
   * Declared as a method (not an arrow property) on purpose: method parameters
   * are checked bivariantly, which keeps `JobDefinition<Name, ConcreteSchema>`
   * assignable to `JobDefinition<string, ZodType>`. With an arrow property the
   * `ZodInfer<TSchema>` reference would make the type invariant in `TSchema` and
   * break arrays of mixed job definitions.
   */
  handler(ctx: JobContext<ZodInfer<TSchema>>): Promise<void> | void;
  /** Per-type retry policy. Falls back to the queue's `defaultRetry`. */
  retry?: Partial<RetryPolicy>;
  /** Default priority for jobs of this type. Default `0`. */
  priority?: number;
  /** Per-attempt handler timeout, in ms. Overrides the worker default. */
  timeoutMs?: number;
}

/** A readonly tuple of job definitions, as passed to `createQueue`. */
export type JobDefinitionArray = readonly JobDefinition<string, ZodType>[];

/** A name-keyed registry of job definitions. */
export type JobRegistry = Record<string, JobDefinition<string, ZodType>>;

/**
 * Build a name-keyed registry type from a tuple of definitions, preserving the
 * literal names and exact schema types of each entry.
 */
export type RegistryFromArray<T extends JobDefinitionArray> = {
  [D in T[number] as D["name"]]: D;
};

/** The set of registered job names (string literal union). */
export type JobName<TJobs extends JobRegistry> = keyof TJobs & string;

/** The inferred payload type for a given registered job name. */
export type PayloadOf<
  TJobs extends JobRegistry,
  K extends keyof TJobs,
> = ZodInfer<TJobs[K]["schema"]>;

export type { JobContext, Logger };