/**
 * The shared queue singleton — created ONCE for the process lifetime.
 *
 * Import `queue` anywhere you need to enqueue. Do not create a new Queue per job
 * and do not stop() after enqueueing; the instance is long-lived like a database
 * connection pool. Only the worker process calls start(); producers just import
 * this and call queue.enqueue(...).
 */
import { z } from "zod";
import { createQueue, defineJob, SqliteAdapter } from "../../src/index.ts";

export const sendEmail = defineJob({
  name: "sendEmail",
  schema: z.object({ to: z.string().email(), subject: z.string() }),
  handler: async ({ payload, logger }) => {
    await new Promise((r) => setTimeout(r, 30));
    logger.info(`[worker] sent "${payload.subject}" -> ${payload.to}`);
  },
});

// One instance, shared across the whole module graph.
export const queue = createQueue({
  storage: new SqliteAdapter("examples/app/app.db"),
  jobs: [sendEmail],
  worker: { concurrency: 4, pollIntervalMs: 200 },
});
