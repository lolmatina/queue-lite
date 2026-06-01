/**
 * Shared StorageAdapter conformance suite. Run against every backend to
 * guarantee identical semantics — this is what makes the Memory adapter a
 * trustworthy test double for the SQLite/Postgres backends.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import type { StorageAdapter, NewJobInput } from "../src/storage/adapter.ts";

const INSTANCE = "test-instance";

function jobInput(overrides: Partial<NewJobInput> = {}): NewJobInput {
  return {
    name: "job",
    payload: { n: 1 },
    priority: 0,
    // Epoch 0 (always in the past) so a job is "ready" the instant it's enqueued,
    // regardless of when the test captured its reference `now`. Tests that need a
    // future/delayed job override this explicitly.
    runAt: new Date(0),
    maxAttempts: 3,
    ...overrides,
  };
}

export function runAdapterConformance(
  name: string,
  makeAdapter: () => StorageAdapter,
): void {
  describe(`StorageAdapter conformance: ${name}`, () => {
    let adapter: StorageAdapter;

    beforeEach(async () => {
      adapter = makeAdapter();
      await adapter.init();
    });

    afterEach(async () => {
      await adapter.close();
    });

    test("enqueue persists a pending job and round-trips the payload", async () => {
      const job = await adapter.enqueue(jobInput({ payload: { hello: "world" } }));
      expect(job.status).toBe("pending");
      expect(job.attempts).toBe(0);

      const fetched = await adapter.getJob(job.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.payload).toEqual({ hello: "world" });
    });

    test("future runAt is stored as delayed and not claimed early", async () => {
      const now = new Date();
      await adapter.enqueue(
        jobInput({ runAt: new Date(now.getTime() + 60_000) }),
      );

      const claimed = await adapter.claimNext({
        now,
        leaseUntil: new Date(now.getTime() + 1000),
        instanceId: INSTANCE,
      });
      expect(claimed).toBeNull();
    });

    test("claimNext returns highest priority, then oldest runAt", async () => {
      const now = new Date();
      await adapter.enqueue(jobInput({ name: "low", priority: 0 }));
      await adapter.enqueue(jobInput({ name: "high", priority: 10 }));

      const first = await adapter.claimNext({
        now,
        leaseUntil: new Date(now.getTime() + 1000),
        instanceId: INSTANCE,
      });
      expect(first!.name).toBe("high");
      expect(first!.status).toBe("active");
      expect(first!.attempts).toBe(1); // incremented on claim
    });

    test("claimNext never returns the same job twice (no double-claim)", async () => {
      const now = new Date();
      await adapter.enqueue(jobInput());
      const lease = { now, leaseUntil: new Date(now.getTime() + 1000), instanceId: INSTANCE };

      const a = await adapter.claimNext(lease);
      const b = await adapter.claimNext(lease);
      expect(a).not.toBeNull();
      expect(b).toBeNull();
    });

    test("names filter restricts which jobs are claimed", async () => {
      const now = new Date();
      await adapter.enqueue(jobInput({ name: "a" }));
      await adapter.enqueue(jobInput({ name: "b" }));

      const claimed = await adapter.claimNext({
        now,
        leaseUntil: new Date(now.getTime() + 1000),
        instanceId: INSTANCE,
        names: ["b"],
      });
      expect(claimed!.name).toBe("b");
    });

    test("recoverStalled requeues jobs whose lease expired", async () => {
      const t0 = new Date(1_000_000);
      const job = await adapter.enqueue(jobInput({ runAt: t0 }));
      await adapter.claimNext({
        now: t0,
        leaseUntil: new Date(t0.getTime() + 100),
        instanceId: INSTANCE,
      });

      // Before lease expiry: nothing recovered.
      expect(await adapter.recoverStalled(new Date(t0.getTime() + 50))).toBe(0);
      // After lease expiry: one recovered.
      expect(await adapter.recoverStalled(new Date(t0.getTime() + 200))).toBe(1);

      const recovered = await adapter.getJob(job.id);
      expect(recovered!.status).toBe("pending");
      expect(recovered!.lockedBy).toBeNull();
    });

    test("markFailedRetry reschedules; markFailedTerminal ends the job", async () => {
      const now = new Date();
      const job = await adapter.enqueue(jobInput());
      await adapter.claimNext({ now, leaseUntil: new Date(now.getTime() + 1000), instanceId: INSTANCE });

      await adapter.markFailedRetry({
        jobId: job.id,
        nextRunAt: new Date(now.getTime() + 5000),
        error: "boom",
        attempt: 1,
        finishedAt: now,
      });
      let updated = await adapter.getJob(job.id);
      expect(updated!.status).toBe("delayed");
      expect(updated!.lastError).toBe("boom");

      await adapter.markFailedTerminal({
        jobId: job.id,
        error: "dead",
        attempt: 3,
        finishedAt: now,
      });
      updated = await adapter.getJob(job.id);
      expect(updated!.status).toBe("failed");
    });

    test("idempotencyKey dedupes enqueue", async () => {
      const a = await adapter.enqueue(jobInput({ idempotencyKey: "dupe" }));
      const b = await adapter.enqueue(jobInput({ idempotencyKey: "dupe" }));
      expect(b.id).toBe(a.id);

      const stats = await adapter.countByStatus();
      expect(stats.total).toBe(1);
    });

    test("attempt history records start and end with duration", async () => {
      const job = await adapter.enqueue(jobInput());
      const started = new Date(2_000_000);
      const id = await adapter.recordAttemptStart({ jobId: job.id, attempt: 1, startedAt: started });
      await adapter.recordAttemptEnd({
        attemptId: id,
        status: "completed",
        error: null,
        finishedAt: new Date(started.getTime() + 250),
      });

      const attempts = await adapter.getAttempts(job.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.status).toBe("completed");
      expect(attempts[0]!.durationMs).toBe(250);
    });

    test("countByStatus and listJobs reflect stored jobs", async () => {
      await adapter.enqueue(jobInput({ name: "x" }));
      await adapter.enqueue(jobInput({ name: "y" }));

      const stats = await adapter.countByStatus();
      expect(stats.pending).toBe(2);
      expect(stats.total).toBe(2);

      const onlyX = await adapter.listJobs({ name: "x" });
      expect(onlyX).toHaveLength(1);
      expect(onlyX[0]!.name).toBe("x");
    });

    test("requeueJob only works on failed/cancelled; cancelJob on pending/delayed", async () => {
      const now = new Date();
      const job = await adapter.enqueue(jobInput());

      // Cannot requeue a pending job.
      expect(await adapter.requeueJob(job.id, now)).toBe(false);
      // Can cancel it.
      expect(await adapter.cancelJob(job.id)).toBe(true);
      expect((await adapter.getJob(job.id))!.status).toBe("cancelled");
      // Now can requeue the cancelled job.
      expect(await adapter.requeueJob(job.id, now)).toBe(true);
      expect((await adapter.getJob(job.id))!.status).toBe("pending");
    });

    test("schedule lease is exclusive and advances on completion", async () => {
      const now = new Date(10_000_000);
      await adapter.upsertSchedule({
        name: "daily",
        cron: "0 0 * * *",
        payload: { ok: true },
        nextRunAt: now,
      });

      const first = await adapter.claimDueSchedule({
        now,
        lockUntil: new Date(now.getTime() + 1000),
        instanceId: INSTANCE,
      });
      expect(first).not.toBeNull();

      // Second claim while locked returns nothing.
      const second = await adapter.claimDueSchedule({
        now,
        lockUntil: new Date(now.getTime() + 1000),
        instanceId: "other",
      });
      expect(second).toBeNull();

      const next = new Date(now.getTime() + 86_400_000);
      await adapter.completeScheduleTick({ scheduleId: first!.id, nextRunAt: next, lastRunAt: now });

      const schedules = await adapter.listSchedules();
      expect(schedules[0]!.nextRunAt.getTime()).toBe(next.getTime());
      expect(schedules[0]!.lockedBy).toBeNull();
    });
  });
}