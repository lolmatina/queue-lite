import type { StorageAdapter } from "../../storage/adapter.ts";
import { renderStats } from "../render.ts";
import type { CommandContext } from "../context.ts";

/** `queue-lite stats` — show job counts grouped by status. */
export async function statsCommand(
  adapter: StorageAdapter,
  ctx: CommandContext,
): Promise<string> {
  const stats = await adapter.countByStatus();
  return renderStats(stats, ctx.json);
}