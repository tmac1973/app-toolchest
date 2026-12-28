import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentFeatures, type ActivateMode, type Job, type StatusResponse } from "@toolchest/shared/agent-api";
import { servedCommit } from "./backends/live-swap.js";
import type { BackendDriver } from "./backends/types.js";
import type { AgentConfig } from "./config.js";
import { hashFile, readText, writeAtomic } from "./files.js";
import { JobFailed, JobQueue, type JobContext } from "./jobs.js";
import type { LogStore } from "./logs.js";
import { HttpError } from "./http-error.js";
import { ManagedProcess, processOptions } from "./supervisor.js";

const LOCK_HASH_FILE = ".tc-lock-hash";

/**
 * The agent: owns Vite, Caddy, the job queue and the on-disk layout of `/app`
 * (src, build, live). What stores the app's data is up to the backend driver.
 */
export class Agent {
  readonly jobs: JobQueue;
  readonly procs: Record<"vite" | "caddy", ManagedProcess>;
  private syncCommit: string | null = null;
  /** Set at the end of boot; until then an idle agent is not a ready one. */
  private booted = false;

  constructor(
    readonly config: AgentConfig,
    readonly logs: LogStore,
    readonly backend: BackendDriver,
  ) {
    this.jobs = new JobQueue(logs);
    const opts = processOptions(config, logs);
    this.procs = {
      vite: new ManagedProcess("vite", () => [config.npmBin, "run", "dev"], opts),
      caddy: new ManagedProcess("caddy", () => [config.caddyBin, "run", "--config", config.caddyConfig, "--adapter", "caddyfile"], opts),
    };
  }

  processes(): ManagedProcess[] {
    return [...this.backend.processes(), this.procs.vite, this.procs.caddy];
  }

  /** Boot order: backend, Caddy, then an initial sync job (installs deps and starts Vite) if there is code. */
  async boot(): Promise<void> {
    const c = this.config;
    await mkdir(join(c.liveDir, "releases"), { recursive: true });
    await this.backend.boot();
    this.procs.caddy.start();

    if ((await readText(join(c.srcDir, "package.json"))) !== null) {
      this.enqueueSync(null);
    } else {
      this.logs.append("agent", "stdout", "no package.json in src yet; vite waits for the first sync");
    }
    this.booted = true;
  }

  async shutdown(): Promise<void> {
    this.jobs.cancelAll();
    await Promise.all([this.backend.shutdown(), this.procs.vite.stop(), this.procs.caddy.stop()]);
  }

  async status(): Promise<StatusResponse> {
    const processes = this.processes().map((p) => p.status());
    const up = this.booted && processes.every((p) => !p.wanted || p.state === "running");
    return {
      processes,
      ready: up && (await this.backend.ready()),
      currentJob: this.jobs.currentJob(),
      lastJob: this.jobs.lastJob(),
      syncCommit: this.syncCommit,
      liveCommit: await servedCommit(this.config.liveDir),
      features: [...agentFeatures],
    };
  }

  async restart(which: string): Promise<void> {
    const backend = this.backend.processes().map((p) => p.name);
    const names = which === "all" ? [...backend, "caddy", "vite"] : [which];
    for (const name of names) {
      if (backend.includes(name)) await this.backend.restart(name);
      else if (name === "vite" || name === "caddy") await this.procs[name].restart();
      else throw new HttpError(400, `process: no process "${name}"; there are ${[...backend, "vite", "caddy"].join(", ")}`);
    }
  }

  // ---- jobs ----

  enqueueSync(commit: string | null): Job {
    return this.jobs.enqueue("sync", (ctx) => this.sync(ctx, commit));
  }

  enqueueBuild(commit: string, keep?: number, activate = true): Job {
    return this.jobs.enqueue("build", (ctx) => this.build(ctx, commit, keep, activate));
  }

  enqueueActivate(commit: string, keep?: number, mode: ActivateMode = "promote"): Job {
    return this.jobs.enqueue("activate", (ctx) => this.activate(ctx, commit, keep, mode));
  }

  enqueueBackup(reason: "promote" | "manual"): Job {
    return this.jobs.enqueue("backup", async (ctx) => ({ name: await this.backend.backup(ctx, reason) }));
  }

  enqueueRestore(name: string): Job {
    return this.jobs.enqueue("restore", async (ctx) => {
      await this.backend.restore(ctx, name);
      return { name };
    });
  }

  enqueueCopyData(): Job {
    return this.jobs.enqueue("copy-data", (ctx) => this.backend.copyLiveToPreview(ctx));
  }

