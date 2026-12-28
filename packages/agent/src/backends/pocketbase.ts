import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DataTarget, RecordsQuery, type ActivateMode } from "@toolchest/shared/agent-api";
import { num, type AgentConfig } from "../config.js";
import { hashTrees } from "../files.js";
import { HttpError, parse } from "../http-error.js";
import { JobFailed, type JobContext } from "../jobs.js";
import type { LogStore } from "../logs.js";
import { runCommand } from "../run.js";
import { ManagedProcess, processOptions } from "../supervisor.js";
import { clearDir, LiveSwap, moveEntries, servedCommit } from "./live-swap.js";
import { PocketBaseClient } from "./pocketbase-client.js";
import { migrationStatus, recordApplied } from "./pocketbase-migrations.js";
import { backupName, type BackendDriver } from "./types.js";

/** Where PocketBase keeps its backups, inside its data directory. */
const BACKUPS = "backups";
const COPY_REASON = "copy-to-preview";
const CODE_DIRS = ["pb_migrations", "pb_hooks"];
const FAILURE_LOG_LINES = 40;

interface Side {
  data: string;
  /** host:port it listens on (container-internal). */
  http: string;
}

export interface PocketBaseConfig {
  preview: Side;
  live: Side;
  superuserEmail: string | undefined;
  superuserPassword: string | undefined;
  /** Tests point this at a fake script. */
  bin: string;
  /** How long to wait for it to answer /api/health after a start. */
  readyTimeoutMs: number;
  /** The same during a promote or rollback, where a migration may have much live data to change. */
  activateTimeoutMs: number;
}

export function loadPocketBaseConfig(env: NodeJS.ProcessEnv): PocketBaseConfig {
  const readyTimeoutMs = num(env, "TC_PB_READY_TIMEOUT_MS", 60_000);
  return {
    // Apps have the preview port in their vite.config.ts, and the image's Caddyfile has the live one.
    preview: { data: env.TC_PB_PREVIEW_DATA ?? "/app/pb_data_preview", http: env.TC_PB_PREVIEW_HTTP ?? "127.0.0.1:8090" },
    live: { data: env.TC_PB_DATA ?? "/app/pb_data", http: env.TC_PB_LIVE_HTTP ?? "127.0.0.1:8091" },
    superuserEmail: env.TC_PB_SUPERUSER_EMAIL || undefined,
    superuserPassword: env.TC_PB_SUPERUSER_PASSWORD || undefined,
    bin: env.TC_PB_BIN ?? "pocketbase",
    readyTimeoutMs,
    activateTimeoutMs: readyTimeoutMs * 5,
  };
}

/** One PocketBase process on its own data. It applies pending migrations whenever it starts. */
class Instance {
  readonly api: PocketBaseClient;
  readonly proc: ManagedProcess;
  /** Set while a job works on its data; nobody may start it then. */
  busy: string | null = null;

  constructor(
    readonly name: string,
    readonly side: Side,
    /** Directory with pb_migrations and pb_hooks. */
    public code: string,
    private readonly pb: PocketBaseConfig,
    config: AgentConfig,
    private readonly logs: LogStore,
    flags: string[] = [],
  ) {
    this.api = new PocketBaseClient(`http://${side.http}`, pb.superuserEmail, pb.superuserPassword);
    const argv = () => [
      pb.bin,
      "serve",
      "--dir",
      side.data,
      "--migrationsDir",
      join(this.code, "pb_migrations"),
      "--hooksDir",
      join(this.code, "pb_hooks"),
      "--http",
      side.http,
      ...flags,
    ];
    this.proc = new ManagedProcess(name, argv, processOptions(config, logs));
  }

  async upsertSuperuser(cwd: string): Promise<void> {
    const { bin, superuserEmail, superuserPassword } = this.pb;
    await mkdir(this.side.data, { recursive: true });
    if (!superuserEmail || !superuserPassword) return;
    const { exitCode } = await runCommand([bin, "superuser", "upsert", superuserEmail, superuserPassword, "--dir", this.side.data], {
      cwd,
      onLine: (s, l) => this.logs.append(this.name, s, l),
    });
    if (exitCode !== 0) this.logs.append("agent", "stderr", `${this.name}: superuser upsert failed (exit ${exitCode})`);
  }

  /** Start, wait until healthy, then record applied migrations. On failure its own output goes to the job's log. */
  async start(ctx: JobContext | null, timeoutMs = this.pb.readyTimeoutMs): Promise<void> {
    const since = Date.now();
    this.proc.start();
    try {
      await this.waitHealthy(ctx, timeoutMs);
    } catch (err) {
      if (err instanceof JobFailed) {
        const lines = this.logs.query({ source: this.name, since: since - 1, tail: FAILURE_LOG_LINES });
        for (const l of lines) ctx?.log(`${this.name}: ${l.text}`, l.stream);
      }
      throw err;
    }
    await recordApplied(this.code, this.side.data);
  }

