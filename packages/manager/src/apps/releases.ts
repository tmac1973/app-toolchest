import { mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { isFinished, type Job } from "@toolchest/shared/agent-api";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import { apps, backups, promotions, type PromotionStatus } from "../db/schema.js";
import { MAIN, type RepoStore } from "../git/repos.js";
import { aborted, NO_JOB, type JobContext } from "../jobs/types.js";
import { AgentError, backupNameOf, type AgentClient } from "./agent-client.js";
import { appPaths } from "./paths.js";
import { AppError, notRunning, type AppService } from "./service.js";

/** Releases kept on disk per app; older ones are pruned and their promotions expire. */
export const KEEP_RELEASES = 5;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const ACTIVATE_TIMEOUT_MS = 60_000;
/** With separate live data, going live copies that data and runs migrations on it, and stopping puts it back. */
const ACTIVATE_DATA_TIMEOUT_MS = 10 * 60_000;
/** How long a job we told to stop may take before the container is restarted. */
const STOP_TIMEOUT_MS = 60_000;
const LOG_TAIL_LINES = 200;

export type ReleaseAgent = Pick<
  AgentClient,
  "backup" | "build" | "activate" | "waitJob" | "status" | "cancelJob"
>;

export type PromoteStep = "backup" | "build" | "activate";

export interface PromotionView {
  id: number;
  commit: string;
  status: PromotionStatus;
  backupName: string | null;
  logTail: string | null;
  createdAt: Date;
}

export interface PromoteResult {
  ok: boolean;
  promotion: PromotionView;
  /** Which step failed, when `ok` is false. */
  failedAt?: PromoteStep;
  error?: string;
}

export interface ReleaseServiceDeps {
  db: Db;
  dataDir: string;
  repos: RepoStore;
  apps: AppService;
  /** Defaults to the app's real agent; tests pass a fake. */
  agentFor?: (app: string) => ReleaseAgent;
  /** Tests shorten these. */
  buildTimeoutMs?: number;
  stopTimeoutMs?: number;
}

/** Ends a promote: a step failed, somebody cancelled it, or it ran out of time. */
class Stopped extends Error {}

/**
 * Promote commits to the live site and roll live back. Both run as jobs
 * (`jobs/operations.ts`), one at a time per app.
 */
export class ReleaseService {
  private readonly agentFor: (app: string) => ReleaseAgent;

  constructor(private readonly d: ReleaseServiceDeps) {
    this.agentFor = d.agentFor ?? ((app) => d.apps.agent(app));
  }

  list(app: string, limit = 20): PromotionView[] {
    return this.query().where(eq(promotions.appName, app)).orderBy(desc(promotions.id)).limit(limit).all();
  }

  /** Check that `ref` can be promoted now, and pin it to a commit. */
  async resolve(app: string, ref: string = MAIN): Promise<string> {
    const view = this.requireRunning(app);
    const sha = await this.d.repos.resolve(app, ref);
    if (!sha) throw new AppError(400, `"${ref}" is not a commit in ${app}'s repository.`);
    if (sha === view.liveCommit) throw new AppError(409, `Commit ${sha.slice(0, 12)} is already live.`);
    return sha;
  }

  /**
   * Back up the app's data if it has any, build `ref` in a separate directory, then switch live
   * to it. If anything fails before the switch, live stays as it was. Once a
   * promotion is recorded this does not throw: the outcome is what the agent
   * really serves, even if a cancel or timeout came just too late.
   * With separate live data the switch also migrates that data, and a switch
   * that fails puts it back.
   */
  async promote(app: string, actor: string, ref: string = MAIN, job: JobContext = NO_JOB): Promise<PromoteResult> {
    const sha = await this.resolve(app, ref);
    const hasData = this.d.apps.get(app)?.backend !== "none";
    const promotionId = this.d.db
      .insert(promotions)
      .values({ appName: app, commit: sha, status: "building" })
      .returning({ id: promotions.id })
      .get().id;
    const agent = this.agentFor(app);
    const buildDir = this.buildDir(app, sha);
    let step: PromoteStep = hasData ? "backup" : "build";
    /** The agent job that may still switch live, and whether it can be cancelled. */
    let pending: { id: string; cancellable: boolean; stopTimeoutMs?: number } | null = null;
    /** From here on, only looking at what is served can tell whether live switched. */
    let mayBeLive = false;
    let last: Job | null = null;
    const enter = (next: PromoteStep) => {
      if (job.signal.aborted) throw new Stopped("Cancelled.");
      step = next;
      job.step(next);
    };
    const check = (ended: Job) => {
      last = ended;
      pending = null;
      if (ended.status !== "succeeded") throw new Stopped(ended.error ?? `${step} failed`);
      return ended;
    };

    try {
      // 1. Backup first: a promote may run migrations on real data.
      if (hasData) {
        enter("backup");
        const backupName = backupNameOf(check(await agent.waitJob(await agent.backup("promote"))));
        const backupId = this.d.db
          .insert(backups)
          .values({ appName: app, fileName: backupName, reason: "promote" })
          .returning({ id: backups.id })
          .get().id;
        this.d.db.update(promotions).set({ backupId }).where(eq(promotions.id, promotionId)).run();
      }

      // 2. Check the commit out into build/<sha> (bind-mounted at /app/build) and build it there.
      enter("build");
      const { features } = await agent.status();
      const separate = features.includes("build-only");
      const split = features.includes("split-data");
      const indexDir = mkdtempSync(join(tmpdir(), "tc-build-index-"));
      try {
        rmSync(buildDir, { recursive: true, force: true });
        await this.d.repos.checkout(app, sha, buildDir, join(indexDir, "index"));
      } finally {
        rmSync(indexDir, { recursive: true, force: true });
      }
      mayBeLive = !separate;
      const buildId = separate ? await agent.build(sha, undefined, false) : await agent.build(sha, KEEP_RELEASES);
      pending = { id: buildId, cancellable: separate };
      let done = check(await this.watch(agent, buildId, this.d.buildTimeoutMs ?? BUILD_TIMEOUT_MS, job.signal));

      // 3. Switch live. An older agent did that at the end of its build.
      if (separate) {
        enter("activate");
        mayBeLive = true;
        const activateId = await agent.activate(sha, "promote", KEEP_RELEASES);
        pending = { id: activateId, cancellable: true, ...(split ? { stopTimeoutMs: ACTIVATE_DATA_TIMEOUT_MS } : {}) };
        done = check(await this.watch(agent, activateId, split ? ACTIVATE_DATA_TIMEOUT_MS : ACTIVATE_TIMEOUT_MS, job.signal));
      }
      return this.recordLive(app, actor, promotionId, sha, done);
    } catch (err) {
      if (pending) last = (await this.stopAgentJob(app, agent, sha, pending)) ?? last;
      if (mayBeLive && (await this.servedCommit(app, agent)) === sha) {
        return this.recordLive(app, actor, promotionId, sha, last);
      }
      // A cancelled activation that still failed could not put live back; that must not look like a clean cancel.
      const stuck = (step as PromoteStep) === "activate" && job.signal.aborted && last?.status === "failed";
      const cancelled = job.signal.aborted && !stuck;
      // Depending on when the cancel came, `err` may be the signal's own "This operation was aborted".
      const reason = stuck ? `Cancelled, but ${last?.error}` : cancelled ? "Cancelled." : (err as Error).message;
      return this.fail(app, actor, promotionId, step, reason, last, cancelled);
    } finally {
      rmSync(buildDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** Promotions that were running when the manager stopped. Ask before new ones can start. */
  interrupted(): { id: number; app: string; commit: string }[] {
    return this.d.db
      .select({ id: promotions.id, app: promotions.appName, commit: promotions.commit })
      .from(promotions)
      .where(eq(promotions.status, "building"))
      .all();
  }

  /** End an interrupted promotion with what the app really serves. */
  async settle(p: { id: number; app: string; commit: string }): Promise<void> {
    if (!this.d.apps.get(p.app)) return; // Deleted; the promotion went with it.
    const agent = this.agentFor(p.app);
    const status = await agent.status().catch(() => null);
    const current = status?.currentJob;
    let ended: Job | null = null;
    if (current && (current.type === "build" || current.type === "activate")) {
      const cancellable = status.features.includes("cancel");
      ended = await this.stopAgentJob(p.app, agent, p.commit, { id: current.id, cancellable });
    } else {
      rmSync(this.buildDir(p.app, p.commit), { recursive: true, force: true, maxRetries: 3 });
    }
    if ((await this.servedCommit(p.app, agent)) === p.commit) this.recordLive(p.app, "system", p.id, p.commit, ended);
    else this.fail(p.app, "system", p.id, "build", "The manager restarted during this promote.", ended);
  }

  /**
   * Point live back at an earlier promoted build (default: the newest one
   * that is not live now). Data is not put back and migrations are not undone.
   */
  async rollback(app: string, actor: string, promotionId?: number): Promise<PromotionView> {
    const view = this.requireRunning(app);
    const target = promotionId === undefined ? this.newestRollbackTarget(app, view.liveCommit) : this.get(promotionId, app);
    if (!target) {
      throw new AppError(409, "There is no earlier promoted build to roll back to.");
    }
    if (target.status === "expired") {
      throw new AppError(
        409,
        `Promotion #${target.id} can no longer be restored: its build was pruned (only the newest ${KEEP_RELEASES} are kept). Promote that commit again instead.`,
      );
    }
    if (target.status !== "superseded") {
      throw new AppError(409, `Promotion #${target.id} is ${target.status}; only earlier live builds can be rolled back to.`);
    }

    const agent = this.agentFor(app);
    const job = await agent.waitJob(await agent.activate(target.commit, "rollback"));
    if (job.status !== "succeeded") {
      if (/does not exist/.test(job.error ?? "")) {
        this.d.db.update(promotions).set({ status: "expired" }).where(eq(promotions.id, target.id)).run();
      }
      throw new AppError(500, `Rollback failed: ${job.error ?? "unknown error"}`);
    }
    this.d.db.transaction((tx) => {
      tx.update(promotions)
        .set({ status: "superseded" })
        .where(and(eq(promotions.appName, app), eq(promotions.status, "live")))
        .run();
      tx.update(promotions).set({ status: "live" }).where(eq(promotions.id, target.id)).run();
      tx.update(apps).set({ liveCommit: target.commit }).where(eq(apps.name, app)).run();
    });
    audit(this.d.db, actor, "app.rollback", app, { promotion: target.id, commit: target.commit });
    return this.get(target.id);
  }

  private newestRollbackTarget(app: string, liveCommit: string | null): PromotionView | undefined {
    const row = this.d.db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        and(
          eq(promotions.appName, app),
          eq(promotions.status, "superseded"),
          ...(liveCommit ? [ne(promotions.commit, liveCommit)] : []),
        ),
      )
      .orderBy(desc(promotions.id))
      .limit(1)
      .get();
    return row ? this.get(row.id) : undefined;
  }

  private buildDir(app: string, commit: string): string {
    return join(appPaths(this.d.dataDir, app).build, commit);
  }

  /** Wait for an agent job; throws Stopped on cancel or timeout. */
  private async watch(agent: ReleaseAgent, id: string, timeoutMs: number, signal: AbortSignal): Promise<Job> {
    const cancel = aborted(signal);
    const waiting = agent.waitJob(id, timeoutMs, signal);
    waiting.catch(() => {});
    try {
      const job = await Promise.race([waiting, cancel.promise]);
      if (!job) throw new Stopped("Cancelled.");
      return job;
    } catch (err) {
      if (err instanceof AgentError && err.status === 408) {
        throw new Stopped(`It did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped.`);
      }
      throw err;
    } finally {
      cancel.dispose();
    }
  }

  /**
   * End an agent job that could still switch live. An agent that cannot cancel
   * loses the directory it builds in; if it still does not end, the container
   * is restarted. Returns the ended job if the agent still knows it.
   */
  private async stopAgentJob(
    app: string,
    agent: ReleaseAgent,
    commit: string,
    job: { id: string; cancellable: boolean; stopTimeoutMs?: number },
  ): Promise<Job | null> {
    try {
      if (job.cancellable) await agent.cancelJob(job.id);
      else rmSync(this.buildDir(app, commit), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Not reachable, or files changing under us; waiting tells.
    }
    try {
      const ended = await agent.waitJob(job.id, this.d.stopTimeoutMs ?? job.stopTimeoutMs ?? STOP_TIMEOUT_MS);
      if (isFinished(ended.status)) return ended;
    } catch (err) {
      if (err instanceof AgentError && err.status === 404) return null; // The agent restarted: the job is gone.
    }
    await this.d.apps.bounce(app).catch((err: unknown) => {
      console.error(`[releases] could not restart ${app} to stop a build: ${(err as Error).message}`);
    });
    return null;
  }

  /** The commit live serves now: from the agent, or from the files if it does not answer. */
  private async servedCommit(app: string, agent: ReleaseAgent): Promise<string | null> {
    try {
      return (await agent.status()).liveCommit;
    } catch {
      const { live } = appPaths(this.d.dataDir, app);
      try {
        // An unfinished activation: the agent goes back to `from` when it starts.
        return (JSON.parse(readFileSync(join(live, ".activating"), "utf8")) as { from: string | null }).from;
      } catch {
        // None; `current` is what is served.
      }
      try {
        return basename(readlinkSync(join(live, "current")));
      } catch {
        return null;
      }
    }
  }

  private recordLive(app: string, actor: string, promotionId: number, commit: string, job: Job | null): PromoteResult {
    const pruned = (job?.result?.pruned as string[] | undefined) ?? [];
    this.d.db.transaction((tx) => {
      tx.update(promotions)
        .set({ status: "superseded" })
        .where(and(eq(promotions.appName, app), eq(promotions.status, "live")))
        .run();
      tx.update(promotions).set({ status: "live" }).where(eq(promotions.id, promotionId)).run();
      tx.update(apps).set({ liveCommit: commit }).where(eq(apps.name, app)).run();
      if (pruned.length > 0) {
        tx.update(promotions)
          .set({ status: "expired" })
          .where(
            and(eq(promotions.appName, app), eq(promotions.status, "superseded"), inArray(promotions.commit, pruned)),
          )
          .run();
      }
    });
    const promotion = this.get(promotionId);
    audit(this.d.db, actor, "app.promote", app, { commit, backup: promotion.backupName, pruned });
    return { ok: true, promotion };
  }

  private fail(
    app: string,
    actor: string,
    promotionId: number,
    failedAt: PromoteStep,
    reason: string | null,
    job: Job | null,
    cancelled = false,
  ): PromoteResult {
    const error = reason ?? `${failedAt} failed`;
    const logTail = (job?.logTail ?? []).slice(-LOG_TAIL_LINES).join("\n");
    this.d.db
      .update(promotions)
      .set({ status: cancelled ? "cancelled" : "failed", logTail: logTail || error })
      .where(eq(promotions.id, promotionId))
      .run();
    audit(this.d.db, actor, cancelled ? "app.promote_cancelled" : "app.promote_failed", app, { promotion: promotionId, failedAt, error });
    return { ok: false, promotion: this.get(promotionId), failedAt, error };
  }

  private requireRunning(app: string) {
    const view = this.d.apps.get(app);
    if (!view) throw new AppError(404, `No app named "${app}".`);
    if (view.status !== "running") {
      throw notRunning(app, view.status);
    }
    return view;
  }

  private get(id: number, app?: string): PromotionView {
    const row = this.query()
      .where(app ? and(eq(promotions.id, id), eq(promotions.appName, app)) : eq(promotions.id, id))
      .get();
    if (!row) throw new AppError(404, `No promotion #${id}${app ? ` for ${app}` : ""}.`);
    return row;
  }

  private query() {
    return this.d.db
      .select({
        id: promotions.id,
        commit: promotions.commit,
        status: promotions.status,
        backupName: backups.fileName,
        logTail: promotions.logTail,
        createdAt: promotions.createdAt,
      })
      .from(promotions)
      .leftJoin(backups, eq(backups.id, promotions.backupId));
  }
}
