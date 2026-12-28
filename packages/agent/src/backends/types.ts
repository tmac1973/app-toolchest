import type { ActivateMode, BackupInfo, BackupReason, DbQueryRequest, DbQueryResponse } from "@toolchest/shared/agent-api";
import type { z } from "zod";
import type { JobContext } from "../jobs.js";
import type { ManagedProcess } from "../supervisor.js";

/** The backend itself refused or failed a request; the control API answers 502. */
export class BackendError extends Error {}

/**
 * Everything the agent needs from an app's backend. Vite, Caddy, installs and
 * builds are the same for every template and stay in `Agent`. Methods that
 * take a `JobContext` run inside a job and fail it by throwing.
 */
export interface BackendDriver {
  /** Its supervised processes, in the order `restart all` uses. */
  processes(): ManagedProcess[];
  /** Prepare and start. Must not throw because the app's own code is broken: the agent has to stay up. */
  boot(): Promise<void>;
  /** After a checkout and install: apply what changed in src. Returns fields for the job's result. */
  afterSync(ctx: JobContext): Promise<Record<string, unknown>>;
  /** Whether it can serve requests now. */
  ready(): Promise<boolean>;
  /** Restart one of `processes()` and wait until it is ready. */
  restart(process: string): Promise<void>;
  /** Keep the server code of a build (checked out at `dir`), to run when `commit` goes live. */
  packageRelease(ctx: JobContext, commit: string, dir: string): Promise<void>;
  /** Forget a pruned release. */
  dropRelease(commit: string): Promise<void>;
  /** Switch live, both the site (`live/current`) and the server, to a release. If it throws, live is as before. */
  activate(ctx: JobContext, commit: string, mode: ActivateMode): Promise<void>;
  /** Backups are of live data. Returns the file name of the new one. */
  backup(ctx: JobContext, reason: z.infer<typeof BackupReason>): Promise<string>;
  listBackups(): Promise<z.infer<typeof BackupInfo>[]>;
  /** Replace the live data with a backup; resolves once the backend serves it. */
  restore(ctx: JobContext, name: string): Promise<void>;
  /** Replace the preview data with a copy of the live data. */
  copyLiveToPreview(ctx: JobContext): Promise<void>;
  /** Answer a read-only `GET` route of its own, or undefined if it has no such route. */
  read?(path: string, query: Record<string, string>): Promise<unknown> | undefined;
  /** Run a read-only SQL statement, for backends with a SQL database. */
  query?(request: DbQueryRequest): Promise<DbQueryResponse>;
  shutdown(): Promise<void>;
}

/** `promote-20261130-185500-123.zip`, in UTC: sortable, and valid as a backup name everywhere. */
export function backupName(reason: string, extension: string, d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${reason}-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}.${extension}`
  );
}
