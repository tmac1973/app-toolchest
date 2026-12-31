import { mkdirSync, rmSync } from "node:fs";
import { isValidAppName, type agentApi, type Backend, type MountName } from "@toolchest/shared";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { addressesOf, type Sites } from "../addresses.js";
import { audit } from "../audit.js";
import type { Config } from "../config.js";
import { open, randomPassword, randomToken, seal, sha256, type SecretKey } from "../crypto.js";
import type { Db } from "../db/index.js";
import { apps, retiredPorts, type AppStatus } from "../db/schema.js";
import { previewIndexFile } from "../git/post-receive.js";
import type { RepoStore } from "../git/repos.js";
import type { CaddyAdmin, RoutedApp } from "../routing/caddy.js";
import { APP_LABEL, type ContainerRuntime, type ExecResult } from "../runtime/types.js";
import { compareVersions, ensureImage, type Template, type TemplateRegistry } from "../templates/registry.js";
import { AgentClient } from "./agent-client.js";
import { aborted, JobFailure, NO_JOB, type JobContext } from "../jobs/types.js";
import { AppLocks } from "./locks.js";
import { appPaths, containerName, exportsDir, movedContainerName, oldContainerName } from "./paths.js";
import { allocatePorts, allocatePublicPorts } from "./ports.js";
import { PUBLIC_PORT_ENV, PublicPort } from "./public-port.js";
import { openTerminal, type Terminal } from "./terminal.js";

export const DEFAULT_TEMPLATE = "web-pocketbase";
const HEALTHY_TIMEOUT_MS = 300_000;
const AGENT_UP_TIMEOUT_MS = 60_000;
const FAILURE_LOG_LINES = 200;

export class AppError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 500,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** A create request as its sender knows it. */
export interface AppRequest {
  clientId: string;
  id: string;
}

export interface AppView {
  /** Random, and never used again: a new app with an old name has a new id. */
  id: string;
  name: string;
  status: AppStatus;
  statusDetail: string | null;
  template: string;
  templateVersion: string;
  /** The newer version of its template, if there is one. */
  updateTo: string | null;
  /** What stores its data, or null if its template is gone. */
  backend: Backend | null;
  urls: { preview: string; live: string };
  ports: { preview: number; live: number; agent: number };
  previewCommit: string | null;
  liveCommit: string | null;
  createdAt: Date;
}

export interface AppServiceDeps {
  /** Tests stop here to act out a manager that dies while it changes an app's public port. */
  moveReached?: (point: "renamed" | "created") => Promise<void>;
  config: Config;
  db: Db;
  secretKey: SecretKey;
  runtime: ContainerRuntime;
  templates: TemplateRegistry;
  caddy: CaddyAdmin;
  repos: RepoStore;
}

type AppRow = typeof apps.$inferSelect;

/** Statuses that end by themselves. Nobody else may touch the app until then. */
export function isBusy(status: AppStatus): status is "creating" | "deleting" | "upgrading" {
  return status === "creating" || status === "deleting" || status === "upgrading";
}

/** For operations that need a running app. */
export function notRunning(name: string, status: AppStatus): AppError {
  return new AppError(409, `App "${name}" is ${status}; ${isBusy(status) ? "wait for it to finish" : "start it first"}.`);
}

/** Shown wherever the owner has switched shell access off. */
export const SHELL_OFF = "Shell access to app containers is switched off (allowExec = false).";

/** Creates, runs and deletes apps: container, directories, routes and DB row. */
export class AppService {
  /** Serialises port allocation with the insert that claims the ports. */
  private readonly allocation = new AppLocks();

  private readonly publicPort: PublicPort;
  /** Apps whose container is being changed for another public port. Nothing else may touch those. */
  private readonly moving = new Set<string>();

  constructor(private readonly d: AppServiceDeps) {
    const portOf = (name: string) => addressesOf(d.config).liveReloadPort(this.row(name) ?? { name });
    this.publicPort = new PublicPort(d.runtime, portOf, d.moveReached);
  }

  list(): AppView[] {
    return this.d.db.select().from(apps).orderBy(apps.name).all().map((r) => this.view(r));
  }

  get(name: string): AppView | null {
    const row = this.row(name);
    return row ? this.view(row) : null;
  }

  findById(id: string): AppView | null {
    return this.find(eq(apps.appId, id));
  }

