import type { BackupService } from "../apps/backups.js";
import type { ExportService } from "../apps/export.js";
import type { ReleaseService } from "../apps/releases.js";
import { AppError, notRunning, type AppRequest, type AppService, type AppView } from "../apps/service.js";
import { promotionOut } from "../mcp/format.js";
import type { UpgradeService } from "../apps/upgrade.js";
import type { JobRequest, JobService, JobView } from "./service.js";
import { JobFailure } from "./types.js";

/**
 * The operations clients and the web UI run as jobs. Each checks what it can
 * before it starts, so plain mistakes fail at once instead of in the job.
 */

export interface OperationDeps {
  apps: AppService;
  releases: ReleaseService;
  backups: BackupService;
  upgrades: UpgradeService;
  exports: ExportService;
  jobs: JobService;
}

/** Owner only (UI). Refuses a second one while the first waits or runs. */
export function startUpgrade(d: OperationDeps, who: Requester, app: string): JobView {
  d.upgrades.check(app);
  if (d.jobs.active(app).some((j) => j.type === "upgrade")) throw new AppError(409, `An upgrade of "${app}" is already waiting or running.`);
  return d.jobs.start({ ...who, type: "upgrade", app }, async (job) => ({ ok: true, ...(await d.upgrades.upgrade(app, who.actor, job)) }));
}

export type Requester = Pick<JobRequest, "actor" | "clientId">;

export interface CreateOptions {
  template?: string | undefined;
  /** Without the starter: the first push brings an existing project. */
  empty?: boolean;
  /** Who asked for it over MCP, so that they can find the app again. */
  request?: AppRequest | undefined;
  /** Runs once the name is claimed and before any work, e.g. to grant access. */
  onReserved?: (app: AppView) => void;
}

export async function startCreate(
  d: OperationDeps,
  who: Requester,
  name: string,
  { template, empty = false, request, onReserved }: CreateOptions = {},
): Promise<JobView> {
  const app = await d.apps.reserve(name, who.actor, template, request);
  const id = app.template;
  onReserved?.(app);
  return d.jobs.start({ ...who, type: "create", app: name }, async (job) => {
    await d.apps.provision(name, who.actor, job, empty);
    const urls = d.apps.urls(name);
    return {
      name,
      status: "running",
      previewUrl: urls.preview,
      liveUrl: urls.live,
      next_step: empty
        ? `The app has no code yet. Read template_guide with template "${id}" and change the project to fit. Then call app_connect with app "${name}" for the git remote, and push.`
        : `Call app_connect with app "${name}" to get a clone command, then read AGENTS.md in the clone.`,
    };
  });
}

/** Pins `ref` to the commit it names now; a push while the job waits does not change what goes live. */
export async function startPromote(
  d: OperationDeps,
  who: Requester,
  app: string,
  ref?: string,
): Promise<{ job: JobView; commit: string }> {
  const commit = await d.releases.resolve(app, ref);
  const job = d.jobs.start({ ...who, type: "promote", app }, async (ctx) => {
    const r = await d.releases.promote(app, who.actor, commit, ctx);
    if (r.ok) return { ok: true, liveUrl: d.apps.urls(app).live, promotion: promotionOut(r.promotion) };
    throw new JobFailure(r.error ?? "promote failed", {
      result: { ok: false, failedAt: r.failedAt, promotion: promotionOut(r.promotion) },
      logTail: r.promotion.logTail,
    });
  });
  return { job, commit };
}

export function startRollback(d: OperationDeps, who: Requester, app: string, promotionId?: number): JobView {
  requireRunning(d, app);
  return d.jobs.start({ ...who, type: "rollback", app }, async () => {
    const live = await d.releases.rollback(app, who.actor, promotionId);
    return { ok: true, liveUrl: d.apps.urls(app).live, live: promotionOut(live) };
  });
}

export function startBackup(d: OperationDeps, who: Requester, app: string): JobView {
  d.backups.requireData(app);
  return d.jobs.start({ ...who, type: "backup", app }, async () => {
    const b = await d.backups.create(app, who.actor);
    return { ok: true, backup: { name: b.name, createdAt: b.createdAt?.toISOString() ?? null } };
  });
}

export function startRestore(d: OperationDeps, who: Requester, app: string, backup: string): JobView {
  requireRunning(d, app);
  return d.jobs.start({ ...who, type: "restore", app }, async () => {
    await d.backups.restore(app, backup, who.actor);
    return { ok: true, backup: { name: backup } };
  });
}

/** Owner only (UI), because it replaces data. */
export async function startCopyData(d: OperationDeps, who: Requester, app: string): Promise<JobView> {
  await d.backups.requireSplitData(app);
  return d.jobs.start({ ...who, type: "copy-data", app }, async () => {
    await d.backups.copyToPreview(app, who.actor);
    return { ok: true };
  });
}

/** Owner only (UI). */
export function startExport(d: OperationDeps, who: Requester, app: string, withData: boolean): JobView {
  d.exports.check(app, withData);
  if (d.jobs.active(app).some((j) => j.type === "export")) throw new AppError(409, `An export of "${app}" is already waiting or running.`);
  return d.jobs.start({ ...who, type: "export", app }, async (job) => {
    const { file, size } = await d.exports.create(app, who.actor, withData, job);
    return { ok: true, file, size };
  });
}

function requireRunning(d: OperationDeps, app: string): void {
  const view = d.apps.get(app);
  if (!view) throw new AppError(404, `No app named "${app}".`);
  if (view.status !== "running") throw notRunning(app, view.status);
}
