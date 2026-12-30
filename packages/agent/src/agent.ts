import { setTimeout as sleep } from "node:timers/promises";
import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentFeatures, type ActivateMode, type Job, type StatusResponse } from "@toolchest/shared/agent-api";
import type { TemplateManifest } from "@toolchest/shared/template";
import { servedCommit } from "./backends/live-swap.js";
import { answersOutside, contractProblems, viteServerHint } from "./contract.js";
import type { BackendDriver } from "./backends/types.js";
import type { AgentConfig } from "./config.js";
import { hashPackages, readText, writeAtomic } from "./files.js";
import { JobFailed, JobQueue, type JobContext } from "./jobs.js";
import type { LogStore } from "./logs.js";
import { HttpError } from "./http-error.js";
import { ManagedProcess, processOptions } from "./supervisor.js";

/** What the packages in node_modules were installed from (`hashPackages`). Agents before 2.2.1 and 1.1.1 wrote only the lockfile's part. */
const LOCK_HASH_FILE = ".tc-lock-hash";
const VITE_LOG_LINES = 20;

/**
 * The agent: owns Vite, Caddy, the job queue and the on-disk layout of `/app`
 * (src, build, live). What stores the app's data is up to the backend driver.
 */
export class Agent {
  readonly jobs: JobQueue;
  readonly procs: Record<"vite" | "caddy", ManagedProcess>;
  private syncCommit: string | null = null;
  /** Whether the last sync reached Vite from outside. If not, the next one starts it afresh. */
  private viteAnswered = false;
  /** Set at the end of boot; until then an idle agent is not a ready one. */
  private booted = false;

  constructor(
    readonly config: AgentConfig,
    readonly logs: LogStore,
    readonly backend: BackendDriver,
    private readonly template: Pick<TemplateManifest, "contract" | "ports">,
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
      this.logs.append("agent", "stdout", "no package.json in src yet; waiting for the first push");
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

  /** Vite stays stopped while the code does not fit the template: `npm run dev` could not work. */
  async restart(which: string): Promise<void> {
    const backend = this.backend.processes().map((p) => p.name);
    const names = which === "all" ? [...backend, "caddy", "vite"] : [which];
    for (const name of names) {
      if (backend.includes(name)) await this.backend.restart(name);
      else if (name === "caddy") await this.procs.caddy.restart();
      else if (name === "vite") {
        const problems = await contractProblems(this.config.srcDir, this.template.contract);
        if (problems.length === 0) await this.procs.vite.restart();
        else if (which === "vite") throw new HttpError(409, `vite cannot run yet: ${problems.join("; ")}`);
      }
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
   * After a checkout into src: check that the code fits the template, install
   * deps if the lockfile changed, update the backend if its code changed, and
   * make sure Vite runs and can be reached.
   */
  private async sync(ctx: JobContext, commit: string | null): Promise<Record<string, unknown>> {
    const src = this.config.srcDir;
    const problems = await contractProblems(src, this.template.contract);
    if (problems.length > 0) {
      for (const p of problems) ctx.log(p, "stderr");
      throw new JobFailed(`the repository does not fit this app's template: ${problems.join("; ")}. The tool template_guide explains what it needs.`);
    }

    const installed = await this.installIfNeeded(ctx, src, commit !== null);

    const backend = await this.backend.afterSync(ctx);

    if (this.procs.vite.isRunning && (installed || !this.viteAnswered)) {
      ctx.log(installed ? "dependencies changed; restarting vite" : "restarting vite");
      await this.procs.vite.restart();
    } else if (!this.procs.vite.isRunning) {
      ctx.log("starting vite");
      this.procs.vite.start();
    }
    await this.waitForVite(ctx);

    this.syncCommit = commit;
    return { installed, ...backend };
  }

  private async waitForVite(ctx: JobContext): Promise<void> {
    const { preview } = this.template.ports;
    const { viteTimeoutMs } = this.config;
    const { vite } = this.procs;
    const { restarts } = vite.status();
    const since = Date.now() - 1;
    const deadline = since + viteTimeoutMs;
    this.viteAnswered = false;
    let error = `the preview does not answer on port ${preview} after ${viteTimeoutMs / 1000} s. ${viteServerHint(preview)}`;
    while (Date.now() < deadline) {
      ctx.checkpoint();
      if (await answersOutside(preview)) {
        this.viteAnswered = true;
        return;
      }
      const now = vite.status();
      if (now.state === "crashed" || now.restarts !== restarts) {
        error = `npm run dev exited instead of serving the preview. If its output does not say why: ${viteServerHint(preview)}`;
        break;
      }
      await sleep(200);
    }
    for (const l of this.logs.query({ source: "vite", since, tail: VITE_LOG_LINES })) ctx.log(`vite: ${l.text}`, l.stream);
    throw new JobFailed(error);
  }

  /**
   * `npm ci` when node_modules is missing, or the lockfile or the packages
   * package.json asks for changed. Returns true if it ran. The second is for
   * npm to refuse a package.json its lockfile doesn't match, as a promote
   * would. Only a push is held to that: a container that starts with packages
   * from the same lockfile serves its preview.
   */
  private async installIfNeeded(ctx: JobContext, dir: string, pushed: boolean): Promise<boolean> {
    const hashes = await hashPackages(dir);
    const stored = await readText(join(dir, "node_modules", LOCK_HASH_FILE));
    const same = pushed ? stored === hashes?.all : stored?.split(" ")[0] === hashes?.lock;
    if (hashes !== null && same) {
      ctx.log("packages unchanged; skipping install");
      return false;
    }
    const argv = hashes === null ? [this.config.npmBin, "install"] : [this.config.npmBin, "ci"];
    await ctx.run(argv, dir, "dependency install");
    if (hashes !== null) {
      await mkdir(join(dir, "node_modules"), { recursive: true });
      await writeAtomic(join(dir, "node_modules", LOCK_HASH_FILE), hashes.all);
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
