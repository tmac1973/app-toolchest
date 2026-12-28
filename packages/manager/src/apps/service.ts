import { mkdirSync, rmSync } from "node:fs";
import { isValidAppName, type agentApi } from "@toolchest/shared";
import { eq } from "drizzle-orm";
import { audit } from "../audit.js";
import type { Config } from "../config.js";
import { open, randomToken, seal, sha256, type SecretKey } from "../crypto.js";
import type { Db } from "../db/index.js";
import { apps, type AppStatus } from "../db/schema.js";
import { previewIndexFile } from "../git/post-receive.js";
import type { RepoStore } from "../git/repos.js";
import type { CaddyAdmin } from "../routing/caddy.js";
import { APP_LABEL, type ContainerRuntime, type ExecResult } from "../runtime/types.js";
import { ensureImage, type TemplateRegistry } from "../templates/registry.js";
import { AgentClient } from "./agent-client.js";
import { appPaths, containerName } from "./paths.js";
import { allocatePorts } from "./ports.js";
import { openTerminal, type Terminal } from "./terminal.js";

export const DEFAULT_TEMPLATE = "web-pocketbase";
const HEALTHY_TIMEOUT_MS = 300_000;

export class AppError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 500,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export interface AppView {
  name: string;
  status: AppStatus;
  statusDetail: string | null;
  template: string;
  templateVersion: string;
  urls: { preview: string; live: string };
  ports: { preview: number; live: number; agent: number };
  previewCommit: string | null;
  liveCommit: string | null;
  createdAt: Date;
}

export interface AppServiceDeps {
  config: Config;
  db: Db;
  secretKey: SecretKey;
  runtime: ContainerRuntime;
  templates: TemplateRegistry;
  caddy: CaddyAdmin;
  repos: RepoStore;
}

type AppRow = typeof apps.$inferSelect;

/** Creates, runs and deletes apps: container, directories, routes and DB row. */
export class AppService {
  constructor(private readonly d: AppServiceDeps) {}

  list(): AppView[] {
    return this.d.db.select().from(apps).orderBy(apps.name).all().map((r) => this.view(r));
  }

  get(name: string): AppView | null {
    const row = this.row(name);
    return row ? this.view(row) : null;
  }

  /** Agent client for a running app. */
  agent(name: string): AgentClient {
    const row = this.mustRow(name);
    return new AgentClient(row.agentPort, open(this.d.secretKey, row.agentTokenEnc));
  }

  /**
   * Insert the app and start provisioning. Returns once the row exists;
   * `ready` settles when the app is running (or has failed, status `error`).
   */
  async create(
    name: string,
    actor: string,
    templateId = DEFAULT_TEMPLATE,
  ): Promise<{ app: AppView; ready: Promise<void> }> {
    if (!isValidAppName(name)) {
      throw new AppError(
        400,
        "App names are 3–32 characters: lowercase letters, digits and dashes, starting with a letter. Names ending in -preview and the names toolchest, localhost, www and api are reserved.",
      );
    }
    if (this.row(name)) throw new AppError(409, `An app named "${name}" already exists.`);
    const template = this.d.templates.get(templateId);
    const ports = await allocatePorts(this.d.db, this.d.config.portRange);

    const agentToken = randomToken(32);
    const pbPassword = randomToken(18);
    try {
      this.d.db
        .insert(apps)
        .values({
          name,
          status: "creating",
          template: template.id,
          templateVersion: template.version,
          previewPort: ports.preview,
          livePort: ports.live,
          agentPort: ports.agent,
          agentTokenHash: sha256(agentToken),
          agentTokenEnc: seal(this.d.secretKey, agentToken),
          pbSuperuserEmail: `admin@${name}.toolchest.local`,
          pbSuperuserPasswordEnc: seal(this.d.secretKey, pbPassword),
        })
        .run();
    } catch (err) {
      if (/UNIQUE/.test((err as Error).message)) {
        throw new AppError(409, `An app named "${name}" already exists, or its ports were just taken. Try again.`);
      }
      throw err;
    }
    audit(this.d.db, actor, "app.create", name, { template: template.id, version: template.version });

    const ready = this.provision(name).catch((err: unknown) => {
      this.setStatus(name, "error", (err as Error).message);
      throw err;
    });
    // Callers that do not await `ready` must not cause an unhandled rejection.
    ready.catch(() => {});
    return { app: this.view(this.mustRow(name)), ready };
  }

