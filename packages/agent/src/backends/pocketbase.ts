import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RecordsQuery } from "@toolchest/shared/agent-api";
import { num, type AgentConfig } from "../config.js";
import { hashTrees } from "../files.js";
import { parse } from "../http-error.js";
import { JobFailed, type JobContext } from "../jobs.js";
import type { LogStore } from "../logs.js";
import { runCommand } from "../run.js";
import { ManagedProcess, processOptions } from "../supervisor.js";
import { PocketBaseClient, type PocketBaseApi } from "./pocketbase-client.js";
import { migrationStatus, recordApplied } from "./pocketbase-migrations.js";
import { backupName, type BackendDriver } from "./types.js";

export interface PocketBaseConfig {
  data: string;
  /** host:port it listens on (container-internal). */
  http: string;
  superuserEmail: string | undefined;
  superuserPassword: string | undefined;
  /** Tests point this at a fake script. */
  bin: string;
  /** How long to wait for it to answer /api/health after a start. */
  readyTimeoutMs: number;
}

export function loadPocketBaseConfig(env: NodeJS.ProcessEnv): PocketBaseConfig {
  return {
    data: env.TC_PB_DATA ?? "/app/pb_data",
    http: env.TC_PB_HTTP ?? "127.0.0.1:8090",
    superuserEmail: env.TC_PB_SUPERUSER_EMAIL || undefined,
    superuserPassword: env.TC_PB_SUPERUSER_PASSWORD || undefined,
    bin: env.TC_PB_BIN ?? "pocketbase",
    readyTimeoutMs: num(env, "TC_PB_READY_TIMEOUT_MS", 60_000),
  };
}

/** One PocketBase for preview and live. It applies pending migrations whenever it starts. */
export class PocketBaseDriver implements BackendDriver {
  private readonly api: PocketBaseApi;
  private readonly proc: ManagedProcess;
  /** Hash of pb_migrations + pb_hooks when PocketBase last started. */
  private treeHash: string | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly pb: PocketBaseConfig,
    private readonly logs: LogStore,
  ) {
    this.api = new PocketBaseClient(`http://${pb.http}`, pb.superuserEmail, pb.superuserPassword);
    const argv = [
      pb.bin,
      "serve",
      "--dir",
      pb.data,
      "--migrationsDir",
      join(config.srcDir, "pb_migrations"),
      "--hooksDir",
      join(config.srcDir, "pb_hooks"),
      "--http",
      pb.http,
    ];
    this.proc = new ManagedProcess("pocketbase", argv, processOptions(config, logs));
  }

  processes(): ManagedProcess[] {
    return [this.proc];
  }

  /** Superuser upsert, then start and wait until healthy. */
  async boot(): Promise<void> {
    const { data, bin, superuserEmail, superuserPassword } = this.pb;
    await mkdir(data, { recursive: true });
    if (superuserEmail && superuserPassword) {
      const { exitCode } = await runCommand([bin, "superuser", "upsert", superuserEmail, superuserPassword, "--dir", data], {
        cwd: this.config.srcDir,
        onLine: (s, l) => this.logs.append("pocketbase", s, l),
      });
      if (exitCode !== 0) this.logs.append("agent", "stderr", `superuser upsert failed (exit ${exitCode})`);
    }
    try {
      await this.start();
    } catch (err) {
      // Keep booting: the supervisor keeps retrying PocketBase, and the
      // manager needs the control API up to read the logs and see why.
      this.logs.append("agent", "stderr", (err as Error).message);
    }
  }

  async afterSync(ctx: JobContext): Promise<Record<string, unknown>> {
    if ((await this.hashSource()) === this.treeHash) return { pocketbaseRestarted: false };
    ctx.log("pb_migrations or pb_hooks changed; restarting PocketBase");
    await this.restart();
    return { pocketbaseRestarted: true };
  }

  ready(): Promise<boolean> {
    return this.api.healthy();
  }

  async restart(): Promise<void> {
    await this.proc.stop();
    await this.start();
  }

  async backup(ctx: JobContext, reason: string): Promise<string> {
    const name = backupName(reason, "zip");
    ctx.log(`creating PocketBase backup ${name}`);
    await this.api.createBackup(name);
    return name;
  }

  listBackups() {
    return this.api.listBackups();
  }

  async restore(ctx: JobContext, name: string): Promise<void> {
    ctx.log(`restoring PocketBase backup ${name}`);
    const askedAt = Date.now();
    await this.api.restoreBackup(name);
    await this.waitForRestart(askedAt);
    await this.waitHealthy();
    await recordApplied(this.config.srcDir, this.pb.data);
    ctx.log("PocketBase is back up");
  }

  read(path: string, query: Record<string, string>): Promise<unknown> | undefined {
    switch (path) {
      case "/pb/collections":
        return this.api.listCollections();
      case "/pb/records":
        return this.api.listRecords(parse(RecordsQuery, query));
      case "/pb/migrations":
        return migrationStatus(this.config.srcDir, this.pb.data);
      default:
        return undefined;
    }
  }

  shutdown(): Promise<void> {
    return this.proc.stop();
  }

  private hashSource(): Promise<string> {
    return hashTrees([join(this.config.srcDir, "pb_migrations"), join(this.config.srcDir, "pb_hooks")]);
  }

  /** Start, wait until healthy, then record applied migrations. */
  private async start(): Promise<void> {
    const treeHash = await this.hashSource();
    this.proc.start();
    await this.waitHealthy();
    this.treeHash = treeHash;
    await recordApplied(this.config.srcDir, this.pb.data);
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
      const lines = this.logs.query({ source: "pocketbase", since: since - 1 });
      if (lines.some((l) => l.text.includes("Server started at"))) return;
      await sleep(100);
    }
    throw new JobFailed(
      `PocketBase did not restart within ${this.pb.readyTimeoutMs} ms of the restore; the backup may be damaged, or too large to unpack in that time`,
    );
  }

  private async waitHealthy(): Promise<void> {
    const deadline = Date.now() + this.pb.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (await this.api.healthy()) return;
      await sleep(200);
    }
    throw new JobFailed(
      `PocketBase did not become healthy within ${this.pb.readyTimeoutMs} ms; check the pocketbase logs (a bad migration is the usual cause)`,
    );
  }
}
