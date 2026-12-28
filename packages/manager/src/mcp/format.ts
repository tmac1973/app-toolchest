import type { agentApi } from "@toolchest/shared";
import type { PromotionView } from "../apps/releases.js";
import type { JobView } from "../jobs/service.js";

/** Keep the end of `s` (where errors usually are), with a note about what was cut. */
export function truncateTail(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.length - max;
  return `[… ${cut} earlier characters cut …]\n${s.slice(cut)}`;
}

/** Last `n` entries of a list. */
export function lastLines(lines: readonly string[], n: number): string[] {
  return lines.length <= n ? [...lines] : lines.slice(-n);
}

/** `[2026-01-01T00:00:00.000Z vite] text`, stderr marked with `!`. */
export function formatLogLines(lines: readonly agentApi.LogLine[]): string {
  return lines
    .map((l) => `[${new Date(l.ts).toISOString()} ${l.source}${l.stream === "stderr" ? "!" : ""}] ${l.text}`)
    .join("\n");
}

/** A job as the agent sees it, trimmed to what helps an agent act. */
export function jobSummary(job: agentApi.Job | null, logLines = 50) {
  if (!job) return null;
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    exitCode: job.exitCode,
    error: job.error,
    startedAt: job.startedAt ? new Date(job.startedAt).toISOString() : null,
    finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    logTail: lastLines(job.logTail, logLines).join("\n"),
  };
}

export function promotionOut(p: PromotionView, withLog = false) {
  return {
    id: p.id,
    commit: p.commit,
    status: p.status,
    backup: p.backupName,
    createdAt: p.createdAt.toISOString(),
    ...(withLog && p.logTail ? { logTail: truncateTail(p.logTail, 8_000) } : {}),
  };
}

/** A manager job as `job_status` reports it. */
export function jobOut(j: JobView) {
  return {
    job_id: j.id,
    type: j.type,
    app: j.appName,
    status: j.status,
    ...(j.cancelRequested ? { cancel_requested: true } : {}),
    step: j.step,
    result: j.result,
    error: j.error,
    ...(j.logTail && j.status !== "succeeded" ? { log_tail: truncateTail(j.logTail, 8_000) } : {}),
  };
}
