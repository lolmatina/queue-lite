/**
 * Resolve CLI flags / environment into an initialized {@link StorageAdapter}.
 *
 * Backend selection:
 *   --pg <conn>  or  QUEUE_LITE_PG   → PostgresAdapter
 *   --db <path>  or  QUEUE_LITE_DB   → SqliteAdapter (default: ./queue.db)
 */
import type { StorageAdapter } from "../storage/adapter.ts";
import { SqliteAdapter } from "../storage/sqlite/sqlite-adapter.ts";
import { PostgresAdapter } from "../storage/postgres/postgres-adapter.ts";

export interface AdapterFlags {
  db?: string;
  pg?: string;
}

/** Build and initialize the adapter selected by flags/env. */
export async function openAdapter(flags: AdapterFlags): Promise<StorageAdapter> {
  const pg = flags.pg ?? process.env.QUEUE_LITE_PG;
  if (pg) {
    const adapter = new PostgresAdapter(pg);
    await adapter.init();
    return adapter;
  }

  const path = flags.db ?? process.env.QUEUE_LITE_DB ?? "queue.db";
  const adapter = new SqliteAdapter(path);
  await adapter.init();
  return adapter;
}