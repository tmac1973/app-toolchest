import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agentFeatures, type Job, type ProcessName, type StatusResponse } from "@toolchest/shared/agent-api";
import { processCommands, type AgentConfig } from "./config.js";
import { hashFile, hashTrees, swapSymlink, symlinkTargetName, readText, writeAtomic } from "./files.js";
import { JobFailed, JobQueue, type JobContext } from "./jobs.js";
import type { LogStore } from "./logs.js";
import { recordApplied } from "./migrations.js";
import type { PocketBaseApi } from "./pocketbase.js";
import { runCommand } from "./run.js";
import { ManagedProcess } from "./supervisor.js";

const LOCK_HASH_FILE = ".tc-lock-hash";

/**
 * The agent: owns the supervised processes, the job queue and the
 * on-disk layout of `/app` (src, build, live, pb_data).
 */
export class Agent {
  readonly jobs: JobQueue;
  readonly procs: Record<ProcessName, ManagedProcess>;
  private syncCommit: string | null = null;
  /** Hash of pb_migrations + pb_hooks when PocketBase last started. */
  private pbTreeHash: string | null = null;

  constructor(
    readonly config: AgentConfig,
    readonly logs: LogStore,
    readonly pb: PocketBaseApi,
  ) {
    this.jobs = new JobQueue(logs);
    const cmds = processCommands(config);
    const procOpts = {
      cwd: config.srcDir,
      logs,
      backoffBaseMs: config.backoffBaseMs,
      backoffMaxMs: config.backoffMaxMs,
      killTimeoutMs: config.killTimeoutMs,
    };
    this.procs = {
      pocketbase: new ManagedProcess("pocketbase", cmds.pocketbase, procOpts),
      vite: new ManagedProcess("vite", cmds.vite, procOpts),
      caddy: new ManagedProcess("caddy", cmds.caddy, procOpts),
    };
  }

  /**
   * Boot order: superuser upsert → PocketBase (wait healthy) → Caddy →
   * initial sync job (installs deps and starts Vite) if there is code.
   */
  async boot(): Promise<void> {
    const c = this.config;
    await mkdir(join(c.liveDir, "releases"), { recursive: true });
    await mkdir(c.pbData, { recursive: true });

    if (c.pbSuperuserEmail && c.pbSuperuserPassword) {
      const { exitCode } = await runCommand(
        [c.pbBin, "superuser", "upsert", c.pbSuperuserEmail, c.pbSuperuserPassword, "--dir", c.pbData],
        { cwd: c.srcDir, onLine: (s, l) => this.logs.append("pocketbase", s, l) },
      );
      if (exitCode !== 0) this.logs.append("agent", "stderr", `superuser upsert failed (exit ${exitCode})`);
    }

    try {
      await this.startPocketBase();
    } catch (err) {
      // Keep booting: the supervisor keeps retrying PocketBase, and the
      // manager needs the control API up to read the logs and see why.
      this.logs.append("agent", "stderr", (err as Error).message);
    }
    this.procs.caddy.start();

    if ((await readText(join(c.srcDir, "package.json"))) !== null) {
      this.enqueueSync(null);
    } else {
      this.logs.append("agent", "stdout", "no package.json in src yet; vite waits for the first sync");
    }
  }

  async shutdown(): Promise<void> {
    this.jobs.cancelAll();
    await Promise.all(Object.values(this.procs).map((p) => p.stop()));
  }

  async status(): Promise<StatusResponse> {
    return {
      processes: Object.values(this.procs).map((p) => p.status()),
      currentJob: this.jobs.currentJob(),
      lastJob: this.jobs.lastJob(),
      syncCommit: this.syncCommit,
      liveCommit: await symlinkTargetName(join(this.config.liveDir, "current")),
      features: [...agentFeatures],
    };
  }

  async restart(which: ProcessName | "all"): Promise<void> {
    const names: ProcessName[] = which === "all" ? ["pocketbase", "caddy", "vite"] : [which];
    for (const name of names) {
      if (name === "pocketbase") await this.startPocketBase(true);
      else await this.procs[name].restart();
    }
  }

  // ---- jobs ----

  enqueueSync(commit: string | null): Job {
    return this.jobs.enqueue("sync", (ctx) => this.sync(ctx, commit));
  }

  enqueueBuild(commit: string, keep?: number, activate = true): Job {
    return this.jobs.enqueue("build", (ctx) => this.build(ctx, commit, keep, activate));
  }

  enqueueActivate(commit: string, keep?: number): Job {
    return this.jobs.enqueue("activate", (ctx) => this.activate(ctx, commit, keep));
  }

  enqueueBackup(reason: "promote" | "manual"): Job {
    return this.jobs.enqueue("backup", (ctx) => this.backup(ctx, reason));
  }

  enqueueRestore(name: string): Job {
    return this.jobs.enqueue("restore", (ctx) => this.restore(ctx, name));
  }

