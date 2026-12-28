import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MountName } from "@toolchest/shared";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import type { PushHandler } from "../git/post-receive.js";
import { aborted, JobFailure, NO_JOB, type JobContext } from "../jobs/types.js";
import type { JobService } from "../jobs/service.js";
import { APP_LABEL, type ContainerRuntime } from "../runtime/types.js";
import { compareVersions, ensureImage, type Template, type TemplateRegistry } from "../templates/registry.js";
import type { BackupService } from "./backups.js";
import { appPaths, containerName, oldContainerName, type AppPaths } from "./paths.js";
import { AppError, type AppService, type AppView } from "./service.js";

const run = promisify(execFile);
/** What the containers write to, as far as the app has it. `build` is scratch space and empty between promotes. */
const DATA_DIRS = ["src", "pb_data", "live"] as const satisfies MountName[];

export interface DataStepApp {
  name: string;
  paths: AppPaths;
}

/**
 * A change to an app's files that a template version needs, run while no
 * container is running. `up` may only add files or directories beside the
 * existing data, never move or delete it. `down` must be safe to run twice,
 * and when there is nothing to undo.
 */
export interface DataStep {
  template: string;
  /** Runs when an app moves from an older version to this one or a newer one. */
  to: string;
  up(app: DataStepApp): Promise<void>;
  down(app: DataStepApp): Promise<void>;
}

const DATA_STEPS: DataStep[] = [];

/** Kept in the upgrade's job row, so a restarted manager knows how to finish or undo it. */
interface UpgradeInfo extends Record<string, unknown> {
  from: string;
  to: string;
  wasRunning: boolean;
}

export interface UpgradeServiceDeps {
  db: Db;
  dataDir: string;
  apps: AppService;
  backups: BackupService;
  jobs: JobService;
  pushes: PushHandler;
  runtime: ContainerRuntime;
  templates: TemplateRegistry;
  steps?: DataStep[];
  healthyTimeoutMs?: number;
  /** Tests stop here to act out a manager that dies at this point. */
  reached?: (point: "copied" | "renamed" | "stored") => Promise<void>;
}

/**
 * Moves an app to a new container from the current template image. The old
 * container and a copy of the app's files stay until the new version is
 * stored in the database, which is the point of no return: before it every
 * failure is undone, after it only the leftovers are removed. Runs as a job
 * under the app's lock (`jobs/operations.ts`).
 */
export class UpgradeService {
  /** Apps being worked on right now, so recovery and a new upgrade never meet. */
  private readonly busy = new Set<string>();

  constructor(private readonly d: UpgradeServiceDeps) {}

  /** Check that the app can be upgraded now, and to what. */
  check(name: string): { app: AppView; template: Template } {
    const app = this.d.apps.get(name);
    if (!app) throw new AppError(404, `No app named "${name}".`);
    if (app.status !== "running" && app.status !== "stopped") {
      throw new AppError(409, `App "${name}" is ${app.status}; only a running or stopped app can be upgraded.`);
    }
    if (!app.updateTo) throw new AppError(409, `App "${name}" already has the newest template version (${app.templateVersion}).`);
    return { app, template: this.d.templates.get(app.template) };
  }

  async upgrade(name: string, actor: string, job: JobContext = NO_JOB): Promise<{ from: string; to: string }> {
    const { app, template } = this.check(name);
    if (this.busy.has(name)) throw new AppError(409, `App "${name}" is still recovering from an earlier upgrade. Try again in a minute.`);
    const info: UpgradeInfo = { from: app.templateVersion, to: template.version, wasRunning: app.status === "running" };
    this.busy.add(name);
    try {
      try {
        await this.prepare(name, actor, template, info, job);
      } catch (err) {
        const reason = job.signal.aborted ? "Cancelled" : (err as Error).message.replace(/\.$/, "");
        throw new JobFailure(`${reason}. Nothing was changed.`);
      }
      job.note(info);
      this.d.apps.setStatus(name, "upgrading", null);
      try {
        await this.replace(name, template, info, job);
      } catch (err) {
        await this.failed(name, actor, info, job, err as Error);
      }
      await this.finish(name, info);
      audit(this.d.db, actor, "app.upgrade", name, { from: info.from, to: info.to });
      return { from: info.from, to: info.to };
    } finally {
      this.busy.delete(name);
      // Pushes were left alone meanwhile; apply the newest one now.
      this.d.pushes.onPush(name);
    }
  }

