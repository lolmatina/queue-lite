import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { createQueue, defineJob, MemoryAdapter, FakeClock } from "../src/index.ts";

const tick = defineJob({
  name: "tick",
  schema: z.object({ label: z.string() }),
  handler: () => {},
});

describe("scheduler", () => {
  test("fires a due schedule exactly once and advances next run", async () => {
    const clock = new FakeClock(0);
    const adapter = new MemoryAdapter();
    const queue = createQueue({ storage: adapter, jobs: [tick], clock });

    // Every minute. At t=0 the next run is t=60_000.
    await queue.schedule("tick", "* * * * *", { label: "hello" });

    // Not due yet.
    await queue.runSchedulerOnce();
    expect((await queue.list({ name: "tick" })).length).toBe(0);

    // Advance past the first slot.
    clock.advance(60_000);
    await queue.runSchedulerOnce();

    const jobs = await queue.list({ name: "tick" });
    expect(jobs.length).toBe(1);
    expect(jobs[0]!.scheduleId).not.toBeNull();

    // Running again at the same time does not double-fire (next run advanced).
    await queue.runSchedulerOnce();
    expect((await queue.list({ name: "tick" })).length).toBe(1);
  });

  test("two instances sharing storage fire a slot exactly once", async () => {
    const clock = new FakeClock(0);
    const adapter = new MemoryAdapter(); // shared backend = two app servers

    const a = createQueue({ storage: adapter, jobs: [tick], clock, instanceId: "a" });
    const b = createQueue({ storage: adapter, jobs: [tick], clock, instanceId: "b" });

    await a.schedule("tick", "* * * * *", { label: "x" });

    clock.advance(60_000);
    // Both instances tick "simultaneously".
    await Promise.all([a.runSchedulerOnce(), b.runSchedulerOnce()]);

    const jobs = await a.list({ name: "tick" });
    expect(jobs.length).toBe(1);
  });
});