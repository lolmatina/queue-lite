/**
 * Output formatting for the CLI. Data is kept separate from presentation so a
 * future web/API layer can reuse the underlying adapter calls, and so `--json`
 * mode is a trivial alternative renderer.
 */
import type { Job, JobAttempt } from "../types/job.ts";
import type { QueueStats } from "../types/stats.ts";
import type { ScheduleRecord } from "../storage/adapter.ts";

/** Render an array of objects as an aligned text table. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells.map((c, i) => (c ?? "").padEnd(widths[i]!)).join("  ");
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  return [line(headers), sep, ...rows.map(line)].join("\n");
}

/** Format a Date for compact display (or "—" for null). */
function fmtDate(d: Date | null): string {
  return d ? d.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z") : "—";
}

/** Shorten a uuid for table display. */
function shortId(id: string): string {
  return id.slice(0, 8);
}

export function renderStats(stats: QueueStats, json: boolean): string {
  if (json) return JSON.stringify(stats, null, 2);
  return table(
    ["STATUS", "COUNT"],
    [
      ["pending", String(stats.pending)],
      ["delayed", String(stats.delayed)],
      ["active", String(stats.active)],
      ["completed", String(stats.completed)],
      ["failed", String(stats.failed)],
      ["cancelled", String(stats.cancelled)],
      ["total", String(stats.total)],
    ],
  );
}

export function renderJobList(jobs: Job[], json: boolean): string {
  if (json) return JSON.stringify(jobs, null, 2);
  if (jobs.length === 0) return "No jobs found.";
  return table(
    ["ID", "NAME", "STATUS", "PRI", "ATT", "RUN AT", "CREATED"],
    jobs.map((j) => [
      shortId(j.id),
      j.name,
      j.status,
      String(j.priority),
      `${j.attempts}/${j.maxAttempts}`,
      fmtDate(j.runAt),
      fmtDate(j.createdAt),
    ]),
  );
}

export function renderJobDetail(
  job: Job,
  attempts: JobAttempt[],
  json: boolean,
): string {
  if (json) return JSON.stringify({ job, attempts }, null, 2);

  const lines = [
    `Job ${job.id}`,
    `  name:        ${job.name}`,
    `  status:      ${job.status}`,
    `  priority:    ${job.priority}`,
    `  attempts:    ${job.attempts}/${job.maxAttempts}`,
    `  run at:      ${fmtDate(job.runAt)}`,
    `  created:     ${fmtDate(job.createdAt)}`,
    `  updated:     ${fmtDate(job.updatedAt)}`,
    `  schedule id: ${job.scheduleId ?? "—"}`,
    `  payload:     ${JSON.stringify(job.payload)}`,
  ];
  if (job.lastError) {
    lines.push(`  last error:  ${job.lastError.split("\n")[0]}`);
  }

  lines.push("", "Attempts:");
  if (attempts.length === 0) {
    lines.push("  (none yet)");
  } else {
    lines.push(
      table(
        ["#", "STATUS", "STARTED", "DURATION", "ERROR"],
        attempts.map((a) => [
          String(a.attempt),
          a.status,
          fmtDate(a.startedAt),
          a.durationMs != null ? `${a.durationMs}ms` : "—",
          a.error ? a.error.split("\n")[0]!.slice(0, 60) : "—",
        ]),
      )
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n"),
    );
  }
  return lines.join("\n");
}

export function renderSchedules(schedules: ScheduleRecord[], json: boolean): string {
  if (json) return JSON.stringify(schedules, null, 2);
  if (schedules.length === 0) return "No schedules.";
  return table(
    ["NAME", "CRON", "NEXT RUN", "LAST RUN", "ENABLED"],
    schedules.map((s) => [
      s.name,
      s.cron,
      fmtDate(s.nextRunAt),
      fmtDate(s.lastRunAt),
      s.enabled ? "yes" : "no",
    ]),
  );
}