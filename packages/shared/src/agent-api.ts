/**
 * Control API between the manager and the in-container agent. Both sides
 * validate with these schemas, so a change here is a change to the protocol.
 */
import { z } from "zod";

/** Log sources every agent has, beside one for each process. */
export const agentLogSources = ["job", "agent"] as const;

const Name = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "expected a lowercase name");

/** Which processes there are depends on the app's template. */
export const ProcessName = Name.refine(
  (n) => n !== "all" && !(agentLogSources as readonly string[]).includes(n),
  "this name is reserved",
);
export type ProcessName = z.infer<typeof ProcessName>;

export const ProcessState = z.enum(["starting", "running", "crashed", "stopped"]);
export type ProcessState = z.infer<typeof ProcessState>;

export const ProcessStatus = z.object({
  name: ProcessName,
  state: ProcessState,
  pid: z.number().int().nullable(),
  restarts: z.number().int(),
  startedAt: z.number().nullable(),
  /** Whether it should be running now. Agents from before this field do not say. */
  wanted: z.boolean().optional(),
});
export type ProcessStatus = z.infer<typeof ProcessStatus>;

export const JobType = z.enum(["sync", "build", "activate", "backup", "restore", "copy-data"]);
export type JobType = z.infer<typeof JobType>;

export const JobStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type JobStatus = z.infer<typeof JobStatus>;

/** True once a job has ended, however it ended. */
export function isFinished(status: JobStatus): boolean {
  return status !== "queued" && status !== "running";
}

export const Job = z.object({
  id: z.string(),
  type: JobType,
  status: JobStatus,
  /** Exit code of the last command the job ran, if any. */
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  /** Last lines of the job's output. */
  logTail: z.array(z.string()),
  /** Job-specific output, e.g. `{ pruned: [...] }` for build or `{ name }` for backup. */
  result: z.record(z.string(), z.unknown()).nullable(),
  queuedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type Job = z.infer<typeof Job>;

/**
 * What this agent can do beyond the first release. Apps keep the agent of the
 * image they were created with, so the manager must check before using these.
 * - `cancel`: `POST /jobs/:id/cancel`.
 * - `build-only`: `activate: false` on `/build`, `keep` on `/activate`.
 * - `split-data`: preview and live have separate data, so a sync cannot change
 *   live data. `mode` on `/activate`, `target` on `/pb/*`, `POST /copy-data`.
 */
export const agentFeatures = ["cancel", "build-only", "split-data"] as const;
export type AgentFeature = (typeof agentFeatures)[number];

export const StatusResponse = z.object({
  processes: z.array(ProcessStatus),
  currentJob: Job.nullable(),
  lastJob: Job.nullable(),
  /** Commit of the last successful sync, or null before the first one. */
  syncCommit: z.string().nullable(),
  /** Commit that `live/current` points at, or null if nothing is promoted. */
  liveCommit: z.string().nullable(),
  /**
   * True when every wanted process runs and the backend answers. Agents from
   * before this field do not say, and their images have no `/_toolchest/health`.
   */
  ready: z.boolean().optional(),
  /** See `agentFeatures`. Agents from before this field report none. */
  features: z.array(z.string()).default([]),
});
export type StatusResponse = z.infer<typeof StatusResponse>;

/** Full 40-char (SHA-1) or 64-char (SHA-256) git object id. */
export const CommitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "expected a full git commit sha");

export const SyncRequest = z.object({ commit: CommitSha.nullable() });
export type SyncRequest = z.infer<typeof SyncRequest>;

export const BuildRequest = z.object({
  commit: CommitSha,
  /** Keep this many newest releases (the current one is always kept). */
  keep: z.number().int().min(1).max(100).optional(),
  /** False: only prepare the release; live stays as it is and nothing is pruned. */
  activate: z.boolean().default(true),
});
export type BuildRequest = z.infer<typeof BuildRequest>;

/**
 * `promote` copies live data first and puts it back if the release does not
 * start. `rollback` changes no data.
 */
export const ActivateMode = z.enum(["promote", "rollback"]);
export type ActivateMode = z.infer<typeof ActivateMode>;

export const ActivateRequest = z.object({
  commit: CommitSha,
  /** As for `BuildRequest`: prune older releases after the switch. */
  keep: z.number().int().min(1).max(100).optional(),
  mode: ActivateMode.default("promote"),
});
export type ActivateRequest = z.infer<typeof ActivateRequest>;

export const RestartRequest = z.object({ process: z.union([ProcessName, z.literal("all")]) });
export type RestartRequest = z.infer<typeof RestartRequest>;

export const BackupReason = z.enum(["promote", "manual"]);
export const BackupRequest = z.object({ reason: BackupReason });
export type BackupRequest = z.infer<typeof BackupRequest>;

/** A plain file name; the extension depends on the backend. */
export const BackupName = z.string().regex(/^[a-z0-9_-]+(\.[a-z0-9]+)+$/, "invalid backup name");
export const RestoreRequest = z.object({ name: BackupName });
export type RestoreRequest = z.infer<typeof RestoreRequest>;

export const JobAccepted = z.object({ jobId: z.string() });
export type JobAccepted = z.infer<typeof JobAccepted>;

/** A process name or one of `agentLogSources`. */
export const LogSource = Name;
export type LogSource = z.infer<typeof LogSource>;

export const LogLine = z.object({
  ts: z.number(),
  source: LogSource,
  stream: z.enum(["stdout", "stderr"]),
  text: z.string(),
});
export type LogLine = z.infer<typeof LogLine>;

export const LogsQuery = z.object({
  source: LogSource.default("all"),
  /** Only lines with `ts` greater than this (ms since epoch). */
  since: z.coerce.number().optional(),
  tail: z.coerce.number().int().min(1).max(5000).default(200),
});
export type LogsQuery = z.infer<typeof LogsQuery>;

export const LogsResponse = z.object({ lines: z.array(LogLine) });
export type LogsResponse = z.infer<typeof LogsResponse>;

export const BackupInfo = z.object({ key: z.string(), size: z.number(), modified: z.string() });
export const BackupsResponse = z.object({ backups: z.array(BackupInfo) });
export type BackupsResponse = z.infer<typeof BackupsResponse>;

export const MigrationsResponse = z.object({
  applied: z.array(z.string()),
  pending: z.array(z.string()),
});
export type MigrationsResponse = z.infer<typeof MigrationsResponse>;

/** Which of the two data sets to read. */
export const DataTarget = z.enum(["preview", "live"]);
export type DataTarget = z.infer<typeof DataTarget>;

/** One read-only SQL statement on the database of a `sqlite` app. */
export const DbQueryRequest = z.object({
  target: DataTarget.default("preview"),
  sql: z.string().min(1).max(10_000),
});
export type DbQueryRequest = z.infer<typeof DbQueryRequest>;

export const DbQueryResponse = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  /** There were more rows than the limit allows. */
  truncated: z.boolean(),
});
export type DbQueryResponse = z.infer<typeof DbQueryResponse>;

export const RecordsQuery = z.object({
  collection: z.string().regex(/^[A-Za-z0-9_]+$/, "invalid collection name"),
  filter: z.string().max(2000).optional(),
  sort: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(30),
});
export type RecordsQuery = z.infer<typeof RecordsQuery>;

export const ErrorResponse = z.object({ error: z.string() });
export type ErrorResponse = z.infer<typeof ErrorResponse>;
