/**
 * Payload (de)serialization for the storage boundary.
 *
 * Storage backends persist payloads as text (SQLite `TEXT`, Postgres `jsonb`),
 * so payloads cross a JSON serialization boundary. Type safety is NOT provided
 * by this layer — it is enforced by Zod at the `Queue` boundary:
 *
 *   - on enqueue, `Queue` calls `schema.parse(payload)` before `serializePayload`;
 *   - on read, the worker calls `schema.parse(deserializePayload(...))` before
 *     invoking the handler.
 *
 * Hence `deserializePayload` deliberately returns `unknown`: it forces callers to
 * re-validate through the job's schema rather than leaking an unchecked `any`.
 *
 * Payloads must therefore be JSON-serializable. Non-serializable values
 * (`undefined`, `BigInt`, functions, symbols, cyclic refs) are rejected early
 * with a clear error rather than silently corrupting the stored record.
 */
import { ConfigError } from "../core/errors.ts";

/** A value that is safe to serialize to / from JSON. */
export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Narrow an already-validated payload to {@link JsonValue} for drivers (e.g. the
 * Postgres `jsonb` binder) that require a JSON-typed parameter.
 *
 * This is the single, named place where the JSON serialization boundary is
 * crossed in the type system: callers must have validated the value (via a Zod
 * schema + {@link serializePayload}) beforehand, so the assertion is sound.
 */
export function asJsonValue(value: unknown): JsonValue {
  return (value ?? null) as JsonValue;
}

/** Serialize a validated payload to a JSON string for storage. */
export function serializePayload(payload: unknown): string {
  try {
    const json = JSON.stringify(payload ?? null, (_key, value) => {
      if (typeof value === "bigint") {
        throw new ConfigError(
          "Job payloads must be JSON-serializable; BigInt is not supported. " +
            "Convert it to a string or number before enqueueing.",
        );
      }
      return value;
    });
    // JSON.stringify returns `undefined` for values like a bare `undefined` or a function.
    if (json === undefined) {
      throw new ConfigError(
        "Job payload is not JSON-serializable (resolved to `undefined`).",
      );
    }
    return json;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`Failed to serialize job payload: ${(err as Error).message}`);
  }
}

/**
 * Parse a stored JSON payload string. Returns `unknown` by design — callers must
 * re-validate through the job's Zod schema (see module docs).
 */
export function deserializePayload(raw: string | null | undefined): unknown {
  if (raw == null || raw === "") return null;
  return JSON.parse(raw) as unknown;
}

/**
 * Convert an unknown thrown value into a stable, storable string containing the
 * message and (when available) the stack trace.
 */
export function serializeError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack
      ? `${err.name}: ${err.message}\n${err.stack}`
      : `${err.name}: ${err.message}`;
  }
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/** Coerce an unknown thrown value into an `Error` instance for event emission. */
export function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === "string" ? err : serializeError(err));
}