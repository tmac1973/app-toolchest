import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { agentApi } from "@toolchest/shared";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import { apps, backups, promotions, type PromotionStatus } from "../db/schema.js";
import { MAIN, type RepoStore } from "../git/repos.js";
import { backupNameOf, type AgentClient } from "./agent-client.js";
import type { AppLocks } from "./locks.js";
import { appPaths } from "./paths.js";
import { AppError, type AppService } from "./service.js";

/** Releases kept on disk per app; older ones are pruned and their promotions expire. */
export const KEEP_RELEASES = 5;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const LOG_TAIL_LINES = 200;

export type ReleaseAgent = Pick<AgentClient, "backup" | "build" | "activate" | "waitJob">;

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
  failedAt?: "backup" | "build";
  error?: string;
}

export interface ReleaseServiceDeps {
  db: Db;
  dataDir: string;
  repos: RepoStore;
  apps: AppService;
  locks: AppLocks;
  /** Defaults to the app's real agent; tests pass a fake. */
  agentFor?: (app: string) => ReleaseAgent;
}

/** Promote commits to the live site and roll live back. */
export class ReleaseService {
  private readonly agentFor: (app: string) => ReleaseAgent;

  constructor(private readonly d: ReleaseServiceDeps) {
    this.agentFor = d.agentFor ?? ((app) => d.apps.agent(app));
  }

  list(app: string, limit = 20): PromotionView[] {
    return this.query().where(eq(promotions.appName, app)).orderBy(desc(promotions.id)).limit(limit).all();
  }

  /**
   * Back up PocketBase, build `ref` in a separate directory, then switch live
   * to it. A failed backup or build leaves live as it was.
   */
  promote(app: string, actor: string, ref: string = MAIN): Promise<PromoteResult> {
    return this.d.locks.run(app, async () => {
      const view = this.requireRunning(app);
      const sha = await this.d.repos.resolve(app, ref);
      if (!sha) throw new AppError(400, `"${ref}" is not a commit in ${app}'s repository.`);
      if (sha === view.liveCommit) throw new AppError(409, `Commit ${sha.slice(0, 12)} is already live.`);

      const promotionId = this.d.db
        .insert(promotions)
        .values({ appName: app, commit: sha, status: "building" })
        .returning({ id: promotions.id })
        .get().id;
      const agent = this.agentFor(app);

      // 1. Backup first: a promote may run migrations on real data.
      const backupJob = await agent.waitJob(await agent.backup("promote"));
      if (backupJob.status !== "succeeded") {
        return this.fail(app, actor, promotionId, "backup", backupJob);
      }
      const backupName = backupNameOf(backupJob);
      const backupId = this.d.db
        .insert(backups)
        .values({ appName: app, fileName: backupName, reason: "promote" })
        .returning({ id: backups.id })
        .get().id;
      this.d.db.update(promotions).set({ backupId }).where(eq(promotions.id, promotionId)).run();

      // 2. Check the commit out into build/<sha> (bind-mounted at /app/build) and build it there.
      const buildDir = join(appPaths(this.d.dataDir, app).build, sha);
      const indexDir = mkdtempSync(join(tmpdir(), "tc-build-index-"));
      try {
        rmSync(buildDir, { recursive: true, force: true });
        await this.d.repos.checkout(app, sha, buildDir, join(indexDir, "index"));
        const buildJob = await agent.waitJob(await agent.build(sha, KEEP_RELEASES), BUILD_TIMEOUT_MS);
        if (buildJob.status !== "succeeded") return this.fail(app, actor, promotionId, "build", buildJob);

        // 3. Live switched inside the agent; record it.
        const pruned = (buildJob.result?.pruned as string[] | undefined) ?? [];
        this.d.db.transaction((tx) => {
          tx.update(promotions)
            .set({ status: "superseded" })
            .where(and(eq(promotions.appName, app), eq(promotions.status, "live")))
            .run();
          tx.update(promotions).set({ status: "live" }).where(eq(promotions.id, promotionId)).run();
          tx.update(apps).set({ liveCommit: sha }).where(eq(apps.name, app)).run();
          if (pruned.length > 0) {
            tx.update(promotions)
              .set({ status: "expired" })
              .where(
                and(
                  eq(promotions.appName, app),
                  eq(promotions.status, "superseded"),
                  inArray(promotions.commit, pruned),
                ),
              )
              .run();
          }
        });
        audit(this.d.db, actor, "app.promote", app, { commit: sha, backup: backupName, pruned });
        return { ok: true, promotion: this.get(promotionId) };
      } finally {
        rmSync(buildDir, { recursive: true, force: true });
        rmSync(indexDir, { recursive: true, force: true });
      }
    });
  }

  /**
   * Point live back at an earlier promoted build (default: the newest one
   * that is not live now). Code only; data is not touched.
   */
  rollback(app: string, actor: string, promotionId?: number): Promise<PromotionView> {
    return this.d.locks.run(app, async () => {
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
      const job = await agent.waitJob(await agent.activate(target.commit));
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
    });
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

  private fail(
    app: string,
    actor: string,
    promotionId: number,
    failedAt: "backup" | "build",
    job: agentApi.Job,
  ): PromoteResult {
    const error = job.error ?? `${failedAt} failed`;
    const logTail = job.logTail.slice(-LOG_TAIL_LINES).join("\n");
    this.d.db
      .update(promotions)
      .set({ status: "failed", logTail: logTail || error })
      .where(eq(promotions.id, promotionId))
      .run();
    audit(this.d.db, actor, "app.promote_failed", app, { promotion: promotionId, failedAt, error });
    return { ok: false, promotion: this.get(promotionId), failedAt, error };
  }

  private requireRunning(app: string) {
    const view = this.d.apps.get(app);
    if (!view) throw new AppError(404, `No app named "${app}".`);
    if (view.status !== "running") {
      throw new AppError(409, `App "${app}" is ${view.status}; start it first.`);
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
