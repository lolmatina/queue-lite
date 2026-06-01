/** Parsed context passed to every CLI command. */
import type { JobStatus } from "../types/job.ts";

export interface CommandContext {
  /** Positional args after the command name (e.g. the job id for `show <id>`). */
  positionals: string[];
  /** `--json` flag: emit machine-readable JSON instead of tables. */
  json: boolean;
  /** `--status` filter for `list`. */
  status?: JobStatus;
  /** `--name` filter for `list`. */
  name?: string;
  /** `--limit` for `list`. */
  limit?: number;
}