  /** Stops waiting at once if the process exits: the next attempt would end the same way. */
  async waitHealthy(ctx: JobContext | null, timeoutMs: number): Promise<void> {
    const { restarts } = this.proc.status();
    const deadline = Date.now() + timeoutMs;
    const hint = `check the ${this.name} logs (a bad migration is the usual cause)`;
    while (Date.now() < deadline) {
      ctx?.checkpoint();
      const now = this.proc.status();
      if (now.state === "crashed" || now.restarts !== restarts) {
        throw new JobFailed(`PocketBase did not become healthy: it exited while starting; ${hint}`);
      }
      if (await this.api.healthy()) return;
      await sleep(200);
    }
    throw new JobFailed(`PocketBase did not become healthy within ${timeoutMs} ms; ${hint}`);
  }

  /** Run `body` with nobody else allowed to restart this process. */
  async exclusively<T>(what: string, body: () => Promise<T>): Promise<T> {
    this.busy = what;
    try {
      return await body();
    } finally {
      this.busy = null;
    }
  }
}

/**
 * Two PocketBases. Preview runs the migrations and hooks in src. Live runs
 * those of the promoted release, so a push cannot change live data.
 */
export class PocketBaseDriver implements BackendDriver {
  private readonly preview: Instance;
  private readonly live: Instance;
  private readonly swap: LiveSwap;
  /** Hash of preview's pb_migrations + pb_hooks when it last started. */
  private treeHash: string | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly pb: PocketBaseConfig,
    private readonly logs: LogStore,
  ) {
    this.preview = new Instance("pocketbase-preview", pb.preview, config.srcDir, pb, config, logs);
    // Edits in live's admin UI must not write files into a release.
    this.live = new Instance("pocketbase-live", pb.live, this.release(null), pb, config, logs, ["--automigrate=false", "--hooksWatch=false"]);
    this.swap = new LiveSwap({
      liveDir: config.liveDir,
      dataDir: pb.live.data,
      keep: [BACKUPS],
      stop: () => this.live.proc.stop(),
      start: (commit, ctx) => this.startLive(commit, ctx, pb.activateTimeoutMs),
    });
  }

  processes(): ManagedProcess[] {
    return [this.preview.proc, this.live.proc];
  }

  async boot(): Promise<void> {
    await Promise.all([this.bootPreview(), this.bootLive()]);
  }

  private async bootPreview(): Promise<void> {
    await this.preview.upsertSuperuser(this.config.srcDir);
    await this.keepBooting(() => this.startPreview(null));
  }

  private async bootLive(): Promise<void> {
    await mkdir(this.release(null), { recursive: true });
    await mkdir(this.pb.live.data, { recursive: true });
    await this.keepBooting(async () => {
      if (await this.swap.recover()) {
        this.logs.append("agent", "stderr", "the last promote was cut short; live is back on the release and data from before it");
      }
      await this.live.upsertSuperuser(this.config.srcDir);
      const backups = join(this.pb.live.data, BACKUPS);
      for (const f of existsSync(backups) ? await readdir(backups) : []) {
        if (f.startsWith(`${COPY_REASON}-`)) await rm(join(backups, f), { force: true });
      }
      await this.startLive(await servedCommit(this.config.liveDir), null);
    });
  }

  /**
   * The supervisor keeps retrying PocketBase, and the manager needs the
   * control API up to read the logs and see why it does not start.
   */
  private async keepBooting(start: () => Promise<void>): Promise<void> {
    try {
      await start();
    } catch (err) {
      this.logs.append("agent", "stderr", (err as Error).message);
    }
  }

  async afterSync(ctx: JobContext): Promise<Record<string, unknown>> {
    if ((await this.hashSource()) === this.treeHash) return { pocketbaseRestarted: false };
    ctx.log("pb_migrations or pb_hooks changed; restarting the preview's PocketBase");
    await this.preview.proc.stop();
    await this.startPreview(ctx);
    return { pocketbaseRestarted: true };
  }

  async ready(): Promise<boolean> {
    return (await Promise.all([this.preview.api.healthy(), this.live.api.healthy()])).every(Boolean);
  }

  async restart(process: string): Promise<void> {
    const instance = process === this.live.name ? this.live : this.preview;
    if (instance.busy) throw new HttpError(409, `${process} cannot be restarted during a ${instance.busy}`);
    if (instance === this.live) {
      await this.live.proc.stop();
      await this.startLive(await servedCommit(this.config.liveDir), null);
    } else {
      await this.preview.proc.stop();
      await this.startPreview(null);
    }
  }

  // ---- releases ----

  async packageRelease(commit: string, dir: string): Promise<void> {
    const release = this.release(commit);
    await rm(release, { recursive: true, force: true });
    await mkdir(release, { recursive: true });
    for (const d of CODE_DIRS) {
      if (existsSync(join(dir, d))) await cp(join(dir, d), join(release, d), { recursive: true });
    }
  }

  async dropRelease(commit: string): Promise<void> {
    await rm(this.release(commit), { recursive: true, force: true });
  }

  activate(ctx: JobContext, commit: string, mode: ActivateMode): Promise<void> {
    return this.live.exclusively(mode, () => this.swap.activate(ctx, commit, mode));
  }

  // ---- data ----

  async backup(ctx: JobContext, reason: string): Promise<string> {
    const name = backupName(reason, "zip");
    ctx.log(`creating PocketBase backup ${name}`);
    await this.live.api.createBackup(name);
    return name;
  }

  listBackups() {
    return this.live.api.listBackups();
  }

  async restore(ctx: JobContext, name: string): Promise<void> {
    await this.live.exclusively("restore", async () => {
      ctx.log(`restoring PocketBase backup ${name}`);
      const askedAt = Date.now();
      await this.live.api.restoreBackup(name);
      await this.waitForRestart(askedAt);
      await this.live.waitHealthy(null, this.pb.readyTimeoutMs);
      await recordApplied(this.live.code, this.pb.live.data);
      ctx.log("PocketBase is back up");
    });
  }

  async copyLiveToPreview(ctx: JobContext): Promise<void> {
    const name = backupName(COPY_REASON, "zip");
    const archive = join(this.pb.live.data, BACKUPS, name);
    const data = this.pb.preview.data;
    const incoming = join(data, ".incoming");
    await this.preview.exclusively("copy", async () => {
      try {
        ctx.log("taking a copy of the live data");
        await this.live.api.createBackup(name);
        // Unpacked beside the old data, so a full disk leaves preview as it was.
        await rm(incoming, { recursive: true, force: true });
        await ctx.run(["unzip", "-q", archive, "-d", incoming], "/", "unpacking the copy");
        ctx.log("replacing the preview data");
        await this.preview.proc.stop();
        await clearDir(data, [BACKUPS, ".incoming"]);
        await moveEntries(incoming, data);
      } finally {
        await rm(incoming, { recursive: true, force: true });
        await rm(archive, { force: true });
        if (!this.preview.proc.status().wanted) await this.startPreview(ctx);
      }
    });
  }

  read(path: string, query: Record<string, string>): Promise<unknown> | undefined {
    if (!path.startsWith("/pb/")) return undefined;
    const target = parse(DataTarget.default("preview"), query.target);
    const { api, code, side } = target === "live" ? this.live : this.preview;
    switch (path) {
      case "/pb/collections":
        return api.listCollections();
      case "/pb/records":
        return api.listRecords(parse(RecordsQuery, query));
      case "/pb/migrations":
        return migrationStatus(code, side.data);
      default:
        return undefined;
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.processes().map((p) => p.stop()));
  }

  /** The migrations and hooks of a release. Outside `releases/`, so Caddy can never serve them. */
  private release(commit: string | null): string {
    return join(this.config.liveDir, "backend", commit ?? ".none");
  }

  private hashSource(): Promise<string> {
    return hashTrees(CODE_DIRS.map((d) => join(this.config.srcDir, d)));
  }

  private async startPreview(ctx: JobContext | null): Promise<void> {
    const treeHash = await this.hashSource();
    await this.preview.start(ctx);
    this.treeHash = treeHash;
  }

  private async startLive(commit: string | null, ctx: JobContext | null, timeoutMs?: number): Promise<void> {
    this.live.code = this.release(commit);
    await this.live.start(ctx, timeoutMs);
  }

  /**
   * PocketBase accepts a restore, unpacks the backup and then replaces its own
   * process: same pid, and /api/health may never miss a beat. The line it
   * prints at every start is the only sign that the data was replaced. A
   * damaged backup is accepted too, but then no restart follows.
   */
  private async waitForRestart(since: number): Promise<void> {
    const deadline = Date.now() + this.pb.readyTimeoutMs;
    while (Date.now() < deadline) {
      const lines = this.logs.query({ source: this.live.name, since: since - 1 });
      if (lines.some((l) => l.text.includes("Server started at"))) return;
      await sleep(100);
    }
    throw new JobFailed(
      `PocketBase did not restart within ${this.pb.readyTimeoutMs} ms of the restore; the backup may be damaged, or too large to unpack in that time`,
    );
  }
}
