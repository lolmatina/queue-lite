import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { z } from "zod";
import { createQueue, defineJob, SqliteAdapter } from "../src/index.ts";
import { main } from "../src/cli/index.ts";

const noop = defineJob({ name: "noop", schema: z.object({ v: z.number() }), handler: () => {} });

const DB = `cli-test-${crypto.randomUUID()}.db`;

/** Capture stdout produced by a CLI invocation. */
async function run(args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...a) => lines.push(a.join(" ")));
  const err = spyOn(console, "error").mockImplementation((...a) => lines.push(a.join(" ")));
  try {
    const code = await main(args);
    return { code, out: lines.join("\n") };
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
}

describe("CLI", () => {
  let jobId: string;

  beforeEach(async () => {
    // Seed the database via the library, then let the CLI inspect it.
    const queue = createQueue({ storage: new SqliteAdapter(DB), jobs: [noop] });
    const job = await queue.enqueue("noop", { v: 1 });
    jobId = job.id;
    await queue.stop();
  });

  afterEach(async () => {
    for (const ext of ["", "-shm", "-wal"]) {
      await Bun.file(DB + ext)
        .delete()
        .catch(() => {});
    }
  });

  test("stats --json reports the seeded job", async () => {
    const { code, out } = await run(["stats", "--db", DB, "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ pending: 1, total: 1 });
  });

  test("list shows the job", async () => {
    const { code, out } = await run(["list", "--db", DB]);
    expect(code).toBe(0);
    expect(out).toContain("noop");
  });

  test("show <id> prints job detail", async () => {
    const { code, out } = await run(["show", jobId, "--db", DB]);
    expect(code).toBe(0);
    expect(out).toContain(jobId);
  });

  test("cancel then retry transitions the job", async () => {
    expect((await run(["cancel", jobId, "--db", DB])).code).toBe(0);
    const afterCancel = await run(["stats", "--db", DB, "--json"]);
    expect(JSON.parse(afterCancel.out)).toMatchObject({ cancelled: 1 });

    expect((await run(["retry", jobId, "--db", DB])).code).toBe(0);
    const afterRetry = await run(["stats", "--db", DB, "--json"]);
    expect(JSON.parse(afterRetry.out)).toMatchObject({ pending: 1, cancelled: 0 });
  });

  test("unknown command exits non-zero", async () => {
    const { code } = await run(["frobnicate", "--db", DB]);
    expect(code).toBe(1);
  });
});