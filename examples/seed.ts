/**
 * Seed a rich demo database for exercising the CLI.
 *
 *   bun run examples/seed.ts            # builds ./demo.db
 *   bun run examples/seed.ts other.db   # builds ./other.db
 *
 * Produces jobs in every status — completed, failed (with multi-attempt
 * history), pending, delayed, cancelled, and one in-flight `active` job — across
 * several job types with different priorities and retry policies, plus two cron
 * schedules. At the end it prints copy-paste CLI commands using the real ids it
 * created.
 */
import { z } from "zod";
import { createQueue, defineJob, SqliteAdapter } from "../src/index.ts";

const DB = process.argv[2] ?? "demo.db";

// Start from a clean slate so re-running is deterministic.
for (const ext of ["", "-shm", "-wal"]) {
  await Bun.file(DB + ext)
    .delete()
    .catch(() => {});
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── job definitions ──────────────────────────────────────────────────────────

const welcomeEmail = defineJob({
  name: "welcomeEmail",
  schema: z.object({ to: z.string().email(), name: z.string() }),
  handler: () => {
    /* always succeeds */
  },
});

const thumbnail = defineJob({
  name: "thumbnail",
  schema: z.object({ url: z.string(), width: z.number().int().positive() }),
  handler: () => {
    /* always succeeds */
  },
});

// Flaky: fails the first two attempts, then succeeds. Demonstrates retry history
// that ends in `completed`.
const chargePayment = defineJob({
  name: "chargePayment",
  schema: z.object({ invoiceId: z.string(), amountCents: z.number().int() }),
  retry: { maxAttempts: 5, backoff: { type: "fixed", delayMs: 40 }, jitter: false },
  priority: 10,
  handler: ({ attempt }) => {
    if (attempt < 3) throw new Error(`payment gateway 503 (attempt ${attempt})`);
  },
});

// Always fails: exhausts retries and ends `failed` with a full attempt history.
const syncSalesforce = defineJob({
  name: "syncSalesforce",
  schema: z.object({ accountId: z.string() }),
  retry: { maxAttempts: 3, backoff: { type: "exponential", baseMs: 30, factor: 2 }, jitter: false },
  handler: () => {
    throw new Error("Salesforce API: invalid OAuth token");
  },
});

const generateReport = defineJob({
  name: "generateReport",
  schema: z.object({ team: z.string(), month: z.string() }),
  handler: () => {
    /* used for delayed + scheduled jobs */
  },
});

const adapter = new SqliteAdapter(DB);
const queue = createQueue({
  storage: adapter,
  jobs: [welcomeEmail, thumbnail, chargePayment, syncSalesforce, generateReport],
  worker: { concurrency: 4 },
});

// ── enqueue work that WILL be processed by the drain loop below ──────────────

await queue.enqueue("welcomeEmail", { to: "ada@example.com", name: "Ada" });
await queue.enqueue("welcomeEmail", { to: "alan@example.com", name: "Alan" });
await queue.enqueue("thumbnail", { url: "/img/a.png", width: 200 }, { priority: 1 });
await queue.enqueue("thumbnail", { url: "/img/b.png", width: 800 }, { priority: 5 });

const flakyJob = await queue.enqueue("chargePayment", { invoiceId: "INV-1001", amountCents: 4999 });
const failingA = await queue.enqueue("syncSalesforce", { accountId: "ACC-1" });
const failingB = await queue.enqueue("syncSalesforce", { accountId: "ACC-2" });

// Jobs we cancel before any worker runs -> end up `cancelled`.
const toCancel1 = await queue.enqueue("welcomeEmail", { to: "spam@example.com", name: "Spam" });
const toCancel2 = await queue.enqueue("thumbnail", { url: "/img/junk.png", width: 64 });
await queue.cancel(toCancel1.id);
await queue.cancel(toCancel2.id);

// ── drain: process all ready jobs, letting retries/backoff play out ──────────
// runWorkerOnce processes everything currently due; sleeping lets delayed
// retries become due, so failures and flaky jobs run their full course.
for (let i = 0; i < 10; i++) {
  await queue.runWorkerOnce();
  await sleep(50);
}

// ── leave some work UNprocessed so the queue isn't empty ─────────────────────

// Stays `pending` (enqueued after the drain loop).
const pending1 = await queue.enqueue("welcomeEmail", { to: "grace@example.com", name: "Grace" });
await queue.enqueue("thumbnail", { url: "/img/c.png", width: 1200 }, { priority: 9 });

// Stays `delayed` (scheduled an hour out).
const delayed1 = await queue.enqueue(
  "generateReport",
  { team: "growth", month: "2026-06" },
  { delayMs: 60 * 60 * 1000 },
);

// One job left mid-flight as `active` (simulates a worker that claimed it and is
// still running / crashed). We claim it directly via the adapter and never
// complete it — this is exactly what stalled-job recovery later reclaims. Top
// priority guarantees this is the row `claimNext` selects, so the id we report
// below is the one actually left active.
const stuck = await queue.enqueue(
  "thumbnail",
  { url: "/img/huge.png", width: 4096 },
  { priority: 100 },
);
const now = new Date();
const claimed = await adapter.claimNext({
  now,
  leaseUntil: new Date(now.getTime() + 30_000),
  instanceId: "demo-worker-1",
});
if (claimed?.id !== stuck.id) {
  throw new Error("seed: expected to claim the stuck job — adjust priorities");
}

// ── recurring schedules ──────────────────────────────────────────────────────

await queue.schedule("generateReport", "0 9 * * 1-5", { team: "finance", month: "2026-06" });
await queue.schedule("syncSalesforce", "*/15 * * * *", { accountId: "ALL" });

await adapter.close();

// ── report ───────────────────────────────────────────────────────────────────

const cli = `bun src/cli/index.ts`;
console.log(`\nSeeded ${DB}\n`);
console.log("Sample job ids by scenario:");
console.log(`  completed (after retries): ${flakyJob.id}   chargePayment`);
console.log(`  failed (3 attempts):       ${failingA.id}   syncSalesforce`);
console.log(`  failed (3 attempts):       ${failingB.id}   syncSalesforce`);
console.log(`  pending:                   ${pending1.id}   welcomeEmail`);
console.log(`  delayed (1h):              ${delayed1.id}   generateReport`);
console.log(`  cancelled:                 ${toCancel1.id}   welcomeEmail`);
console.log(`  active (mid-flight):       ${stuck.id}   thumbnail`);

console.log(`\nTry these:\n`);
console.log(`  ${cli} stats --db ${DB}`);
console.log(`  ${cli} list --db ${DB}`);
console.log(`  ${cli} list --db ${DB} --status failed`);
console.log(`  ${cli} list --db ${DB} --name chargePayment`);
console.log(`  ${cli} show ${failingA.id} --db ${DB}`);
console.log(`  ${cli} show ${flakyJob.id} --db ${DB} --json`);
console.log(`  ${cli} retry ${failingA.id} --db ${DB}`);
console.log(`  ${cli} cancel ${pending1.id} --db ${DB}`);
console.log("");