import { defineConfig } from "tsdown";

/**
 * Library build. tsdown (Rolldown-based) bundles the JS, generates bundled
 * `.d.ts` declarations, and externalizes `dependencies` + `peerDependencies`
 * automatically, so zod / cron-parser / postgres are never inlined.
 *
 * One entry per public subpath in package.json `exports`. Bun consumers load the
 * `.ts` source directly via the `bun` export condition and never touch `dist`.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "cli/index": "src/cli/index.ts",
    "storage/memory": "src/storage/memory/memory-adapter.ts",
    "storage/sqlite": "src/storage/sqlite/sqlite-adapter.ts",
    "storage/postgres": "src/storage/postgres/postgres-adapter.ts",
  },
  format: "esm",
  platform: "node",
  dts: true,
  clean: true,
  // `bun:sqlite` is a Bun builtin resolved at runtime; never try to bundle it.
  deps: { neverBundle: [/^bun:/] },
});
