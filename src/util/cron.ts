/**
 * Thin wrapper over `cron-parser` for computing the next run time of a cron
 * expression and validating expressions at registration time.
 */
import parser from "cron-parser";
import { ConfigError } from "../core/errors.ts";

/**
 * Compute the next fire time strictly after `after`.
 *
 * @param cron - a standard 5/6-field cron expression.
 * @param after - the reference time; the result is the first occurrence > after.
 * @param timezone - optional IANA timezone (e.g. "America/New_York").
 */
export function nextCronRun(cron: string, after: Date, timezone?: string): Date {
  try {
    const interval = parser.parseExpression(cron, {
      currentDate: after,
      ...(timezone ? { tz: timezone } : {}),
    });
    return interval.next().toDate();
  } catch (err) {
    throw new ConfigError(`Invalid cron expression "${cron}": ${(err as Error).message}`);
  }
}

/** Validate a cron expression, throwing {@link ConfigError} if malformed. */
export function assertValidCron(cron: string, timezone?: string): void {
  nextCronRun(cron, new Date(), timezone);
}