/**
 * Inspection types: aggregate counts and list filters used by the queue and CLI.
 */
import type { JobStatus } from "./job.ts";

/** Count of jobs in each status, plus the total. */
export interface QueueStats {
  pending: number;
  delayed: number;
  active: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
}

/** Field a job listing can be ordered by. */
export type JobOrderBy = "createdAt" | "runAt" | "priority";

/** Filter and pagination options for listing jobs. */
export interface JobFilter {
  /** Restrict to one or more statuses. */
  status?: JobStatus | JobStatus[];
  /** Restrict to a single job name. */
  name?: string;
  /** Max rows to return. Default `50`. */
  limit?: number;
  /** Rows to skip. Default `0`. */
  offset?: number;
  /** Sort field. Default `createdAt`. */
  orderBy?: JobOrderBy;
  /** Sort direction. Default `desc`. */
  order?: "asc" | "desc";
}

/** An empty stats object with all counts at zero. */
export function emptyStats(): QueueStats {
  return {
    pending: 0,
    delayed: 0,
    active: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
  };
}