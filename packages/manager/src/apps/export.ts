import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { audit } from "../audit.js";
import type { Db } from "../db/index.js";
import type { RepoStore } from "../git/repos.js";
import { JobFailure, NO_JOB, type JobContext } from "../jobs/types.js";
import type { ContainerRuntime } from "../runtime/types.js";
import type { Template, TemplateRegistry } from "../templates/registry.js";
import type { BackupService } from "./backups.js";
import { CLEAN_POCKETBASE } from "./export-data.js";
import { run } from "./files.js";
import type { AppLocks } from "./locks.js";
import { appPaths, exportsDir } from "./paths.js";
import { scanForSecrets } from "./secret-scan.js";
import { AppError, isBusy, notRunning, type AppService, type AppView } from "./service.js";

const START_TIMEOUT_MS = 60_000;
const LOG_LINES = 200;
/** An app name cannot start with a dot. */
const WORK = ".work";

export interface ExportView {
  file: string;
  size: number;
  createdAt: Date;
}

export interface ExportServiceDeps {
  db: Db;
  dataDir: string;
  repos: RepoStore;
  apps: AppService;
  backups: BackupService;
  runtime: ContainerRuntime;
  templates: TemplateRegistry;
}

/**
 * Makes a bundle that runs an app's live version without App Toolchest: an
 * image, a compose file and a README, and the live data if asked. Owner only
 * (UI), as a job (`jobs/operations.ts`).
 */
export class ExportService {
  constructor(private readonly d: ExportServiceDeps) {}

