import type { StorageAdapter } from "../../storage/adapter.ts";
import { CliError } from "../errors.ts";
import type { CommandContext } from "../context.ts";

/** `queue-lite cancel <id>` — cancel a pending/delayed job. */
export async function cancelCommand(
  adapter: StorageAdapter,
  ctx: CommandContext,
): Promise<string> {
  const id = ctx.positionals[0];
  if (!id) throw new CliError("Usage: queue-lite cancel <job-id>");

  const ok = await adapter.cancelJob(id);
  if (!ok) {
    throw new CliError(
      `Could not cancel "${id}" — it must exist and be in 'pending' or 'delayed' state.`,
    );
  }
  return ctx.json ? JSON.stringify({ id, cancelled: true }) : `Cancelled job ${id}.`;
}