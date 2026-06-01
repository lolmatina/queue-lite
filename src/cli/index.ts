#!/usr/bin/env bun
/**
 * queue-lite CLI — inspect and manage a queue's storage directly (no running
 * worker required).
 *
 *   queue-lite <command> [options]
 *
 * Commands are registered in a small dispatch table so new verbs (work, purge,
 * schedules, ...) are purely additive. Backend is chosen with --db / --pg.
 */
import { parseArgs } from "node:util";
import type { StorageAdapter } from "../storage/adapter.ts";
import type { JobStatus } from "../types/job.ts";
import { openAdapter } from "./open-adapter.ts";
import { CliError } from "./errors.ts";
import type { CommandContext } from "./context.ts";
import { statsCommand } from "./commands/stats.ts";
import { listCommand } from "./commands/list.ts";
import { showCommand } from "./commands/show.ts";
import { retryCommand } from "./commands/retry.ts";
import { cancelCommand } from "./commands/cancel.ts";

type Command = (adapter: StorageAdapter, ctx: CommandContext) => Promise<string>;

const COMMANDS: Record<string, { run: Command; usage: string }> = {
  stats: { run: statsCommand, usage: "stats — counts by status" },
  list: { run: listCommand, usage: "list [--status s] [--name n] [--limit N] — list jobs" },
  show: { run: showCommand, usage: "show <id> — job details + attempt history" },
  retry: { run: retryCommand, usage: "retry <id> — requeue a failed/cancelled job" },
  cancel: { run: cancelCommand, usage: "cancel <id> — cancel a pending/delayed job" },
};

const VALID_STATUSES: readonly JobStatus[] = [
  "pending",
  "delayed",
  "active",
  "completed",
  "failed",
  "cancelled",
];

function helpText(): string {
  const cmds = Object.values(COMMANDS)
    .map((c) => `  ${c.usage}`)
    .join("\n");
  return [
    "queue-lite — durable job queue CLI",
    "",
    "Usage: queue-lite <command> [options]",
    "",
    "Commands:",
    cmds,
    "",
    "Storage:",
    "  --db <path>   SQLite file (default ./queue.db, or env QUEUE_LITE_DB)",
    "  --pg <conn>   Postgres connection string (or env QUEUE_LITE_PG)",
    "",
    "Global:",
    "  --json        Machine-readable JSON output",
    "  -h, --help    Show this help",
  ].join("\n");
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      pg: { type: "string" },
      json: { type: "boolean", default: false },
      status: { type: "string" },
      name: { type: "string" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const command = positionals[0];
  if (!command || values.help) {
    console.log(helpText());
    return command ? 0 : values.help ? 0 : 1;
  }

  const entry = COMMANDS[command];
  if (!entry) {
    console.error(`Unknown command "${command}".\n`);
    console.error(helpText());
    return 1;
  }

  if (values.status && !VALID_STATUSES.includes(values.status as JobStatus)) {
    console.error(`Invalid --status "${values.status}". Valid: ${VALID_STATUSES.join(", ")}`);
    return 1;
  }

  const ctx: CommandContext = {
    positionals: positionals.slice(1),
    json: Boolean(values.json),
    status: values.status as JobStatus | undefined,
    name: values.name,
    limit: values.limit ? Number(values.limit) : undefined,
  };

  let adapter: StorageAdapter | null = null;
  try {
    adapter = await openAdapter({ db: values.db, pg: values.pg });
    const output = await entry.run(adapter, ctx);
    console.log(output);
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      console.error(err.message);
    } else {
      console.error(`Error: ${(err as Error).message}`);
    }
    return 1;
  } finally {
    await adapter?.close();
  }
}

// Run when invoked directly (not when imported by tests).
if (import.meta.main) {
  main(Bun.argv.slice(2)).then((code) => process.exit(code));
}