  findByRequest(request: AppRequest): AppView | null {
    return this.find(and(eq(apps.requestClientId, request.clientId), eq(apps.requestId, request.id)));
  }

  private find(where: SQL | undefined): AppView | null {
    const row = this.d.db.select().from(apps).where(where).get();
    return row ? this.view(row) : null;
  }

  /** Agent client for a running app. */
  agent(name: string): AgentClient {
    const row = this.mustRow(name);
    return new AgentClient(row.agentPort, open(this.d.secretKey, row.agentTokenEnc));
  }

  /**
   * `reserve` and `provision` in one go, without a job. Returns once the row
   * exists; `ready` settles when the app is running, or was discarded.
   */
  async create(
    name: string,
    actor: string,
    templateId = DEFAULT_TEMPLATE,
  ): Promise<{ app: AppView; ready: Promise<void> }> {
    const app = await this.reserve(name, actor, templateId);
    const ready = this.provision(name, actor);
    // Callers that do not await `ready` must not cause an unhandled rejection.
    ready.catch(() => {});
    return { app, ready };
  }

  /** Check the name and claim it with its ports (status `creating`). `provision` does the rest. */
  async reserve(name: string, actor: string, templateId = DEFAULT_TEMPLATE, request?: AppRequest): Promise<AppView> {
    if (!isValidAppName(name)) {
      throw new AppError(
        400,
        "App names are 3–32 characters: lowercase letters, digits and dashes, starting with a letter. Names ending in -preview and the names toolchest, localhost, www and api are reserved.",
      );
    }
    const made = request && this.findByRequest(request);
    if (made) throw new AppError(409, `That request_id was used before, for the app "${made.name}". Use a new one for each app.`);
    if (this.row(name)) throw new AppError(409, `An app named "${name}" already exists.`);
    const template = this.d.templates.list().find((t) => t.id === templateId);
    if (!template) {
      const known = this.d.templates.list().map((t) => t.id).join(", ");
      throw new AppError(400, `Unknown template "${templateId}". Available: ${known}.`);
    }
    await this.allocation.run("ports", () => this.insertRow(name, template, request));
    audit(this.d.db, actor, "app.create", name, { template: template.id, version: template.version });
    return this.view(this.mustRow(name));
  }

