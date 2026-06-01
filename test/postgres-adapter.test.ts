import { describe, test } from "bun:test";
import { PostgresAdapter } from "../src/storage/postgres/postgres-adapter.ts";
import { runAdapterConformance } from "./adapter-conformance.ts";

// Only runs when a Postgres connection string is provided, e.g.:
//   PG_URL=postgres://localhost/queue_lite_test bun test
const PG_URL = process.env.PG_URL;

if (PG_URL) {
  runAdapterConformance("postgres", () => new PostgresAdapter(PG_URL));
} else {
  describe("StorageAdapter conformance: postgres", () => {
    test.skip("set PG_URL to run the Postgres conformance suite", () => {});
  });
}