/**
 * Runnable example: `bun run examples/basic.ts`
 *
 * Defines two job types, enqueues work, starts the worker, and prints lifecycle
 * events. Uses an in-memory adapter so it needs no setup. Swap `MemoryAdapter`
 * for `new SqliteAdapter("queue.db")` to persist across runs.
 */
import { z } from "zod";
import { createQueue, defineJob, MemoryAdapter } from "../src/index.ts";

const sendEmail = defineJob({
  name: "sendEmail",
  schema: z.object({ to: z.string().email(), subject: z.string() }),
  handler: async ({ payload, logger }) => {
    logger.info(`sending "${payload.subject}" to ${payload.to}`);
  },
});

const flaky = defineJob({
  name: "flaky",
  schema: z.object({ failTimes: z.number() }),
  retry: { maxAttempts: 4, backoff: { type: "fixed", delayMs: 50 }, jitter: false },
  handler: ({ payload, attempt }) => {
    if (attempt <= payload.failTimes) throw new Error(`boom (attempt ${attempt})`);
  },
});

const queue = createQueue({
  storage: new MemoryAdapter(),
  jobs: [sendEmail, flaky],
  worker: { concurrency: 2, pollIntervalMs: 50 },
});

queue.events
  .on("completed", (job, ms) => console.log(`[completed] ${job.name} in ${ms}ms`))
  .on("retried", (job, err, attempt) =>
    console.log(`[retried] ${job.name} after attempt ${attempt}: ${err.message}`),
  )
  .on("failed", (job, err) => console.log(`[failed] ${job.name} permanently: ${err.message}`));

await queue.enqueue("sendEmail", { to: "alice@example.com", subject: "Welcome!" });
await queue.enqueue("flaky", { failTimes: 2 });
await queue.enqueue("flaky", { failTimes: 99 }); // will exhaust retries and fail

await queue.start();

// Let the worker churn for a moment, then report and shut down.
await new Promise((r) => setTimeout(r, 1000));
console.log("\nFinal stats:", await queue.stats());
await queue.stop();