  /**
   * After a checkout into src: install deps if the lockfile changed, update
   * the backend if its code changed, and make sure Vite is running.
   */
  private async sync(ctx: JobContext, commit: string | null): Promise<Record<string, unknown>> {
    const src = this.config.srcDir;
    if ((await readText(join(src, "package.json"))) === null) {
      ctx.log("no package.json; nothing to install");
      this.syncCommit = commit;
      return { installed: false };
    }

    const installed = await this.installIfNeeded(ctx, src);

    const backend = await this.backend.afterSync(ctx);

    if (installed && this.procs.vite.isRunning) {
      ctx.log("dependencies changed; restarting vite");
      await this.procs.vite.restart();
    } else if (!this.procs.vite.isRunning) {
      ctx.log("starting vite");
      this.procs.vite.start();
    }

    this.syncCommit = commit;
    return { installed, ...backend };
  }

  /** `npm ci` when node_modules is missing or the lockfile hash changed. Returns true if it ran. */
  private async installIfNeeded(ctx: JobContext, dir: string): Promise<boolean> {
    const lockHash = await hashFile(join(dir, "package-lock.json"));
    const stored = await readText(join(dir, "node_modules", LOCK_HASH_FILE));
    if (lockHash !== null && stored === lockHash) {
      ctx.log("package-lock.json unchanged; skipping install");
      return false;
    }
    const argv = lockHash === null ? [this.config.npmBin, "install"] : [this.config.npmBin, "ci"];
    await ctx.run(argv, dir, "dependency install");
    if (lockHash !== null) {
      await mkdir(join(dir, "node_modules"), { recursive: true });
      await writeAtomic(join(dir, "node_modules", LOCK_HASH_FILE), lockHash);
    }
    return true;
  }

  /**
   * Build `build/<sha>` into `live/releases/<sha>` and, unless `activate` is
   * false, make it the live release. Cancelling works up to the switch.
   */
  private async build(
    ctx: JobContext,
    commit: string,
    keep: number | undefined,
    activate: boolean,
  ): Promise<Record<string, unknown>> {
    const dir = join(this.config.buildDir, commit);
    if ((await readText(join(dir, "package.json"))) === null) {
      throw new JobFailed(`build directory ${dir} has no package.json; the manager must check the commit out first`);
    }
    await ctx.run([this.config.npmBin, "ci"], dir, "dependency install");
    await ctx.run([this.config.npmBin, "run", "build"], dir, "npm run build");
    const dist = join(dir, "dist");
    if (!(await isDir(dist))) throw new JobFailed("npm run build succeeded but produced no dist/ directory");

    const releases = join(this.config.liveDir, "releases");
    await mkdir(releases, { recursive: true });
    // build/ and live/ are separate mounts: copy into live/, then rename inside it.
    const tmp = join(releases, `.tmp-${commit}`);
    ctx.checkpoint();
    try {
      await rm(tmp, { recursive: true, force: true });
      await cp(dist, tmp, { recursive: true });
      ctx.checkpoint();
      await this.backend.packageRelease(ctx, commit, dir);
      await rm(join(releases, commit), { recursive: true, force: true });
      await rename(tmp, join(releases, commit));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    ctx.checkpoint();
    if (!activate) {
      ctx.log(`release ${commit} is ready`);
      return { commit, pruned: [] };
    }
    return this.goLive(ctx, commit, keep, "promote");
  }

  /** Switch live to a release, then prune older ones if `keep` is given. */
  private async goLive(ctx: JobContext, commit: string, keep: number | undefined, mode: ActivateMode): Promise<Record<string, unknown>> {
    await this.backend.activate(ctx, commit, mode);
    ctx.log(`live now serves ${commit}`);
    return { commit, pruned: keep ? await this.prune(ctx, keep, commit) : [] };
  }

  /** Delete all but the `keep` newest releases (never the current one). */
  private async prune(ctx: JobContext, keep: number, current: string): Promise<string[]> {
    const releases = join(this.config.liveDir, "releases");
    const names = (await readdir(releases)).filter((n) => !n.startsWith("."));
    const withTime = await Promise.all(
      names.map(async (n) => ({ n, t: (await stat(join(releases, n))).mtimeMs })),
    );
    withTime.sort((a, b) => b.t - a.t);
    const keepSet = new Set(withTime.slice(0, keep).map((x) => x.n));
    keepSet.add(current);
    const pruned: string[] = [];
    for (const { n } of withTime) {
      if (keepSet.has(n)) continue;
      await rm(join(releases, n), { recursive: true, force: true });
      await this.backend.dropRelease(n);
      pruned.push(n);
    }
    if (pruned.length > 0) ctx.log(`pruned ${pruned.length} old release(s)`);
    return pruned;
  }

  private async activate(
    ctx: JobContext,
    commit: string,
    keep: number | undefined,
    mode: ActivateMode,
  ): Promise<Record<string, unknown>> {
    const release = join(this.config.liveDir, "releases", commit);
    if (!(await isDir(release))) throw new JobFailed(`release ${commit} does not exist (it may have been pruned)`);
    ctx.checkpoint();
    return this.goLive(ctx, commit, keep, mode);
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
