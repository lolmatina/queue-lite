/**
 * Worker process. A standalone, long-running process that ONLY processes jobs —
 * it shares the same database as the producer but runs independently (separate
 * process, could be a separate machine entirely when using Postgres).
 *
 *   bun run examples/separate-worker/worker.ts
 *
 * Run as many of these as you want for horizontal scaling; the atomic claim
 * guarantees each job is processed once. Ctrl-C drains in-flight jobs and exits.
 */
import { makeQueue } from "./jobs.ts";

const queue = makeQueue();

queue.events
  .on("completed", (job, ms) => console.log(`[worker] completed ${job.name} (${job.id.slice(0, 8)}) in ${ms}ms`))
  .on("failed", (job, err) => console.log(`[worker] FAILED ${job.name}: ${err.message}`));

await queue.start();
console.log("[worker] started, polling for jobs... (Ctrl-C to stop)");

// Graceful shutdown: stop polling and let in-flight jobs finish.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    console.log(`\n[worker] ${sig} received, draining...`);
    await queue.stop({ drain: true, timeoutMs: 10_000 });
    process.exit(0);
  });
}
