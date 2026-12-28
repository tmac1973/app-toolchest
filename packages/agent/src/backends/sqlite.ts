import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { backup as copyDatabase, DatabaseSync } from "node:sqlite";
import { BackupName, type ActivateMode, type BackupReason, type DbQueryRequest, type DbQueryResponse } from "@toolchest/shared/agent-api";
import type { z } from "zod";
import { num, type AgentConfig } from "../config.js";
import { hashFile, hashTrees } from "../files.js";
import { HttpError } from "../http-error.js";
import { JobFailed, type JobContext } from "../jobs.js";
import type { LogStore } from "../logs.js";
import { runCommand } from "../run.js";
import { processOptions, type ManagedProcess } from "../supervisor.js";
import { clearDir, copyEntries, LiveSwap, moveEntries, servedCommit } from "./live-swap.js";
import { ServerProcess } from "./server-process.js";
import { queryDatabase } from "./sqlite-query.js";
import { backupName, type BackendDriver } from "./types.js";

const DB = "app.db";
/** Names in a data directory that are the agent's, not the app's. */
const BACKUPS = "backups";
const INCOMING = ".incoming";
/** Inside `backups/`: what the next archive is made from. */
const STAGING = ".staging";
const EXTENSION = "tar.gz";
/** What the server runs on. It may not import anything else from the repository. */
const CODE_DIRS = ["server", "migrations"];
const CODE_FILES = ["package.json", "package-lock.json"];
const ENTRY = "server/index.ts";

interface Side {
  data: string;
  /** On 127.0.0.1, inside the container. */
  port: number;
}

export interface SqliteConfig {
  preview: Side;
  live: Side;
  nodeBin: string;
  /** How long to wait for a server to answer /api/health after a start. */
  readyTimeoutMs: number;
  /** The same during a promote or rollback, where a migration may have much live data to change. */
  activateTimeoutMs: number;
}

export function loadSqliteConfig(env: NodeJS.ProcessEnv): SqliteConfig {
  const readyTimeoutMs = num(env, "TC_SERVER_READY_TIMEOUT_MS", 60_000);
  return {
    // Apps have the preview port in their vite.config.ts, and the image's Caddyfile has the live one.
    preview: { data: env.TC_DATA_PREVIEW ?? "/app/data_preview", port: num(env, "TC_SERVER_PREVIEW_PORT", 8090) },
    live: { data: env.TC_DATA ?? "/app/data", port: num(env, "TC_SERVER_LIVE_PORT", 8091) },
    nodeBin: env.TC_NODE_BIN ?? "node",
    readyTimeoutMs,
    activateTimeoutMs: readyTimeoutMs * 5,
  };
}

/** The app's own server. */
class NodeServer extends ServerProcess {
  constructor(
    name: string,
    readonly side: Side,
    /** Directory with server/, migrations/ and node_modules/. */
    public code: string,
    mode: "development" | "production",
    private readonly nodeBin: string,
    readyTimeoutMs: number,
    config: AgentConfig,
    logs: LogStore,
  ) {
    // The agent's own settings, its token among them, are none of the app's business.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TC_")));
    super(name, "The server", logs, readyTimeoutMs, {
      ...processOptions(config, logs),
      cwd: () => this.code,
      env: { ...inherited, NODE_ENV: mode, PORT: String(side.port), DATA_DIR: side.data },
    });
  }

