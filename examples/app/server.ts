/**
 * Long-lived producer (an HTTP API). The queue is created once (in ./queue.ts)
 * and reused for every request. There is NO create/stop per job — each request
 * just calls queue.enqueue(). This process never calls start(), so it never
 * processes jobs itself; a separate worker does that.
 *
 *   bun run examples/app/server.ts
 *   curl -X POST localhost:3000/email -d '{"to":"a@b.com","subject":"Hi"}'
 */
import { queue, sendEmail } from "./queue.ts";

const server = Bun.serve({
  port: 3000,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/email") {
      const body = await req.json();
      // Validate at the edge with the same schema; enqueue and return fast.
      const payload = sendEmail.schema.parse(body);
      const job = await queue.enqueue("sendEmail", payload);
      return Response.json({ enqueued: job.id }, { status: 202 });
    }
    if (url.pathname === "/stats") {
      return Response.json(await queue.stats());
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`[server] listening on http://localhost:${server.port} (producer only)`);

// Stop the queue only on shutdown — never per request.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await server.stop();
    await queue.stop();
    process.exit(0);
  });
}
