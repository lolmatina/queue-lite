/**
 * Shared job definitions + queue factory.
 *
 * Both the enqueuing process and the worker process import this module so they
 * agree on job names, payload schemas, and (for the worker) handlers. Point them
 * at the same storage and they coordinate through the database.
 */
import { z } from "zod";
import { createQueue, defineJob, SqliteAdapter } from "../../src/index.ts";

export const sendEmail = defineJob({
  name: "sendEmail",
  schema: z.object({ to: z.string().email(), subject: z.string() }),
  handler: async ({ payload, logger }) => {
    // Pretend to do real work.
    await new Promise((r) => setTimeout(r, 50));
    logger.info(`[worker] sent "${payload.subject}" -> ${payload.to}`);
  },
});

export const DB_PATH = "examples/separate-worker/shared.db";

export function makeQueue() {
  return createQueue({
    storage: new SqliteAdapter(DB_PATH),
    jobs: [sendEmail],
    worker: { concurrency: 2, pollIntervalMs: 200 },
  });
}
