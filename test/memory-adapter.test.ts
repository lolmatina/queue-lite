import { MemoryAdapter } from "../src/storage/memory/memory-adapter.ts";
import { runAdapterConformance } from "./adapter-conformance.ts";

runAdapterConformance("memory", () => new MemoryAdapter());