  async start(name: string, actor: string): Promise<AppView> {
    const row = this.mustRow(name);
    if (row.status === "creating" || row.status === "deleting") {
      throw new AppError(409, `App "${name}" is ${row.status}; wait for it to finish.`);
    }
    try {
      if (!(await this.d.runtime.inspect(containerName(name)))) {
        throw new AppError(409, `The container for "${name}" is missing. Delete the app and create it again.`);
      }
      await this.d.runtime.start(containerName(name));
      await this.waitHealthy(name);
      await this.d.caddy.upsertAppRoutes(this.routed(row));
      this.setStatus(name, "running", null);
    } catch (err) {
      this.setStatus(name, "error", (err as Error).message);
      throw err;
    }
    audit(this.d.db, actor, "app.start", name);
    return this.view(this.mustRow(name));
  }

  async stop(name: string, actor: string): Promise<AppView> {
    const row = this.mustRow(name);
    if (row.status === "creating" || row.status === "deleting") {
      throw new AppError(409, `App "${name}" is ${row.status}; wait for it to finish.`);
    }
    await this.d.runtime.stop(containerName(name), 15);
    this.setStatus(name, "stopped", null);
    audit(this.d.db, actor, "app.stop", name);
    return this.view(this.mustRow(name));
  }

  /**
   * Run a shell command in a running app's container. `timeout` inside the
   * container kills the command itself, not only our wait for it.
   */
  async exec(name: string, command: string, opts: { cwd?: string; timeoutSec: number }): Promise<ExecResult> {
    const view = this.get(name);
    if (!view) throw new AppError(404, `No app named "${name}".`);
    if (view.status !== "running") throw new AppError(409, `App "${name}" is ${view.status}; start it first.`);
    const cmd = ["timeout", "-k", "5", String(opts.timeoutSec), "sh", "-lc", command];
    return this.d.runtime.exec(containerName(name), cmd, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeoutMs: (opts.timeoutSec + 15) * 1000,
    });
  }

  /** An interactive login shell in a running app's container, for the web terminal. */
  async openTerminal(name: string): Promise<Terminal> {
    const view = this.get(name);
    if (!view) throw new AppError(404, `No app named "${name}".`);
    if (view.status !== "running") throw new AppError(409, `App "${name}" is ${view.status}; start it first.`);
    return openTerminal(this.d.runtime, containerName(name));
  }

  async restart(name: string, actor: string): Promise<AppView> {
    await this.stop(name, actor);
    return this.start(name, actor);
  }

  /** Remove the container, routes, files and DB rows (grants, tokens, promotions and backups cascade). */
  async delete(name: string, actor: string): Promise<void> {
    this.mustRow(name);
    this.setStatus(name, "deleting", null);
    await this.d.runtime.remove(containerName(name));
    await this.d.caddy.removeAppRoutes(name).catch((err: unknown) => {
      // Routes to a deleted app only 502; do not block deletion on Caddy being down.
      console.warn(`[manager] could not remove routes for ${name}: ${(err as Error).message}`);
    });
    rmSync(appPaths(this.d.config.dataDir, name).root, { recursive: true, force: true });
    this.d.repos.remove(name);
    this.d.db.delete(apps).where(eq(apps.name, name)).run();
    audit(this.d.db, actor, "app.delete", name);
  }

  /**
   * Poll until the app really serves: the agent reports every process
   * running with no job in progress, the preview port answers HTTP, and
   * PocketBase answers through the live port. A spawned process is not yet
   * a listening one.
   */
  async waitHealthy(name: string, timeoutMs = HEALTHY_TIMEOUT_MS): Promise<agentApi.StatusResponse> {
    const agent = this.agent(name);
    const row = this.mustRow(name);
    const deadline = Date.now() + timeoutMs;
    let last: agentApi.StatusResponse | null = null;
    let lastErr: Error | null = null;
    while (Date.now() < deadline) {
      try {
        last = await agent.status();
        lastErr = null;
        if (
          last.processes.every((p) => p.state === "running") &&
          !last.currentJob &&
          (await serves(`http://127.0.0.1:${row.previewPort}/`, (s) => s < 500)) &&
          (await serves(`http://127.0.0.1:${row.livePort}/api/health`, (s) => s === 200))
        ) {
          return last;
        }
        if (last.lastJob?.type === "sync" && last.lastJob.status !== "succeeded") {
          throw new AppError(500, `Initial sync failed: ${last.lastJob.error ?? "unknown error"}`);
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        lastErr = err as Error;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const detail = last
      ? last.processes.map((p) => `${p.name}=${p.state}`).join(", ")
      : (lastErr?.message ?? "no response");
    throw new AppError(500, `App "${name}" did not become healthy in ${Math.round(timeoutMs / 1000)} s (${detail})`);
  }

  routed(row: Pick<AppRow, "name" | "previewPort" | "livePort">) {
    return { name: row.name, previewPort: row.previewPort, livePort: row.livePort };
  }

  urls(name: string): { preview: string; live: string } {
    const port = this.d.config.caddyPort === 80 ? "" : `:${this.d.config.caddyPort}`;
    const domain = this.d.config.appDomain;
    return { preview: `http://${name}-preview.${domain}${port}`, live: `http://${name}.${domain}${port}` };
  }

  setPreviewCommit(name: string, commit: string): void {
    this.d.db.update(apps).set({ previewCommit: commit }).where(eq(apps.name, name)).run();
  }

  setStatus(name: string, status: AppStatus, detail: string | null): void {
    this.d.db.update(apps).set({ status, statusDetail: detail }).where(eq(apps.name, name)).run();
  }

  private async provision(name: string): Promise<void> {
    const row = this.mustRow(name);
    const template = this.d.templates.get(row.template);
    const paths = appPaths(this.d.config.dataDir, name);
    for (const dir of [paths.src, paths.pbData, paths.live, paths.build]) mkdirSync(dir, { recursive: true });

    // No app row existed before create(), so any repo here is a leftover from a crash.
    this.d.repos.remove(name);
    const seed = await this.d.repos.init(
      name,
      template.starterDir,
      `chore: start from ${template.id} ${template.version}`,
    );
    await this.d.repos.checkout(name, seed, paths.src, previewIndexFile(this.d.config.dataDir, name));
    this.setPreviewCommit(name, seed);

    await ensureImage(this.d.runtime, template);
    const cname = containerName(name);
    await this.d.runtime.remove(cname);
    await this.d.runtime.createContainer({
      name: cname,
      image: template.image,
      env: {
        TC_AGENT_TOKEN: open(this.d.secretKey, row.agentTokenEnc),
        TC_PB_SUPERUSER_EMAIL: row.pbSuperuserEmail,
        TC_PB_SUPERUSER_PASSWORD: open(this.d.secretKey, row.pbSuperuserPasswordEnc),
        TC_PUBLIC_PORT: String(this.d.config.caddyPort),
      },
      binds: [
        { hostPath: paths.src, containerPath: template.mounts.src },
        { hostPath: paths.pbData, containerPath: template.mounts.pb_data },
        { hostPath: paths.live, containerPath: template.mounts.live },
        { hostPath: paths.build, containerPath: template.mounts.build },
      ],
      ports: [
        { hostIp: "127.0.0.1", hostPort: row.previewPort, containerPort: template.ports.preview },
        { hostIp: "127.0.0.1", hostPort: row.livePort, containerPort: template.ports.live },
        { hostIp: "127.0.0.1", hostPort: row.agentPort, containerPort: template.ports.agent },
      ],
      memoryMb: template.resources.memoryMb,
      cpus: template.resources.cpus,
      labels: { [APP_LABEL]: name },
    });
    await this.d.runtime.start(cname);
    await this.waitHealthy(name);
    await this.d.caddy.upsertAppRoutes(this.routed(row));
    this.setStatus(name, "running", null);
  }

  private row(name: string): AppRow | undefined {
    return this.d.db.select().from(apps).where(eq(apps.name, name)).get();
  }

  private mustRow(name: string): AppRow {
    const row = this.row(name);
    if (!row) throw new AppError(404, `No app named "${name}".`);
    return row;
  }

  private view(r: AppRow): AppView {
    return {
      name: r.name,
      status: r.status,
      statusDetail: r.statusDetail,
      template: r.template,
      templateVersion: r.templateVersion,
      urls: this.urls(r.name),
      ports: { preview: r.previewPort, live: r.livePort, agent: r.agentPort },
      previewCommit: r.previewCommit,
      liveCommit: r.liveCommit,
      createdAt: r.createdAt,
    };
  }
}

/** True if `url` answers with a status `ok` accepts within 3 s. */
async function serves(url: string, ok: (status: number) => boolean): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return ok(res.status);
  } catch {
    return false;
  }
}
