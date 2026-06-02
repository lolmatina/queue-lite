/**
 * Runtime-agnostic SQLite driver.
 *
 * The SQLite adapter talks to this small interface instead of a concrete driver,
 * so the same adapter runs on:
 *   - Bun           -> `bun:sqlite`        (built-in)
 *   - Node >= 22.5  -> `node:sqlite`       (built-in, may need --experimental-sqlite on older versions)
 *   - any Node      -> `better-sqlite3`    (optional fallback, if installed)
 *
 * All three expose a synchronous prepare/get/all/run surface; the only API
 * differences (statement accessor name, DDL exec) are smoothed over here.
 */
import { AdapterError } from "../../core/errors.ts";

/** A value bindable to a SQL `?` placeholder. */
export type SqlParam = string | number | bigint | boolean | null | Uint8Array;

/** A prepared statement with array-bound parameters. */
export interface SqliteStatement {
  /** Run and return the first row, or `undefined` if none. */
  get<R>(params?: SqlParam[]): R | undefined;
  /** Run and return all rows. */
  all<R>(params?: SqlParam[]): R[];
  /** Execute and return the number of changed rows. */
  run(params?: SqlParam[]): { changes: number };
}

/** A minimal SQLite connection. */
export interface SqliteDriver {
  /** Execute raw SQL (one or more statements); used for pragmas and schema DDL. */
  exec(sql: string): void;
  /** Prepare (and cache) a statement. */
  prepare(sql: string): SqliteStatement;
  close(): void;
}

// ── shared low-level shapes the underlying drivers structurally satisfy ───────

interface RawStatement {
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): unknown[];
  run(...params: SqlParam[]): { changes: number | bigint };
}

/** bun:sqlite uses `query(sql)`; node:sqlite / better-sqlite3 use `prepare(sql)`. */
interface RawConnection {
  prepareStatement(sql: string): RawStatement;
  execSql(sql: string): void;
  closeDb(): void;
}

function wrapStatement(raw: RawStatement): SqliteStatement {
  return {
    get<R>(params: SqlParam[] = []): R | undefined {
      const value = raw.get(...params);
      return value == null ? undefined : (value as R);
    },
    all<R>(params: SqlParam[] = []): R[] {
      return raw.all(...params) as R[];
    },
    run(params: SqlParam[] = []): { changes: number } {
      return { changes: Number(raw.run(...params).changes) };
    },
  };
}

/** Build a driver from a raw connection, caching prepared statements by SQL. */
function makeDriver(raw: RawConnection): SqliteDriver {
  const cache = new Map<string, SqliteStatement>();
  return {
    exec: (sql) => raw.execSql(sql),
    prepare: (sql) => {
      let stmt = cache.get(sql);
      if (!stmt) {
        stmt = wrapStatement(raw.prepareStatement(sql));
        cache.set(sql, stmt);
      }
      return stmt;
    },
    close: () => raw.closeDb(),
  };
}

/** True when running under the Bun runtime. */
function isBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

async function createBunDriver(path: string): Promise<SqliteDriver> {
  const { Database } = await import("bun:sqlite");
  // `query` returns a (cached) prepared statement; `run(sql)` execs raw SQL.
  const db = new Database(path, { create: true }) as unknown as {
    query(sql: string): RawStatement;
    run(sql: string): unknown;
    close(): void;
  };
  return makeDriver({
    prepareStatement: (sql) => db.query(sql),
    execSql: (sql) => {
      db.run(sql);
    },
    closeDb: () => db.close(),
  });
}

/** A `prepare`/`exec`/`close` connection — node:sqlite's DatabaseSync and better-sqlite3 both match. */
interface NodeLikeDb {
  prepare(sql: string): RawStatement;
  exec(sql: string): void;
  close(): void;
}
type NodeLikeCtor = new (path: string) => NodeLikeDb;

async function createNodeDriver(path: string): Promise<SqliteDriver> {
  // Prefer Node's built-in node:sqlite (zero deps). Non-literal specifiers keep
  // the type-checker from hard-requiring these modules at build time.
  const nodeSqlite = "node:sqlite";
  try {
    const mod: unknown = await import(nodeSqlite);
    const { DatabaseSync } = mod as { DatabaseSync: NodeLikeCtor };
    const db = new DatabaseSync(path);
    return makeDriver({
      prepareStatement: (sql) => db.prepare(sql),
      execSql: (sql) => db.exec(sql),
      closeDb: () => db.close(),
    });
  } catch (nodeErr) {
    // Fall back to better-sqlite3 if it's installed (works on any Node version).
    const betterSqlite = "better-sqlite3";
    try {
      const mod: unknown = await import(betterSqlite);
      const Database = (mod as { default: NodeLikeCtor }).default;
      const db = new Database(path);
      return makeDriver({
        prepareStatement: (sql) => db.prepare(sql),
        execSql: (sql) => db.exec(sql),
        closeDb: () => db.close(),
      });
    } catch {
      throw new AdapterError(
        "No SQLite driver available. On Node, use v22.5+ for the built-in " +
          "`node:sqlite` (older versions need the --experimental-sqlite flag), " +
          "or install `better-sqlite3`. On Bun the built-in `bun:sqlite` is used " +
          `automatically. Original error: ${(nodeErr as Error).message}`,
      );
    }
  }
}

/** Open a SQLite connection using the best driver for the current runtime. */
export function openSqliteDriver(path: string): Promise<SqliteDriver> {
  return isBun() ? createBunDriver(path) : createNodeDriver(path);
}
