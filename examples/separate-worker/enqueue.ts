/**
 * Producer process. Enqueues jobs and exits immediately — it never calls
 * start(), so it does no processing. This is what your web app / API would do.
 *
 *   bun run examples/separate-worker/enqueue.ts
 */
import { makeQueue } from "./jobs.ts";

const queue = makeQueue();

await queue.enqueue("sendEmail", { to: "ada@example.com", subject: "Welcome" });
await queue.enqueue("sendEmail", { to: "alan@example.com", subject: "Receipt" });
await queue.enqueue("sendEmail", { to: "grace@example.com", subject: "Reminder" });

console.log("[producer] enqueued 3 jobs, exiting (no worker here)");
await queue.stop();
