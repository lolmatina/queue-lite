/**
 * Type-level tests. This file is intentionally NOT matched by the runtime test
 * glob (`*.test.ts`) — it is verified by `tsc --noEmit`, which is run as part of
 * the project typecheck. The `@ts-expect-error` lines fail the build if the
 * expected compile error stops occurring.
 */
import { z } from "zod";
import { createQueue, defineJob, MemoryAdapter } from "../src/index.ts";

const sendEmail = defineJob({
  name: "sendEmail",
  schema: z.object({ to: z.string().email(), subject: z.string() }),
  handler: () => {},
});

const resize = defineJob({
  name: "resize",
  schema: z.object({ url: z.string(), width: z.number() }),
  handler: () => {},
});

const queue = createQueue({ storage: new MemoryAdapter(), jobs: [sendEmail, resize] });

// Inside a handler, the payload is the inferred Zod type:
defineJob({
  name: "typedHandler",
  schema: z.object({ count: z.number() }),
  handler: ({ payload }) => {
    const n: number = payload.count; // payload.count is `number`
    void n;
  },
});

async function ok() {
  // Correct name + payload.
  await queue.enqueue("sendEmail", { to: "a@b.com", subject: "hi" });
  await queue.enqueue("resize", { url: "/x.png", width: 100 });
  await queue.schedule("sendEmail", "0 9 * * *", { to: "a@b.com", subject: "daily" });
}

async function errors() {
  // @ts-expect-error - unknown job name
  await queue.enqueue("sendEmial", { to: "a@b.com", subject: "hi" });

  // @ts-expect-error - missing required field `subject`
  await queue.enqueue("sendEmail", { to: "a@b.com" });

  // @ts-expect-error - wrong field type (width should be number)
  await queue.enqueue("resize", { url: "/x.png", width: "big" });

  // @ts-expect-error - payload belongs to a different job
  await queue.enqueue("sendEmail", { url: "/x.png", width: 1 });
}

void ok;
void errors;