  /**
   * After a checkout into src: install deps if the lockfile changed, restart
   * PocketBase if migrations/hooks changed, and make sure Vite is running.
   */
  private async sync(ctx: JobContext, commit: string | null): Promise<Record<string, unknown>> {
    const src = this.config.srcDir;
    if ((await readText(join(src, "package.json"))) === null) {
      ctx.log("no package.json; nothing to install");
      this.syncCommit = commit;
      return { installed: false, pocketbaseRestarted: false };
    }

    const installed = await this.installIfNeeded(ctx, src);

    let pocketbaseRestarted = false;
    const treeHash = await hashTrees([join(src, "pb_migrations"), join(src, "pb_hooks")]);
    if (treeHash !== this.pbTreeHash) {
      ctx.log("pb_migrations or pb_hooks changed; restarting PocketBase");
      await this.startPocketBase(true);
      pocketbaseRestarted = true;
    }

    if (installed && this.procs.vite.isRunning) {
      ctx.log("dependencies changed; restarting vite");
      await this.procs.vite.restart();
    } else if (!this.procs.vite.isRunning) {
      ctx.log("starting vite");
      this.procs.vite.start();
    }

    this.syncCommit = commit;
    return { installed, pocketbaseRestarted };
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
    return this.goLive(ctx, commit, keep);
  }

  /** Point `current` at a release, then prune older ones if `keep` is given. */
  private async goLive(ctx: JobContext, commit: string, keep?: number): Promise<Record<string, unknown>> {
    await swapSymlink(join(this.config.liveDir, "current"), join("releases", commit));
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
      pruned.push(n);
    }
    if (pruned.length > 0) ctx.log(`pruned ${pruned.length} old release(s)`);
    return pruned;
  }

  private async activate(ctx: JobContext, commit: string, keep?: number): Promise<Record<string, unknown>> {
    const release = join(this.config.liveDir, "releases", commit);
    if (!(await isDir(release))) throw new JobFailed(`release ${commit} does not exist (it may have been pruned)`);
    ctx.checkpoint();
    return this.goLive(ctx, commit, keep);
  }

  private async backup(ctx: JobContext, reason: "promote" | "manual"): Promise<Record<string, unknown>> {
    const name = `${reason}-${timestamp()}.zip`;
    ctx.log(`creating PocketBase backup ${name}`);
    await this.pb.createBackup(name);
    return { name };
  }

  private async restore(ctx: JobContext, name: string): Promise<Record<string, unknown>> {
    ctx.log(`restoring PocketBase backup ${name}`);
    const askedAt = Date.now();
    await this.pb.restoreBackup(name);
    await this.waitForPocketBaseRestart(askedAt);
    await this.waitForPocketBase();
    await recordApplied(this.config.srcDir, this.config.pbData);
    ctx.log("PocketBase is back up");
    return { name };
  }

  // ---- PocketBase lifecycle ----

  /** (Re)start PocketBase, wait until healthy, then record applied migrations. */
  private async startPocketBase(restart = false): Promise<void> {
    const proc = this.procs.pocketbase;
    if (restart) await proc.stop();
    const treeHash = await hashTrees([
      join(this.config.srcDir, "pb_migrations"),
      join(this.config.srcDir, "pb_hooks"),
    ]);
    proc.start();
    await this.waitForPocketBase();
    this.pbTreeHash = treeHash;
    await recordApplied(this.config.srcDir, this.config.pbData);
  }

  /**
   * PocketBase accepts a restore, unpacks the backup and then replaces its own
   * process: same pid, and /api/health may never miss a beat. The line it
   * prints at every start is the only sign that the data was replaced. A
   * damaged backup is accepted too, but then no restart follows.
   */
  private async waitForPocketBaseRestart(since: number): Promise<void> {
    const deadline = Date.now() + this.config.pbReadyTimeoutMs;
    while (Date.now() < deadline) {
      const lines = this.logs.query({ source: "pocketbase", since: since - 1 });
      if (lines.some((l) => l.text.includes("Server started at"))) return;
      await sleep(100);
    }
    throw new JobFailed(
      `PocketBase did not restart within ${this.config.pbReadyTimeoutMs} ms of the restore; the backup may be damaged, or too large to unpack in that time`,
    );
  }

  private async waitForPocketBase(): Promise<void> {
    const deadline = Date.now() + this.config.pbReadyTimeoutMs;
    while (Date.now() < deadline) {
      if (await this.pb.healthy()) return;
      await sleep(200);
    }
    throw new JobFailed(
      `PocketBase did not become healthy within ${this.config.pbReadyTimeoutMs} ms; check the pocketbase logs (a bad migration is the usual cause)`,
    );
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** `20261130-185500-123` in UTC: valid in PocketBase backup names and sortable. */
function timestamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`
  );
}
