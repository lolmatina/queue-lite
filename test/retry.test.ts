import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { createQueue, defineJob, MemoryAdapter, FakeClock, backoffDelay } from "../src/index.ts";

describe("retries", () => {
  test("retries with fixed backoff until success, then completes", async () => {
    const clock = new FakeClock(0);
    const attempts: number[] = [];
    const job = defineJob({
      name: "flaky",
      schema: z.object({ failUntil: z.number() }),
      retry: { maxAttempts: 5, backoff: { type: "fixed", delayMs: 100 }, jitter: false },
      handler: ({ payload, attempt }) => {
        attempts.push(attempt);
        if (attempt < payload.failUntil) throw new Error(`fail ${attempt}`);
      },
    });
    const queue = createQueue({ storage: new MemoryAdapter(), jobs: [job], clock });

    const enq = await queue.enqueue("flaky", { failUntil: 3 });

    // Attempt 1 (fails) -> delayed 100ms
    await queue.runWorkerOnce();
    expect((await queue.getJob(enq.id))!.status).toBe("delayed");

    clock.advance(100);
    await queue.runWorkerOnce(); // attempt 2 (fails)
    clock.advance(100);
    await queue.runWorkerOnce(); // attempt 3 (succeeds)

    expect(attempts).toEqual([1, 2, 3]);
    expect((await queue.getJob(enq.id))!.status).toBe("completed");

    const history = await queue.history(enq.id);
    expect(history).toHaveLength(3);
    expect(history.map((h) => h.status)).toEqual(["failed", "failed", "completed"]);
  });

  test("marks job failed permanently after exhausting attempts", async () => {
    const clock = new FakeClock(0);
    const job = defineJob({
      name: "doomed",
      schema: z.object({}),
      retry: { maxAttempts: 2, backoff: { type: "fixed", delayMs: 10 }, jitter: false },
      handler: () => {
        throw new Error("always fails");
      },
    });
    const queue = createQueue({ storage: new MemoryAdapter(), jobs: [job], clock });

    let failedEvent: { name: string; message: string } | null = null;
    queue.events.on("failed", (j, err) => {
      failedEvent = { name: j.name, message: err.message };
    });

    const enq = await queue.enqueue("doomed", {});
    await queue.runWorkerOnce(); // attempt 1 -> retry
    clock.advance(10);
    await queue.runWorkerOnce(); // attempt 2 -> terminal

    expect((await queue.getJob(enq.id))!.status).toBe("failed");
    expect(failedEvent).not.toBeNull();
    expect(failedEvent!.name).toBe("doomed");
  });

  test("exponential backoff grows per attempt and respects the cap", () => {
    const strat = { type: "exponential", baseMs: 100, factor: 2, maxMs: 500 } as const;
    expect(backoffDelay(strat, 1, false)).toBe(100);
    expect(backoffDelay(strat, 2, false)).toBe(200);
    expect(backoffDelay(strat, 3, false)).toBe(400);
    expect(backoffDelay(strat, 4, false)).toBe(500); // capped
  });
});