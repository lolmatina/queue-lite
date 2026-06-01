import { SqliteAdapter } from "../src/storage/sqlite/sqlite-adapter.ts";
import { runAdapterConformance } from "./adapter-conformance.ts";

// Each test gets a fresh in-memory SQLite database.
runAdapterConformance("sqlite", () => new SqliteAdapter(":memory:"));