  /**
   * After a manager restart: finish or undo an upgrade that was cut short,
   * and remove what a finished one left behind. Returns what it did, or null
   * if there was nothing to do.
   */
  async recover(name: string): Promise<"finished" | "undone" | null> {
    const app = this.d.apps.get(name);
    if (!app || this.busy.has(name)) return null;
    const hasOld = (await this.own(oldContainerName(name), name)) !== null;
    if (app.status !== "upgrading" && !hasOld) return null;
    if (this.busy.has(name)) return null;
    this.busy.add(name);
    try {
      const info = this.d.jobs.latest(name, "upgrade")?.result as UpgradeInfo | null | undefined;
      const settled = app.status === "running" || app.status === "stopped";
      if (settled) {
        await this.removeLeftovers(name);
        return "finished";
      }
      const wasRunning = info?.wasRunning ?? true;
      if (info && info.to === app.templateVersion) {
        await this.removeLeftovers(name);
        await this.bringBack(name, wasRunning);
        audit(this.d.db, "system", "app.upgrade", name, { from: info.from, to: info.to, recovered: true });
        return "finished";
      }
      try {
        await this.undo(name, { from: app.templateVersion, to: info?.to ?? app.templateVersion, wasRunning });
      } catch (err) {
        this.stuck(name, err as Error);
        throw err;
      }
      audit(this.d.db, "system", "app.upgrade_failed", name, { error: "The manager restarted during this upgrade." });
      return "undone";
    } finally {
      this.busy.delete(name);
      this.d.pushes.onPush(name);
    }
  }

  /** Everything that can be done while the app still runs as it was. */
  private async prepare(name: string, actor: string, template: Template, info: UpgradeInfo, job: JobContext): Promise<void> {
    job.step("image");
    // A build cannot be stopped; on cancel, leave it to finish for the next time.
    const building = ensureImage(this.d.runtime, template);
    const cancel = aborted(job.signal);
    building.catch(() => {});
    await Promise.race([building, cancel.promise]).finally(cancel.dispose);
    job.signal.throwIfAborted();
    if (info.wasRunning && template.backend !== "none") {
      job.step("backup");
      await this.d.backups.create(name, actor);
    }
    // From an earlier upgrade that succeeded but could not tidy up.
    await this.removeLeftovers(name);
    job.signal.throwIfAborted();
  }

