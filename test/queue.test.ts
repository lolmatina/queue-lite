import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { createQueue, defineJob, MemoryAdapter, FakeClock, ConfigError } from "../src/index.ts";

function makeQueue(clock = new FakeClock(0)) {
  const processed: unknown[] = [];
  const echo = defineJob({
    name: "echo",
    schema: z.object({ msg: z.string() }),
    handler: ({ payload }) => {
      processed.push(payload.msg);
    },
  });
  const queue = createQueue({
    storage: new MemoryAdapter(),
    jobs: [echo],
    clock,
  });
  return { queue, processed, clock };
}

describe("Queue", () => {
  test("enqueue then process runs the handler and completes the job", async () => {
    const { queue, processed } = makeQueue();
    const job = await queue.enqueue("echo", { msg: "hi" });

    await queue.runWorkerOnce();

    expect(processed).toEqual(["hi"]);
    expect((await queue.getJob(job.id))!.status).toBe("completed");
    const stats = await queue.stats();
    expect(stats.completed).toBe(1);
  });

  test("emits lifecycle events", async () => {
    const { queue } = makeQueue();
    const events: string[] = [];
    queue.events
      .on("enqueued", () => events.push("enqueued"))
      .on("started", () => events.push("started"))
      .on("completed", () => events.push("completed"));

    await queue.enqueue("echo", { msg: "x" });
    await queue.runWorkerOnce();

    expect(events).toEqual(["enqueued", "started", "completed"]);
  });

  test("validates payload at runtime and rejects bad input", async () => {
    const { queue } = makeQueue();
    // @ts-expect-error - wrong payload shape is a compile error too
    await expect(queue.enqueue("echo", { msg: 123 })).rejects.toThrow();
  });

  test("rejects an unknown job name at runtime", async () => {
    const { queue } = makeQueue();
    // @ts-expect-error - unknown name is a compile error too
    await expect(queue.enqueue("nope", { msg: "x" })).rejects.toBeInstanceOf(ConfigError);
  });

  test("delayed jobs are not processed until their runAt", async () => {
    const { queue, processed, clock } = makeQueue();
    await queue.enqueue("echo", { msg: "later" }, { delayMs: 1000 });

    await queue.runWorkerOnce();
    expect(processed).toEqual([]); // not yet due

    clock.advance(1000);
    await queue.runWorkerOnce();
    expect(processed).toEqual(["later"]);
  });

  test("higher priority is processed first", async () => {
    const { queue, processed } = makeQueue();
    await queue.enqueue("echo", { msg: "low" }, { priority: 0 });
    await queue.enqueue("echo", { msg: "high" }, { priority: 10 });

    await queue.runWorkerOnce();
    expect(processed[0]).toBe("high");
  });

  test("rejects both runAt and delayMs together", async () => {
    const { queue } = makeQueue();
    await expect(
      queue.enqueue("echo", { msg: "x" }, { runAt: new Date(), delayMs: 5 }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  test("idempotencyKey prevents duplicate enqueues", async () => {
    const { queue } = makeQueue();
    await queue.enqueue("echo", { msg: "once" }, { idempotencyKey: "k" });
    await queue.enqueue("echo", { msg: "once" }, { idempotencyKey: "k" });
    expect((await queue.stats()).total).toBe(1);
  });

  test("cancel a pending job", async () => {
    const { queue, processed } = makeQueue();
    const job = await queue.enqueue("echo", { msg: "x" });
    expect(await queue.cancel(job.id)).toBe(true);

    await queue.runWorkerOnce();
    expect(processed).toEqual([]);
    expect((await queue.getJob(job.id))!.status).toBe("cancelled");
  });
});