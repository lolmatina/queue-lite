import type { StorageAdapter } from "../../storage/adapter.ts";
import { renderJobDetail } from "../render.ts";
import { CliError } from "../errors.ts";
import type { CommandContext } from "../context.ts";

/** `queue-lite show <id>` — print a job and its full attempt history. */
export async function showCommand(
  adapter: StorageAdapter,
  ctx: CommandContext,
): Promise<string> {
  const id = ctx.positionals[0];
  if (!id) throw new CliError("Usage: queue-lite show <job-id>");

  const job = await adapter.getJob(id);
  if (!job) throw new CliError(`Job "${id}" not found.`);

  const attempts = await adapter.getAttempts(job.id);
  return renderJobDetail(job, attempts, ctx.json);
}