  protected argv(): string[] {
    return [this.nodeBin, ENTRY];
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.side.port}/api/health`, { signal: AbortSignal.timeout(2000) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }
}

/**
 * The app's own Node server, twice, each with its own data directory. Preview
 * runs the code in src. Live runs that of the promoted release, and does not
 * run before the first promote.
 */
export class SqliteDriver implements BackendDriver {
  private readonly preview: NodeServer;
  private readonly live: NodeServer;
  private readonly swap: LiveSwap;
  /** Hash of the code and dependencies preview last started on. */
  private codeHash: string | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly o: SqliteConfig,
    private readonly logs: LogStore,
  ) {
    const { nodeBin, readyTimeoutMs } = o;
    this.preview = new NodeServer("server-preview", o.preview, config.srcDir, "development", nodeBin, readyTimeoutMs, config, logs);
    this.live = new NodeServer("server-live", o.live, config.srcDir, "production", nodeBin, readyTimeoutMs, config, logs);
    this.swap = new LiveSwap({
      liveDir: config.liveDir,
      dataDir: o.live.data,
      keep: [BACKUPS, INCOMING],
      stop: () => this.live.proc.stop(),
      start: (commit, ctx) => this.startLive(commit, ctx, o.activateTimeoutMs),
    });
  }

  processes(): ManagedProcess[] {
    return [this.preview.proc, this.live.proc];
  }

  /** Starts live only: preview needs the dependencies that the first sync installs. */
  async boot(): Promise<void> {
    try {
      for (const { data } of [this.o.preview, this.o.live]) {
        await mkdir(data, { recursive: true });
        await rm(join(data, INCOMING), { recursive: true, force: true });
      }
      await rm(join(this.o.live.data, BACKUPS, STAGING), { recursive: true, force: true });
      if (await this.swap.recover()) {
        this.logs.append("agent", "stderr", "the last promote or restore was cut short; live is back on the release and data from before it");
      }
      await this.startLive(await servedCommit(this.config.liveDir), null);
    } catch (err) {
      // The manager needs the control API up to read the logs and see why.
      this.logs.append("agent", "stderr", (err as Error).message);
    }
  }

  async afterSync(ctx: JobContext): Promise<Record<string, unknown>> {
    if (this.preview.proc.isRunning && (await this.hashSource()) === this.codeHash) return { serverRestarted: false };
    ctx.log("starting the preview's server");
    await this.preview.proc.stop();
    await this.startPreview(ctx);
    return { serverRestarted: true };
  }

  /** Preview counts only once a sync has started it: an app without code has none. */
  async ready(): Promise<boolean> {
    const live = (await servedCommit(this.config.liveDir)) !== null;
    return (await Promise.all([!this.preview.proc.status().wanted || this.preview.healthy(), !live || this.live.healthy()])).every(Boolean);
  }

  /** Does nothing for live before the first promote, and for preview before there is code. */
  async restart(process: string): Promise<void> {
    const server = process === this.live.name ? this.live : this.preview;
    if (server.busy) throw new HttpError(409, `${process} cannot be restarted during a ${server.busy}`);
    await server.proc.stop();
    if (server === this.live) await this.startLive(await servedCommit(this.config.liveDir), null);
    else if (existsSync(join(this.config.srcDir, ENTRY))) await this.startPreview(null);
  }

  // ---- releases ----

  async packageRelease(ctx: JobContext, commit: string, dir: string): Promise<void> {
    const tmp = this.release(`.tmp-${commit}`);
    try {
      await rm(tmp, { recursive: true, force: true });
      await mkdir(tmp, { recursive: true });
      for (const name of [...CODE_DIRS, ...CODE_FILES]) {
        if (existsSync(join(dir, name))) await cp(join(dir, name), join(tmp, name), { recursive: true });
      }
      await ctx.run([this.config.npmBin, "ci", "--omit=dev"], tmp, "install of the server's dependencies");
      await rm(this.release(commit), { recursive: true, force: true });
      await rename(tmp, this.release(commit));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async dropRelease(commit: string): Promise<void> {
    await rm(this.release(commit), { recursive: true, force: true });
  }

  activate(ctx: JobContext, commit: string, mode: ActivateMode): Promise<void> {
    return this.live.exclusively(mode, () => this.swap.activate(ctx, commit, mode));
  }

  // ---- data ----

  async backup(ctx: JobContext, reason: z.infer<typeof BackupReason>): Promise<string> {
    const name = backupName(reason, EXTENSION);
    const dir = join(this.o.live.data, BACKUPS);
    const staging = join(dir, STAGING);
    const files = join(staging, "files");
    ctx.log(`creating backup ${name}`);
    try {
      await rm(staging, { recursive: true, force: true });
      await this.snapshot(this.o.live.data, files);
      ctx.checkpoint();
      await ctx.run(["tar", "-czf", join(staging, name), "-C", files, "."], "/", "packing the backup");
      await rename(join(staging, name), join(dir, name));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return name;
  }

  async listBackups() {
    const dir = join(this.o.live.data, BACKUPS);
    const names = existsSync(dir) ? await readdir(dir) : [];
    const own = names.filter((n) => n.endsWith(`.${EXTENSION}`) && BackupName.safeParse(n).success);
    return Promise.all(
      own.map(async (key) => {
        const s = await stat(join(dir, key));
        return { key, size: s.size, modified: s.mtime.toISOString() };
      }),
    );
  }

  async restore(ctx: JobContext, name: string): Promise<void> {
    const { data } = this.o.live;
    const archive = join(data, BACKUPS, name);
    const incoming = join(data, INCOMING);
    if (!existsSync(archive)) throw new JobFailed(`there is no backup named ${name}`);
    await this.live.exclusively("restore", async () => {
      try {
        // Unpacked and checked beside the current data, before live stops.
        await rm(incoming, { recursive: true, force: true });
        await mkdir(incoming);
        const outside = entryOutside(await listArchive(archive));
        if (outside !== null) throw new JobFailed(`refusing ${name}: its entry ${outside} is outside the data directory`);
        await ctx.run(["tar", "-xzf", archive, "-C", incoming, "--no-same-owner"], "/", "unpacking the backup");
        await this.swap.replaceData(ctx, () => this.useIncoming(data));
      } finally {
        await rm(incoming, { recursive: true, force: true });
      }
    });
  }

  async copyLiveToPreview(ctx: JobContext): Promise<void> {
    const { data } = this.o.preview;
    const incoming = join(data, INCOMING);
    await this.preview.exclusively("copy", async () => {
      try {
        ctx.log("taking a copy of the live data");
        await rm(incoming, { recursive: true, force: true });
        await this.snapshot(this.o.live.data, incoming);
        ctx.checkpoint();
        ctx.log("replacing the preview data");
        await this.preview.proc.stop();
        await this.useIncoming(data);
      } finally {
        await rm(incoming, { recursive: true, force: true });
        if (!this.preview.proc.status().wanted) await this.startPreview(ctx);
      }
    });
  }

  async query({ target, sql }: DbQueryRequest): Promise<DbQueryResponse> {
    const file = join(this.o[target].data, DB);
    if (!existsSync(file)) {
      throw new HttpError(404, `there is no ${target} database yet${target === "live" ? "; the first promote creates it" : ""}`);
    }
    return queryDatabase(file, sql);
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.processes().map((p) => p.stop()));
  }

  /** The server code of a release, with its dependencies. Outside `releases/`, so Caddy can never serve it. */
  private release(commit: string): string {
    return join(this.config.liveDir, "backend", commit);
  }

  /** A consistent copy of the app's files in `data`, taken while its server runs. */
  private async snapshot(data: string, to: string): Promise<void> {
    await copyEntries(data, to, [BACKUPS, INCOMING, DB, `${DB}-wal`, `${DB}-shm`, `${DB}-journal`]);
    if (!existsSync(join(data, DB))) return;
    const db = new DatabaseSync(join(data, DB), { readOnly: true });
    try {
      await copyDatabase(db, join(to, DB));
    } finally {
      db.close();
    }
  }

  private async useIncoming(data: string): Promise<void> {
    await clearDir(data, [BACKUPS, INCOMING]);
    await rm(join(data, INCOMING, BACKUPS), { recursive: true, force: true });
    await moveEntries(join(data, INCOMING), data);
  }

  private async hashSource(): Promise<string> {
    const at = (name: string) => join(this.config.srcDir, name);
    return [await hashTrees(CODE_DIRS.map(at)), ...(await Promise.all(CODE_FILES.map((f) => hashFile(at(f)))))].join();
  }

  private async startPreview(ctx: JobContext | null): Promise<void> {
    const hash = await this.hashSource();
    this.codeHash = null;
    await this.preview.start(ctx);
    this.codeHash = hash;
  }

  private async startLive(commit: string | null, ctx: JobContext | null, timeoutMs?: number): Promise<void> {
    if (commit === null) return;
    this.live.code = this.release(commit);
    await this.live.start(ctx, timeoutMs);
  }
}

/** The first entry that would be unpacked outside the target directory, or null. */
export function entryOutside(names: string[]): string | null {
  return names.find((n) => n.startsWith("/") || n.split("/").includes("..")) ?? null;
}

async function listArchive(archive: string): Promise<string[]> {
  const names: string[] = [];
  const errors: string[] = [];
  const { exitCode } = await runCommand(["tar", "-tzPf", archive], {
    cwd: "/",
    onLine: (stream, line) => (stream === "stdout" ? names : errors).push(line),
  });
  if (exitCode !== 0) throw new JobFailed(`the backup is damaged: ${errors.at(-1) ?? "tar cannot read it"}`);
  return names;
}
