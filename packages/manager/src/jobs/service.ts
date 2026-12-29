import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { AgentError } from "../apps/agent-client.js";
import type { AppLocks } from "../apps/locks.js";
import { AppError } from "../apps/service.js";
import { randomToken } from "../crypto.js";
import type { Db } from "../db/index.js";
import { jobs, type JobStatus, type JobType } from "../db/schema.js";
import { JobFailure, type JobContext } from "./types.js";

/** Jobs that may wait for their turn, per app. */
export const MAX_WAITING = 5;
const KEEP_FINISHED_MS = 30 * 24 * 60 * 60 * 1000;
const RESTARTED = "The manager restarted during this job.";

/** These change live files or app data, or must not see them change, so only one runs at a time per app. */
const EXCLUSIVE: ReadonlySet<JobType> = new Set(["promote", "rollback", "backup", "restore", "upgrade", "copy-data", "export"]);
/** These can be stopped while they run; the others only while they wait. */
const STOPPABLE: ReadonlySet<JobType> = new Set(["create", "promote", "upgrade", "export"]);

type JobRow = typeof jobs.$inferSelect;
export type JobView = JobRow & {
  /** Somebody asked it to stop and it has not ended yet. */
  cancelRequested: boolean;
};
export type JobBody = (ctx: JobContext) => Promise<Record<string, unknown>>;

export interface JobRequest {
  type: JobType;
  app: string;
  /** Audit actor. */
  actor: string;
  /** The OAuth client that asked, if it was one. */
  clientId?: string | undefined;
}

interface Live {
  abort: AbortController;
  done: Promise<void>;
  resolve: () => void;
}

export function isActive(status: JobStatus): boolean {
  return status === "queued" || status === "running";
}

export function canCancel(job: Pick<JobView, "type" | "status">): boolean {
  return job.status === "queued" || (job.status === "running" && STOPPABLE.has(job.type));
}

/**
 * Long operations. Each is a row in the database, so a client can start one,
 * poll it from another request and still read the outcome after the app is
 * gone or the manager has restarted.
 */
export class JobService {
  private readonly live = new Map<string, Live>();

  constructor(private readonly d: { db: Db; locks: AppLocks }) {}

  /** Record the job and start it. Throws AppError 429 when too many wait for this app. */
  start(req: JobRequest, body: JobBody): JobView {
    const waiting = this.d.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.appName, req.app), eq(jobs.status, "queued")))
      .all().length;
    if (waiting >= MAX_WAITING) {
      throw new AppError(429, `${waiting} jobs are already waiting for "${req.app}". Try again when some have finished.`);
    }
    const id = randomToken(12);
    this.d.db
      .insert(jobs)
      .values({ id, type: req.type, appName: req.app, actor: req.actor, clientId: req.clientId ?? null, status: "queued" })
      .run();
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const entry: Live = { abort: new AbortController(), done, resolve };
    this.live.set(id, entry);

    const run = () => this.run(id, entry, body);
    if (EXCLUSIVE.has(req.type)) void this.d.locks.run(req.app, run);
    else void run();
    return this.get(id)!;
  }

  get(id: string): JobView | null {
    return this.view(this.d.db.select().from(jobs).where(eq(jobs.id, id)).get());
  }

  /** The job once it has ended, or as it is after `ms`. Never throws for a failed job. */
  async wait(id: string, ms: number): Promise<JobView | null> {
    const entry = this.live.get(id);
    if (entry && ms > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([entry.done, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
      clearTimeout(timer);
    }
    return this.get(id);
  }

  /**
   * Ask a job to stop. A waiting job ends at once. A running one ends as soon
   * as it safely can, or finishes if it is past that point or its type cannot
   * be stopped (see `canCancel`).
   */
  cancel(id: string): JobView | null {
    const job = this.get(id);
    const entry = this.live.get(id);
    if (!job || !entry || !canCancel(job)) return job;
    entry.abort.abort();
    if (job.status === "queued") this.finish(id, entry, { status: "cancelled", error: "Cancelled before it started." });
    return this.get(id);
  }

  /** Waiting and running jobs of an app, oldest first. */
  active(app: string): JobView[] {
    return this.d.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.appName, app), inArray(jobs.status, ["queued", "running"])))
      .orderBy(jobs.createdAt, sql`rowid`)
      .all()
      .map((row) => this.view(row)!);
  }

  latest(app: string, type: JobType): JobView | null {
    return this.view(
      this.d.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.appName, app), eq(jobs.type, type)))
        .orderBy(desc(jobs.createdAt), sql`rowid desc`)
        .limit(1)
        .get(),
    );
  }

  /** At start-up, before anything can start a job: end what the last run left, drop old history. */
  recover(now = Date.now()): void {
    this.d.db
      .update(jobs)
      .set({ status: "failed", error: RESTARTED, finishedAt: new Date(now) })
      .where(inArray(jobs.status, ["queued", "running"]))
      .run();
    this.d.db.delete(jobs).where(lt(jobs.finishedAt, new Date(now - KEEP_FINISHED_MS))).run();
  }

  private view(row: JobRow | undefined): JobView | null {
    if (!row) return null;
    return { ...row, cancelRequested: isActive(row.status) && !!this.live.get(row.id)?.abort.signal.aborted };
  }

  private async run(id: string, entry: Live, body: JobBody): Promise<void> {
    if (entry.abort.signal.aborted) return; // Cancelled while it waited; already finished.
    this.set(id, { status: "running", startedAt: new Date() });
    const ctx: JobContext = {
      signal: entry.abort.signal,
      step: (name) => this.set(id, { step: name }),
      note: (data) => this.set(id, { result: data }),
    };
    try {
      this.finish(id, entry, { status: "succeeded", result: await body(ctx) });
    } catch (err) {
      const expected = err instanceof JobFailure || err instanceof AppError || err instanceof AgentError;
      const message = err instanceof Error ? err.message : String(err);
      if (!expected) console.error(`[jobs] ${id} failed:`, err);
      this.finish(id, entry, {
        status: entry.abort.signal.aborted ? "cancelled" : "failed",
        error: expected ? message : `Internal error: ${message}`,
        ...(err instanceof JobFailure ? { result: err.result, logTail: err.logTail } : {}),
      });
    }
  }

  private finish(id: string, entry: Live, end: Partial<typeof jobs.$inferInsert>): void {
    this.set(id, { ...end, finishedAt: new Date() });
    this.live.delete(id);
    entry.resolve();
  }

  private set(id: string, values: Partial<typeof jobs.$inferInsert>): void {
    this.d.db.update(jobs).set(values).where(eq(jobs.id, id)).run();
  }
}
