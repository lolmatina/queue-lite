/**
 * Worker process — the ONLY process that calls start(). Shares the same queue
 * singleton/storage as the server but runs separately.
 *
 *   bun run examples/app/worker.ts
 */
import { queue } from "./queue.ts";

queue.events.on("completed", (job, ms) =>
  console.log(`[worker] completed ${job.name} (${job.id.slice(0, 8)}) in ${ms}ms`),
);

await queue.start();
console.log("[worker] processing jobs... (Ctrl-C to stop)");

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await queue.stop({ drain: true, timeoutMs: 10_000 });
    process.exit(0);
  });
}
