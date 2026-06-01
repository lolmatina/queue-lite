import type { StorageAdapter } from "../../storage/adapter.ts";
import type { JobFilter } from "../../types/stats.ts";
import { renderJobList } from "../render.ts";
import type { CommandContext } from "../context.ts";

/** `queue-lite list [--status s] [--name n] [--limit N]` — list jobs. */
export async function listCommand(
  adapter: StorageAdapter,
  ctx: CommandContext,
): Promise<string> {
  const filter: JobFilter = {
    limit: ctx.limit ?? 50,
    orderBy: "createdAt",
    order: "desc",
  };
  if (ctx.status) filter.status = ctx.status;
  if (ctx.name) filter.name = ctx.name;

  const jobs = await adapter.listJobs(filter);
  return renderJobList(jobs, ctx.json);
}