  private async replace(name: string, template: Template, info: UpgradeInfo, job: JobContext): Promise<void> {
    const paths = appPaths(this.d.dataDir, name);
    const cname = containerName(name);
    // A checkout that had already begun must not write into the copy.
    await this.d.pushes.settled(name);
    if (!(await this.own(cname, name))) throw new AppError(409, `The container for "${name}" is missing.`);

    job.step("copy");
    await this.d.runtime.stop(cname, 15);
    // Renamed only when complete, so a copy that exists can be trusted.
    const partial = `${copyDir(paths)}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    for (const key of DATA_DIRS) if (existsSync(paths[key])) await copyTree(paths[key], join(partial, key));
    renameSync(partial, copyDir(paths));
    job.signal.throwIfAborted();
    await this.d.reached?.("copied");

    job.step("container");
    await this.d.runtime.rename(cname, oldContainerName(name));
    await this.d.reached?.("renamed");
    for (const step of this.steps(template.id, info)) {
      job.signal.throwIfAborted();
      await step.up({ name, paths });
    }
    await this.d.apps.createContainer(name, template);
    await this.d.runtime.start(cname);

    job.step("first start");
    await this.d.apps.waitHealthy(name, this.d.healthyTimeoutMs, job.signal);
    if (!info.wasRunning) await this.d.runtime.stop(cname, 15);
    job.signal.throwIfAborted();
    this.d.apps.setTemplateVersion(name, info.to);
    await this.d.reached?.("stored");
  }

  /** The new version is stored: nothing in here may undo it any more. */
  private async finish(name: string, info: UpgradeInfo): Promise<void> {
    await this.removeLeftovers(name).catch((err: unknown) => {
      console.warn(`[upgrade] ${name}: could not remove the old container or copy; the next start will: ${(err as Error).message}`);
    });
    this.d.apps.setStatus(name, info.wasRunning ? "running" : "stopped", null);
    if (info.wasRunning) await this.d.apps.resync(name);
  }

  private async failed(name: string, actor: string, info: UpgradeInfo, job: JobContext, err: Error): Promise<never> {
    const reason = job.signal.aborted ? "Cancelled" : err.message.replace(/\.$/, "");
    // Only the new container's log helps; before the rename there is none.
    const replaced = await this.own(oldContainerName(name), name).catch(() => null);
    const logTail = replaced ? await this.d.apps.recentLogs(name) : null;
    job.step("undo");
    let outcome = `The app is back on ${info.from}.`;
    try {
      await this.undo(name, info);
    } catch (undoErr) {
      this.stuck(name, undoErr as Error);
      outcome = this.d.apps.get(name)?.statusDetail ?? "";
    }
    audit(this.d.db, actor, "app.upgrade_failed", name, { from: info.from, to: info.to, error: reason });
    throw new JobFailure(`${reason}. ${outcome}`, { result: info, logTail });
  }

  /**
   * Back to the old container and files. Can be repeated from the start at
   * any point: the copy is only read, and removed last.
   */
  private async undo(name: string, info: UpgradeInfo): Promise<void> {
    const paths = appPaths(this.d.dataDir, name);
    const cname = containerName(name);
    const old = oldContainerName(name);
    if (await this.own(old, name)) {
      const copy = copyDir(paths);
      if (!existsSync(copy)) throw new Error(`the copy of the app's files is missing (${copy})`);
      if (await this.own(cname, name)) await this.d.runtime.remove(cname);
      for (const step of this.steps(this.d.apps.get(name)!.template, info).reverse()) await step.down({ name, paths });
      for (const key of DATA_DIRS) {
        rmSync(paths[key], { recursive: true, force: true, maxRetries: 3 });
        // The copy is complete, so what it lacks the app did not have either.
        if (existsSync(join(copy, key))) await copyTree(join(copy, key), paths[key]);
      }
      // The copy may be older than the last push, if undoing had to wait for a restart.
      await this.d.pushes.checkoutCurrent(name);
      await this.d.runtime.rename(old, cname);
    }
    this.removeCopy(paths);
    await this.bringBack(name, info.wasRunning);
  }

  private async bringBack(name: string, running: boolean): Promise<void> {
    if (!running) await this.d.runtime.stop(containerName(name), 15);
    this.d.apps.setStatus(name, "stopped", null);
    if (!running) return;
    // If it does not start, the app says so (status `error`), as after any other start.
    await this.d.apps.start(name, "system").catch((err: unknown) => {
      console.error(`[upgrade] ${name} did not start again: ${(err as Error).message}`);
    });
  }

  /** The undo itself failed. `error` with the old container still there makes the next manager start try again. */
  private stuck(name: string, err: Error): void {
    this.d.apps.setStatus(
      name,
      "error",
      `An upgrade failed and could not be undone: ${err.message}. The old container (${oldContainerName(name)}) and a copy of the app's files are kept. Restart App Toolchest to try again.`,
    );
  }

  private async removeLeftovers(name: string): Promise<void> {
    const old = oldContainerName(name);
    if (await this.own(old, name)) await this.d.runtime.remove(old);
    this.removeCopy(appPaths(this.d.dataDir, name));
  }

  private removeCopy(paths: AppPaths): void {
    for (const dir of [copyDir(paths), `${copyDir(paths)}.partial`]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private steps(template: string, info: Pick<UpgradeInfo, "from" | "to">): DataStep[] {
    return (this.d.steps ?? DATA_STEPS)
      .filter((s) => s.template === template && compareVersions(s.to, info.from) > 0 && compareVersions(s.to, info.to) <= 0)
      .sort((a, b) => compareVersions(a.to, b.to));
  }

  /** The container if it exists. Throws if it is not this app's, before anything touches it. */
  private async own(container: string, app: string) {
    const info = await this.d.runtime.inspect(container);
    if (info && info.labels[APP_LABEL] !== app) {
      throw new AppError(409, `Container ${container} does not belong to app "${app}"; not touching it.`);
    }
    return info;
  }
}

function copyDir(paths: AppPaths): string {
  return join(paths.root, "upgrade-copy");
}

/** Copy a directory with modes, times and links; shares blocks where the file system can. `to` must not exist. */
async function copyTree(from: string, to: string): Promise<void> {
  await run("cp", ["-a", "--reflink=auto", "-T", "--", from, to]);
}
