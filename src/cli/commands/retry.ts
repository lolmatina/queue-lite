import type { StorageAdapter } from "../../storage/adapter.ts";
import { CliError } from "../errors.ts";
import type { CommandContext } from "../context.ts";

/** `queue-lite retry <id>` — requeue a failed/cancelled job. */
export async function retryCommand(
  adapter: StorageAdapter,
  ctx: CommandContext,
): Promise<string> {
  const id = ctx.positionals[0];
  if (!id) throw new CliError("Usage: queue-lite retry <job-id>");

  const ok = await adapter.requeueJob(id, new Date());
  if (!ok) {
    throw new CliError(
      `Could not retry "${id}" — it must exist and be in 'failed' or 'cancelled' state.`,
    );
  }
  return ctx.json ? JSON.stringify({ id, requeued: true }) : `Requeued job ${id}.`;
}