  /** The newest bundle of an app, if there is one. */
  latest(app: string): ExportView | null {
    const dir = exportsDir(this.d.dataDir, app);
    const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".tar.gz")) : undefined;
    if (!file) return null;
    const s = statSync(join(dir, file));
    return { file, size: s.size, createdAt: s.mtime };
  }

  path(app: string, file: string): string {
    return join(exportsDir(this.d.dataDir, app), file);
  }

  /** Refuse an export that cannot work. */
  check(name: string, withData: boolean): { app: AppView; commit: string; template: Template } {
    const app = this.d.apps.get(name);
    if (!app) throw new AppError(404, `No app named "${name}".`);
    if (isBusy(app.status)) throw notRunning(name, app.status);
    if (!app.liveCommit) throw new AppError(409, `"${name}" has no live version yet. Promote it first.`);
    if (withData) this.d.backups.requireData(name);
    return { app, commit: app.liveCommit, template: this.d.templates.get(app.template) };
  }

  async create(name: string, actor: string, withData: boolean, job: JobContext = NO_JOB): Promise<ExportView> {
    const { app, commit, template } = this.check(name, withData);
    const now = new Date();
    const title = `${name}-${commit.slice(0, 7)}`;
    // Unique, so that removing it can never hit an image somebody loaded from an earlier bundle.
    const image = `localhost/${name}:${commit.slice(0, 12)}-${now.toISOString().replace(/\D/g, "").slice(0, 14)}`;
    const work = this.workDir(name);
    const bundle = join(work, title);
    await this.cleanUp(name);
    mkdirSync(bundle, { recursive: true, mode: 0o700 });
    chmodSync(work, 0o700);
    writeFileSync(join(work, "image"), image);
    try {
      job.step("image");
      await this.build(name, commit, template, image, job);
      job.step("start check");
      await this.tryOut(name, template, image, job);
      if (withData) {
        job.step("data");
        await this.addData(name, actor, template, join(bundle, "data"));
      }
      job.signal.throwIfAborted();

      job.step("bundle");
      await this.d.runtime.saveImage(image, join(bundle, "image.tar"), job.signal);
      const fill = (text: string) => render(text, { app: name, image, arch: ARCH }, withData);
      for (const file of ["compose.yaml", "README.md"]) {
        writeFileSync(join(bundle, file), fill(readFileSync(join(template.exportDir, file), "utf8")));
      }
      const about = { app: name, commit, template: template.id, templateVersion: app.templateVersion, architecture: ARCH, image, data: withData, createdAt: now.toISOString() };
      writeFileSync(join(bundle, "export.json"), `${JSON.stringify(about, null, 2)}\n`);

      job.step("secret scan");
      const found = await scanForSecrets(bundle, this.d.apps.secretsOf(name), job.signal);
      if (found) {
        throw new JobFailure(`The bundle would contain a secret of App Toolchest (${found.what}, in ${found.where}). Remove it from the app and export again.`);
      }

      job.step("archive");
      const archive = join(work, `${title}.tar.gz`);
      writeFileSync(archive, "", { mode: 0o600 });
      await run("tar", ["-czf", archive, "--owner=0", "--group=0", "--numeric-owner", "-C", work, title], { signal: job.signal });
      job.signal.throwIfAborted();
      if (!this.d.apps.get(name)) throw new JobFailure("The app was deleted during the export.");
      const dir = exportsDir(this.d.dataDir, name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const old of readdirSync(dir)) rmSync(join(dir, old), { recursive: true });
      renameSync(archive, join(dir, `${title}.tar.gz`));
      audit(this.d.db, actor, "app.export", name, { commit, data: withData });
      return this.latest(name)!;
    } catch (err) {
      if (job.signal.aborted) throw new JobFailure("Cancelled. No bundle was made.");
      throw err;
    } finally {
      await this.cleanUp(name).catch((err: unknown) => {
        console.warn(`[export] ${name}: could not clean up; the next start will: ${(err as Error).message}`);
      });
    }
  }

  /** At start-up: remove what exports left that were cut short. Holds the app's lock, so a new export waits. */
  async recover(locks: AppLocks): Promise<void> {
    const dir = join(this.d.dataDir, "exports", WORK);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      await locks.run(name, () => this.cleanUp(name)).catch((err: unknown) => {
        console.warn(`[export] ${name}: could not clean up: ${(err as Error).message}`);
      });
    }
  }

  private workDir(name: string): string {
    return join(this.d.dataDir, "exports", WORK, name);
  }

  private async cleanUp(name: string): Promise<void> {
    const work = this.workDir(name);
    if (!existsSync(work)) return;
    for (const c of [tryName(name), dataName(name)]) await this.d.runtime.remove(c);
    const record = join(work, "image");
    if (existsSync(record)) await this.d.runtime.removeImage(readFileSync(record, "utf8"));
    rmSync(work, { recursive: true, force: true });
  }

  /** The commit goes into `app/`, so nothing in it can stand in for the template's files. */
  private async build(name: string, commit: string, template: Template, image: string, job: JobContext): Promise<void> {
    const base = await this.baseImage(name);
    const context = join(this.workDir(name), "context");
    cpSync(template.exportDir, join(context, "export"), { recursive: true });
    cpSync(join(template.exportDir, "Containerfile"), join(context, "Containerfile"));
    await this.d.repos.checkout(name, commit, join(context, "app"), join(this.workDir(name), "index"));
    const log: string[] = [];
    try {
      await this.d.runtime.buildImage(context, image, (l) => log.push(l), { args: { TEMPLATE_IMAGE: base }, once: true, signal: job.signal });
    } catch (err) {
      throw new JobFailure((err as Error).message, { logTail: log.slice(-LOG_LINES).join("\n") });
    }
    rmSync(context, { recursive: true, force: true });
  }

  private async baseImage(name: string): Promise<string> {
    const image = this.d.apps.imageOf(name);
    if (await this.d.runtime.imageExists(image)) return image;
    throw new JobFailure(`The image ${image} that this app runs on is gone. Upgrade the app, then export it again.`);
  }

  /** Start it with empty data, as somebody would who unpacked the bundle, and ask for its pages. */
  private async tryOut(name: string, template: Template, image: string, job: JobContext): Promise<void> {
    const container = tryName(name);
    const port = await freePort();
    await this.d.runtime.createContainer({
      name: container,
      image,
      ports: [{ hostIp: "127.0.0.1", hostPort: port, containerPort: 8080 }],
      memoryMb: template.resources.memoryMb,
      cpus: template.resources.cpus,
    });
    await this.d.runtime.start(container);
    const paths = template.backend === "none" ? ["/"] : ["/api/health", "/"];
    const answers: Record<string, string> = {};
    let why = `did not answer within ${START_TIMEOUT_MS / 1000} s`;
    for (const deadline = Date.now() + START_TIMEOUT_MS; Date.now() < deadline; await sleep(300)) {
      job.signal.throwIfAborted();
      for (const path of paths) {
        answers[path] = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", signal: AbortSignal.timeout(3000) }).then(
          async (res) => (await res.body?.cancel(), String(res.status)),
          () => "no answer",
        );
      }
      if (paths.every((p) => answers[p] === "200")) return this.d.runtime.remove(container);
      const now = await this.d.runtime.inspect(container);
      if (now?.state === "exited" || now?.state === "stopped") {
        why = `exited with code ${now.exitCode ?? "unknown"}`;
        break;
      }
    }
    const lines: string[] = [];
    for await (const l of this.d.runtime.logs(container, { tail: LOG_LINES })) lines.push(l.text);
    const seen = paths.map((p) => `${p}: ${answers[p]}`).join(", ");
    throw new JobFailure(`The exported app does not run on its own: it ${why} (${seen}; both must be 200).`.replace("both", paths.length > 1 ? "both" : "it"), {
      logTail: lines.join("\n"),
    });
  }

  /**
   * A fresh backup, unpacked into `to`. An app can write to its data directory,
   * so its files are only ever opened inside a container, where a link cannot
   * lead to files of the host.
   */
  private async addData(name: string, actor: string, template: Template, to: string): Promise<void> {
    const { name: backup } = await this.d.backups.create(name, actor);
    const paths = appPaths(this.d.dataDir, name);
    mkdirSync(to, { mode: 0o700 });
    const container = dataName(name);
    await this.d.runtime.createContainer({
      name: container,
      image: await this.baseImage(name),
      entrypoint: ["tini", "--", "sleep", "3600"],
      offline: true,
      binds: [
        { hostPath: template.backend === "pocketbase" ? paths.pb_data : paths.data, containerPath: "/from", readOnly: true },
        { hostPath: to, containerPath: "/to" },
      ],
    });
    await this.d.runtime.start(container);
    const exec = async (what: string, cmd: string[], stdin?: string) => {
      const r = await this.d.runtime.exec(container, cmd, { cwd: "/", timeoutMs: 30 * 60_000, ...(stdin ? { stdin } : {}) });
      if (r.exitCode !== 0) throw new JobFailure(`${what} failed`, { logTail: `${r.stdout}${r.stderr}`.slice(-10_000) });
    };
    const archive = `/from/backups/${backup}`;
    if (template.backend === "pocketbase") {
      await exec("Unpacking the backup", ["unzip", "-q", archive, "-d", "/to"]);
      const input = JSON.stringify({ superuser: this.d.apps.superuserOf(name) });
      await exec("Cleaning the copied data", ["node", "--input-type=module", "-e", CLEAN_POCKETBASE], input);
    } else {
      await exec("Unpacking the backup", ["tar", "-xzf", archive, "-C", "/to", "--no-same-owner"]);
    }
    // The archive is made outside the container, by a user who must be able to read everything.
    await exec("Preparing the copied data", ["chmod", "-R", "u+rwX", "/to"]);
    await this.d.runtime.remove(container);
  }
}

/** As Docker names it. Containers here always run on the machine's own architecture. */
const ARCH = process.arch === "x64" ? "amd64" : process.arch;

const tryName = (app: string) => `tc-export-try-${app}`;
const dataName = (app: string) => `tc-export-data-${app}`;

/** `{{name}}` is a value; `{{#data}}…{{/data}}` stays only with data, `{{^data}}…{{/data}}` only without. */
export function render(text: string, values: Record<string, string>, withData: boolean): string {
  return text
    .replace(/^\{\{([#^])data\}\}\n([^]*?)^\{\{\/data\}\}\n/gm, (_, kind: string, body: string) => ((kind === "#") === withData ? body : ""))
    .replace(/\{\{(\w+)\}\}/g, (whole, key: string) => values[key] ?? whole);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