  private async insertRow(name: string, template: Template, request?: AppRequest): Promise<void> {
    const ports = await allocatePorts(this.d.db, this.d.config.portRange);
    const publicPorts = this.d.config.appAddresses === "port" ? await allocatePublicPorts(this.d.db, this.d.config.appPortRange) : null;
    const agentToken = randomToken(32);
    // The columns are required, so apps on another backend get empty strings.
    const superuser =
      template.backend === "pocketbase"
        ? { email: `admin@${name}.toolchest.local`, passwordEnc: seal(this.d.secretKey, randomPassword()) }
        : { email: "", passwordEnc: "" };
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
          ...(publicPorts ?? {}),
          agentTokenHash: sha256(agentToken),
          agentTokenEnc: seal(this.d.secretKey, agentToken),
          pbSuperuserEmail: superuser.email,
          pbSuperuserPasswordEnc: superuser.passwordEnc,
          requestClientId: request?.clientId,
          requestId: request?.id,
        })
        .run();
      if (publicPorts) this.takeOutOfRetirement(publicPorts);
    } catch (err) {
      if (/UNIQUE/.test((err as Error).message)) {
        throw new AppError(409, `An app named "${name}" already exists, or its ports were just taken. Try again.`);
      }
      throw err;
    }
  }

  /**
   * Set up a reserved app until it serves. On failure or cancel everything is
   * removed again, so the name is free; the error carries the log tail. An
   * `empty` app has no code: its first push brings an existing project.
   */
  async provision(name: string, actor: string, job: JobContext = NO_JOB, empty = false): Promise<void> {
    try {
      await this.setUp(name, job, empty);
    } catch (err) {
      const message = job.signal.aborted ? "Cancelled; the app was removed." : (err as Error).message;
      const logTail = await this.recentLogs(name);
      audit(this.d.db, actor, "app.create_failed", name, { error: message });
      await this.discard(name);
      throw new JobFailure(message, { logTail });
    }
  }

  /** Remove every trace of an app that was never finished. If that fails, the row stays, as `error`. */
  async discard(name: string): Promise<void> {
    try {
      await this.removeAll(name);
    } catch (err) {
      this.setStatus(name, "error", `Could not clean up after a failed create: ${(err as Error).message}. Delete the app.`);
    }
  }

  /** The end of the app's logs: from its agent, or from the container if the agent does not answer. */
  async recentLogs(name: string): Promise<string | null> {
    try {
      const { lines } = await this.agent(name).logs({ source: "all", tail: FAILURE_LOG_LINES });
      return lines.map((l) => `[${l.source}] ${l.text}`).join("\n") || null;
    } catch {
      // No agent. The container's own output usually says why.
    }
    try {
      const lines: string[] = [];
      for await (const l of this.d.runtime.logs(containerName(name), { tail: FAILURE_LOG_LINES })) lines.push(l.text);
      return lines.join("\n") || null;
    } catch {
      return null; // It failed before there was a container.
    }
  }

  async start(name: string, actor: string): Promise<AppView> {
    const row = this.mustRow(name);
    if (isBusy(row.status)) throw notRunning(name, row.status);
    this.refuseWhileMoving(name);
    if (row.status === "error" && (await this.d.runtime.inspect(oldContainerName(name)))) {
      throw new AppError(409, `An upgrade of "${name}" still has to be undone. Restart App Toolchest to try that again.`);
    }
    try {
      await this.publicPort.putBack(name);
      await this.assignPublicPortsTo(name);
      if (!(await this.d.runtime.inspect(containerName(name)))) {
        throw new AppError(409, `The container for "${name}" is missing. Delete the app and create it again.`);
      }
      // It may still run, and report the failure that a push has fixed since.
      if (row.status === "error") await this.d.runtime.stop(containerName(name), 15);
      await this.startOnPublicPort(name);
      await this.d.caddy.upsertAppRoutes(this.routed(this.mustRow(name)));
      this.setStatus(name, "running", null);
      await this.resync(name);
    } catch (err) {
      this.setStatus(name, "error", (err as Error).message);
      throw err;
    }
    audit(this.d.db, actor, "app.start", name);
    return this.view(this.mustRow(name));
  }

  /** Start the container until the app serves, first making it again if browsers use another port now. */
  private async startOnPublicPort(name: string): Promise<void> {
    const startUp = async () => {
      await this.d.runtime.start(containerName(name));
      await this.waitHealthy(name);
    };
    this.moving.add(name);
    try {
      if (await this.publicPort.replace(name)) return await this.finishMove(name, startUp);
    } finally {
      this.moving.delete(name);
    }
    // An ordinary start, which may be stopped while it waits.
    await startUp();
  }

  private async finishMove(name: string, startUp: () => Promise<void>): Promise<void> {
    try {
      await startUp();
    } catch (err) {
      console.warn(`[manager] ${name} did not start in a container for the new public port; using the old one: ${(err as Error).message}`);
      if (!(await this.publicPort.putBack(name))) throw err;
      return startUp();
    }
    await this.publicPort.keep(name).catch((err: unknown) => {
      console.warn(`[manager] could not remove the old container of ${name}; the next start will: ${(err as Error).message}`);
    });
  }

  private refuseWhileMoving(name: string): void {
    if (this.moving.has(name)) throw new AppError(409, `App "${name}" is starting. Try again in a minute.`);
  }

  /** Undo a change of public port that a stopped manager left half done. Returns whether there was one. */
  undoInterruptedMove(name: string): Promise<boolean> {
    return this.publicPort.putBack(name);
  }

  /** Whether a running app needs a restart to get a container for the port browsers use now. */
  async needsMove(name: string): Promise<boolean> {
    return this.row(name)?.status === "running" && (await this.publicPort.outdated(name));
  }

  async stop(name: string, actor: string): Promise<AppView> {
    const row = this.mustRow(name);
    if (isBusy(row.status)) throw notRunning(name, row.status);
    this.refuseWhileMoving(name);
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
    this.requireShell(name);
    const cmd = ["timeout", "-k", "5", String(opts.timeoutSec), "sh", "-lc", command];
    return this.d.runtime.exec(containerName(name), cmd, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeoutMs: (opts.timeoutSec + 15) * 1000,
    });
  }

  /** An interactive login shell in a running app's container, for the web terminal. */
  async openTerminal(name: string): Promise<Terminal> {
    this.requireShell(name);
    return openTerminal(this.d.runtime, containerName(name));
  }

  /** Every way to a shell passes here, so `allowExec = false` holds whatever a route forgets. */
  private requireShell(name: string): void {
    if (!this.d.config.allowExec) throw new AppError(403, SHELL_OFF);
    const view = this.get(name);
    if (!view) throw new AppError(404, `No app named "${name}".`);
    if (view.status !== "running") throw notRunning(name, view.status);
  }

  async restart(name: string, actor: string): Promise<AppView> {
    await this.stop(name, actor);
    return this.start(name, actor);
  }

  /**
   * Tell the agent which commit the preview has. An agent that just started
   * does not know, and would report the app as not synced until the next push.
   */
  async resync(name: string): Promise<void> {
    const commit = this.get(name)?.previewCommit;
    if (!commit) return;
    try {
      await this.agent(name).sync(commit);
    } catch (err) {
      console.warn(`[manager] could not sync ${name} after a start: ${(err as Error).message}`);
    }
  }

  /**
   * Restart a running app's container to end whatever runs inside, and wait
   * for its agent. Does nothing if the app is not meant to be running.
   */
  async bounce(name: string): Promise<void> {
    if (this.get(name)?.status !== "running") return;
    await this.d.runtime.stop(containerName(name), 15);
    await this.d.runtime.start(containerName(name));
    const deadline = Date.now() + AGENT_UP_TIMEOUT_MS;
    for (;;) {
      try {
        await this.agent(name).status();
        break;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await this.resync(name);
  }

  /** Remove the container, routes, files and DB rows (grants, tokens, promotions and backups cascade). */
  async delete(name: string, actor: string): Promise<void> {
    const { status } = this.mustRow(name);
    if (status === "creating" || status === "upgrading") {
      throw new AppError(409, `App "${name}" is ${status}; cancel that or wait for it to finish.`);
    }
    this.refuseWhileMoving(name);
    this.setStatus(name, "deleting", null);
    await this.removeAll(name);
    audit(this.d.db, actor, "app.delete", name);
  }

  private async removeAll(name: string): Promise<void> {
    await this.d.runtime.remove(containerName(name));
    await this.d.runtime.remove(oldContainerName(name));
    await this.d.runtime.remove(movedContainerName(name));
    await this.d.caddy.removeAppRoutes(name).catch((err: unknown) => {
      // Routes to a deleted app only 502; do not block deletion on Caddy being down.
      console.warn(`[manager] could not remove routes for ${name}: ${(err as Error).message}`);
    });
    rmSync(appPaths(this.d.config.dataDir, name).root, { recursive: true, force: true });
    rmSync(exportsDir(this.d.config.dataDir, name), { recursive: true, force: true });
    this.d.repos.remove(name);
    this.retirePorts(name);
    this.d.db.delete(apps).where(eq(apps.name, name)).run();
  }

  /**
   * Poll until the app really serves: the agent is ready with no job in
   * progress, the preview port answers HTTP, and so does the health route on
   * the live port. Vite only counts if it is wanted: an app whose first push
   * is still to come has none. A spawned process is not yet a listening one. Agents that
   * do not report `ready` all come from PocketBase images without that route.
   */
  async waitHealthy(
    name: string,
    timeoutMs = HEALTHY_TIMEOUT_MS,
    signal: AbortSignal = NO_JOB.signal,
  ): Promise<agentApi.StatusResponse> {
    const agent = this.agent(name);
    const row = this.mustRow(name);
    const deadline = Date.now() + timeoutMs;
    let last: agentApi.StatusResponse | null = null;
    let lastErr: Error | null = null;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      try {
        last = await agent.status();
        lastErr = null;
        if (last.lastJob?.type === "sync" && last.lastJob.status !== "succeeded") {
          throw new AppError(500, `Initial sync failed: ${last.lastJob.error ?? "unknown error"}`);
        }
        const vite = last.processes.find((p) => p.name === "vite");
        if (
          (last.ready ?? last.processes.every((p) => p.state === "running")) &&
          !last.currentJob &&
          (vite?.wanted === false || (await serves(`http://127.0.0.1:${row.previewPort}/`, (s) => s < 500))) &&
          (await serves(`http://127.0.0.1:${row.livePort}${last.ready === undefined ? "/api/health" : "/_toolchest/health"}`, (s) => s === 200))
        ) {
          return last;
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        lastErr = err as Error;
        const container = await this.d.runtime.inspect(containerName(name)).catch(() => null);
        if (container?.state === "exited" || container?.state === "stopped") {
          throw new AppError(500, `The container of "${name}" exited with code ${container.exitCode ?? "unknown"}`);
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const detail = last
      ? last.processes.map((p) => `${p.name}=${p.state}`).join(", ")
      : (lastErr?.message ?? "no response");
    throw new AppError(500, `App "${name}" did not become healthy in ${Math.round(timeoutMs / 1000)} s (${detail})`);
  }

  routed(row: AppRow): RoutedApp {
    const { name, previewPort, livePort, publicPreviewPort, publicLivePort } = row;
    return { name, previewPort, livePort, publicPreviewPort, publicLivePort };
  }

  /** Every app that should have routes in Caddy. */
  routedApps(): RoutedApp[] {
    return this.d.db.select().from(apps).orderBy(apps.name).all().filter((r) => r.status !== "deleting").map((r) => this.routed(r));
  }

  /** With `appAddresses = "port"`, give ports to the apps that lack them. */
  async assignPublicPorts(): Promise<void> {
    for (const { name } of this.list()) {
      // Without ports it can't be reached; the others still get theirs.
      await this.assignPublicPortsTo(name).catch((err: unknown) => this.setStatus(name, "error", (err as Error).message));
    }
  }

  /** An app made before port mode has no ports, and one made before `appPortRange` changed has the wrong ones. */
  private async assignPublicPortsTo(name: string): Promise<void> {
    const { appAddresses, appPortRange } = this.d.config;
    if (appAddresses !== "port") return;
    const inRange = (port: number | null) => port !== null && port >= appPortRange.start && port <= appPortRange.end;
    await this.allocation.run("ports", async () => {
      const row = this.row(name);
      if (!row || (inRange(row.publicPreviewPort) && inRange(row.publicLivePort))) return;
      const ports = await allocatePublicPorts(this.d.db, appPortRange);
      this.retirePorts(name);
      this.d.db.update(apps).set(ports).where(eq(apps.name, name)).run();
      this.takeOutOfRetirement(ports);
    });
  }

  private takeOutOfRetirement({ publicPreviewPort, publicLivePort }: { publicPreviewPort: number; publicLivePort: number }): void {
    this.d.db.delete(retiredPorts).where(inArray(retiredPorts.port, [publicPreviewPort, publicLivePort])).run();
  }

  private retirePorts(name: string): void {
    const row = this.row(name);
    for (const port of [row?.publicPreviewPort, row?.publicLivePort]) {
      if (!port) continue;
      const retiredAt = new Date();
      this.d.db.insert(retiredPorts).values({ port, retiredAt }).onConflictDoUpdate({ target: retiredPorts.port, set: { retiredAt } }).run();
    }
  }

  urls(name: string): Sites<string> {
    return addressesOf(this.d.config).app(this.row(name) ?? { name });
  }

  setPreviewCommit(name: string, commit: string): void {
    this.d.db.update(apps).set({ previewCommit: commit }).where(eq(apps.name, name)).run();
  }

  setTemplateVersion(name: string, version: string): void {
    this.d.db.update(apps).set({ templateVersion: version }).where(eq(apps.name, name)).run();
  }

  setStatus(name: string, status: AppStatus, detail: string | null): void {
    this.d.db.update(apps).set({ status, statusDetail: detail }).where(eq(apps.name, name)).run();
  }

  private async setUp(name: string, job: JobContext, empty: boolean): Promise<void> {
    const row = this.mustRow(name);
    const template = this.d.templates.get(row.template);
    const paths = appPaths(this.d.config.dataDir, name);
    for (const mount of mountsOf(template)) mkdirSync(paths[mount], { recursive: true });

    job.step("repository");
    // No app row existed before reserve(), so any repo here is a leftover from a crash.
    this.d.repos.remove(name);
    if (empty) {
      await this.d.repos.initEmpty(name);
    } else {
      const seed = await this.d.repos.init(name, template.starterDir, `chore: start from ${template.id} ${template.version}`);
      await this.d.repos.checkout(name, seed, paths.src, previewIndexFile(this.d.config.dataDir, name));
      this.setPreviewCommit(name, seed);
    }

    job.signal.throwIfAborted();
    job.step("image");
    // The first build takes minutes and cannot be stopped; on cancel, leave it to finish for the next app.
    const building = ensureImage(this.d.runtime, template);
    const cancel = aborted(job.signal);
    building.catch(() => {});
    await Promise.race([building, cancel.promise]).finally(cancel.dispose);
    job.signal.throwIfAborted();

    job.step("container");
    await this.d.runtime.remove(containerName(name));
    await this.createContainer(name, template);
    await this.d.runtime.start(containerName(name));
    job.step("dependencies and first start");
    await this.waitHealthy(name, HEALTHY_TIMEOUT_MS, job.signal);
    await this.d.caddy.upsertAppRoutes(this.routed(row));
    job.signal.throwIfAborted();
    this.setStatus(name, "running", null);
    await this.resync(name);
  }

  /** Create the app's container from `template`, with the app's own ports, directories and secrets. Does not start it. */
  async createContainer(name: string, template: Template): Promise<void> {
    const row = this.mustRow(name);
    const paths = appPaths(this.d.config.dataDir, name);
    await this.d.runtime.createContainer({
      name: containerName(name),
      image: template.image,
      env: {
        TC_AGENT_TOKEN: open(this.d.secretKey, row.agentTokenEnc),
        ...(template.backend === "pocketbase"
          ? {
              TC_PB_SUPERUSER_EMAIL: row.pbSuperuserEmail,
              TC_PB_SUPERUSER_PASSWORD: open(this.d.secretKey, row.pbSuperuserPasswordEnc),
            }
          : {}),
        [PUBLIC_PORT_ENV]: String(addressesOf(this.d.config).liveReloadPort(row)),
      },
      binds: mountsOf(template).map((m) => ({ hostPath: paths[m], containerPath: template.mounts[m]! })),
      ports: [
        { hostIp: "127.0.0.1", hostPort: row.previewPort, containerPort: template.ports.preview },
        { hostIp: "127.0.0.1", hostPort: row.livePort, containerPort: template.ports.live },
        { hostIp: "127.0.0.1", hostPort: row.agentPort, containerPort: template.ports.agent },
      ],
      memoryMb: template.resources.memoryMb,
      cpus: template.resources.cpus,
      labels: { [APP_LABEL]: name },
    });
  }

  /** The template image the app's container was made from; its tag is the version. */
  imageOf(name: string): string {
    const row = this.mustRow(name);
    return this.d.templates.get(row.template).image.replace(/:[^:/]*$/, `:${row.templateVersion}`);
  }

  /** What App Toolchest alone may know about an app, by what it is. For checking that nothing leaks. */
  secretsOf(name: string): Record<string, string> {
    const row = this.mustRow(name);
    return {
      "agent token": open(this.d.secretKey, row.agentTokenEnc),
      ...(row.pbSuperuserPasswordEnc ? { "PocketBase superuser password": open(this.d.secretKey, row.pbSuperuserPasswordEnc) } : {}),
    };
  }

  /** App Toolchest's own account in an app's PocketBase. */
  superuserOf(name: string): string {
    return this.mustRow(name).pbSuperuserEmail;
  }

  /** The current version of the app's template. */
  private templateOf(r: AppRow): Template | undefined {
    return this.d.templates.list().find((t) => t.id === r.template);
  }

  private updateFor(r: AppRow): string | null {
    const newest = this.templateOf(r)?.version;
    return newest && compareVersions(newest, r.templateVersion) > 0 ? newest : null;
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
      id: r.appId,
      name: r.name,
      status: r.status,
      statusDetail: r.statusDetail,
      template: r.template,
      templateVersion: r.templateVersion,
      updateTo: this.updateFor(r),
      backend: this.templateOf(r)?.backend ?? null,
      urls: addressesOf(this.d.config).app(r),
      ports: { preview: r.previewPort, live: r.livePort, agent: r.agentPort },
      previewCommit: r.previewCommit,
      liveCommit: r.liveCommit,
      createdAt: r.createdAt,
    };
  }
}

function mountsOf(template: Template): MountName[] {
  return (Object.keys(template.mounts) as MountName[]).filter((m) => template.mounts[m] !== undefined);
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
