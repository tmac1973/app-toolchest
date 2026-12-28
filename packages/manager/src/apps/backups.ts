import { desc, eq } from "drizzle-orm";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import { backups } from "../db/schema.js";
import { JobFailure } from "../jobs/types.js";
import { backupNameOf, type AgentClient } from "./agent-client.js";
import { AppError, notRunning, type AppService } from "./service.js";

export type BackupAgent = Pick<AgentClient, "backup" | "backups" | "restore" | "copyData" | "status" | "waitJob">;

export interface BackupView {
  name: string;
  /** Bytes, when the agent could be asked. */
  size: number | null;
  createdAt: Date | null;
  /** Why it was taken; null for backups the manager did not record. */
  reason: "promote" | "manual" | null;
}

export interface BackupServiceDeps {
  db: Db;
  apps: AppService;
  agentFor?: (app: string) => BackupAgent;
}

/** Backups of an app's live data. Create and restore run as jobs (`jobs/operations.ts`), one at a time per app. Restore is owner-only (UI), because it replaces current data. */
export class BackupService {
  private readonly agentFor: (app: string) => BackupAgent;

  constructor(private readonly d: BackupServiceDeps) {
    this.agentFor = d.agentFor ?? ((app) => d.apps.agent(app));
  }

  async create(app: string, actor: string): Promise<BackupView> {
    this.requireData(app);
    const agent = this.agentFor(app);
    const job = await agent.waitJob(await agent.backup("manual"));
    if (job.status !== "succeeded") throw new AppError(500, `Backup failed: ${job.error ?? "unknown error"}`);
    const name = backupNameOf(job);
    const row = this.d.db
      .insert(backups)
      .values({ appName: app, fileName: name, reason: "manual" })
      .returning()
      .get();
    audit(this.d.db, actor, "app.backup", app, { name });
    return { name, size: null, createdAt: row.createdAt, reason: "manual" };
  }

  /**
   * Backups on disk (from the agent) merged with the manager's records, newest
   * first. If the app is not running, only the records are listed.
   */
  async list(app: string): Promise<{ backups: BackupView[]; live: boolean }> {
    const rows = this.d.db
      .select()
      .from(backups)
      .where(eq(backups.appName, app))
      .orderBy(desc(backups.id))
      .all();
    const recorded = new Map(rows.map((r) => [r.fileName, r]));

    const view = this.d.apps.get(app);
    if (view?.backend === "none") return { live: true, backups: [] };
    if (view?.status !== "running") {
      return {
        live: false,
        backups: rows.map((r) => ({ name: r.fileName, size: null, createdAt: r.createdAt, reason: r.reason })),
      };
    }
    const onDisk = (await this.agentFor(app).backups()).backups;
    const views: BackupView[] = onDisk.map((b) => {
      const r = recorded.get(b.key);
      return {
        name: b.key,
        size: b.size,
        createdAt: r?.createdAt ?? parseDate(b.modified),
        reason: r?.reason ?? null,
      };
    });
    views.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
    return { live: true, backups: views };
  }

  /** Replace the app's live data with a backup, then wait until the app is healthy. */
  async restore(app: string, name: string, actor: string): Promise<void> {
    this.requireRunning(app);
    const agent = this.agentFor(app);
    const known = (await agent.backups()).backups.some((b) => b.key === name);
    if (!known) throw new AppError(404, `No backup named "${name}" for ${app}.`);
    const job = await agent.waitJob(await agent.restore(name));
    if (job.status !== "succeeded") throw new AppError(500, `Restore failed: ${job.error ?? "unknown error"}`);
    await this.d.apps.waitHealthy(app, 120_000);
    audit(this.d.db, actor, "app.restore", app, { name });
  }

  /** Whether preview data can be replaced with live data now. Throws the reason if not. */
  async requireSplitData(app: string): Promise<void> {
    this.requireData(app);
    if (!(await this.agentFor(app).status()).features.includes("split-data")) {
      throw new AppError(409, `Preview and live of "${app}" still share their data. Upgrade the app first.`);
    }
  }

  /** Owner-only (UI): replaces the preview's data with a copy of the live data. */
  async copyToPreview(app: string, actor: string): Promise<void> {
    await this.requireSplitData(app);
    const agent = this.agentFor(app);
    const job = await agent.waitJob(await agent.copyData());
    if (job.status !== "succeeded") {
      throw new JobFailure(`Copying live data to preview failed: ${job.error ?? "unknown error"}`, { logTail: job.logTail.join("\n") });
    }
    audit(this.d.db, actor, "app.copy_data", app);
  }

  /** Refuse a backup that cannot be made now. */
  requireData(app: string): void {
    if (this.d.apps.get(app)?.backend === "none") throw new AppError(409, "This app has no data to back up.");
    this.requireRunning(app);
  }

  requireRunning(app: string): void {
    const view = this.d.apps.get(app);
    if (!view) throw new AppError(404, `No app named "${app}".`);
    if (view.status !== "running") throw notRunning(app, view.status);
  }
}

/** ISO 8601, or `2026-01-01 00:00:00.000Z` as PocketBase writes it. */
function parseDate(s: string): Date | null {
  const d = new Date(s.replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d;
}
