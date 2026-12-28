import { execFile } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitEnv } from "../git/git.js";
import { PushHandler } from "../git/post-receive.js";
import { createGitToken } from "../git/tokens.js";
import { startUpgrade } from "../jobs/operations.js";
import { beginRecovery } from "../jobs/recovery.js";
import { JobService, type JobView } from "../jobs/service.js";
import { getGrants, setGrants } from "../oauth/grants.js";
import { gitTokens } from "../db/schema.js";
import { APP_LABEL } from "../runtime/types.js";
import { DEFAULT_TEMPLATES_DIR, ensureImage, TemplateRegistry } from "../templates/registry.js";
import { freePort, issueTestToken, makeDeps, startTestCaddy, waitFor, type TestDeps } from "../testing/stack.test-helper.js";
import { BackupService } from "./backups.js";
import { AppLocks } from "./locks.js";
import { appPaths, containerName, oldContainerName } from "./paths.js";
import { reconcile } from "./reconcile.js";
import { ReleaseService } from "./releases.js";
import { AppService } from "./service.js";
import type { DataStep } from "./data-steps.js";
import { UpgradeService, type UpgradeServiceDeps } from "./upgrade.js";

/**
 * Upgrades against real containers. "Old" is the real template image, called
 * 1.0.0 here; the newer versions are small images built on top of it. A
 * manager that dies is one that stops for ever at some point, after which a
 * second one starts on the same database.
 */

const NAME = `u${process.pid}`;
const LONG = 300_000;
const WHO = { actor: "admin" };
const run = promisify(execFile);
const image = (kind: string) => `localhost/toolchest-test/${NAME}:${kind}`;
const base = new TemplateRegistry().get("web-pocketbase");

let root: string;
let deps: TestDeps;
let stopCaddy: () => void;
let liveHtml: string;
let clientId: string;
let work: string;

/** A templates directory whose web-pocketbase has this version and image. */
function registry(version: string, img: string): TemplateRegistry {
  const dir = mkdtempSync(join(root, "templates-"));
  cpSync(join(DEFAULT_TEMPLATES_DIR, base.id), join(dir, base.id), { recursive: true });
  const file = join(dir, base.id, "template.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...manifest, version, image: img }));
  return new TemplateRegistry(dir);
}

/** A manager process, as far as upgrades are concerned. */
function manager(templates: TemplateRegistry, over: Partial<UpgradeServiceDeps> = {}) {
  const { config, db, repos } = deps;
  const locks = new AppLocks();
  const apps = new AppService({ ...deps, templates });
  const pushes = new PushHandler({ db, dataDir: config.dataDir, repos, apps });
  const jobs = new JobService({ db, locks });
  const backups = new BackupService({ db, apps });
  const releases = new ReleaseService({ db, dataDir: config.dataDir, repos, apps });
  const upgrades = new UpgradeService({ ...deps, dataDir: config.dataDir, apps, backups, jobs, pushes, templates, ...over });
  const m = { ...deps, templates, locks, apps, pushes, jobs, backups, releases, upgrades };
  return {
    ...m,
    upgrade: async (): Promise<JobView> => (await jobs.wait(startUpgrade(m, WHO, NAME).id, LONG))!,
    /** What index.ts does at start-up. */
    boot: async () => {
      const finish = beginRecovery({ jobs, releases, locks });
      const log: string[] = [];
      const report = await reconcile(apps, deps.runtime, deps.caddy, upgrades, (l) => log.push(l));
      await finish();
      return { report, log };
    },
  };
}

const url = (host: string, path = "/") => `http://${host}.localhost:${deps.config.caddyPort}${path}`;
const paths = () => appPaths(deps.config.dataDir, NAME);
const account = { email: "keep@example.com", password: "keep-me-123" };

/** The app is up on `version` with its data, live build and preview, and nothing is left over. */
async function expectIntact(m: ReturnType<typeof manager>, version: string): Promise<void> {
  expect(m.apps.get(NAME)).toMatchObject({ status: "running", statusDetail: null, templateVersion: version });
  expect(await (await fetch(url(NAME))).text()).toBe(liveHtml);
  expect((await fetch(url(`${NAME}-preview`))).status).toBe(200);
  const login = await fetch(url(NAME, "/api/collections/users/auth-with-password"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identity: account.email, password: account.password }),
  });
  expect(login.status).toBe(200);
  await expectTidy();
}

async function expectTidy(): Promise<void> {
  expect(await deps.runtime.inspect(oldContainerName(NAME))).toBeNull();
  expect(existsSync(join(paths().root, "upgrade-copy"))).toBe(false);
  expect(existsSync(join(paths().root, "upgrade-copy.partial"))).toBe(false);
}

const git = (...args: string[]) =>
  run("git", args, {
    cwd: work,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
  });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-upgrade-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  await ensureImage(deps.runtime, base);
  const build = async (kind: string, lines: string) => {
    const dir = join(root, `image-${kind}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "Containerfile"), `FROM ${base.image}\n${lines}\n`);
    await deps.runtime.buildImage(dir, image(kind));
  };
  await build("good", "ENV TC_TEST_IMAGE=good");
  await build("broken", `ENTRYPOINT ["sh", "-c", "echo the agent broke >&2; exit 3"]`);
  await build("vandal", `ENTRYPOINT ["sh", "-c", "test -e /app/pb_data/data.db && rm -rf /app/pb_data/* /app/live/* && test ! -e /app/pb_data/data.db && echo gone > /app/src/index.html && exit 4"]`);

  const m = manager(registry("1.0.0", base.image));
  await (await m.apps.create(NAME, "test")).ready;
  const signup = await fetch(url(NAME, "/api/collections/users/records"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...account, passwordConfirm: account.password }),
  });
  expect(signup.status).toBe(200);
  expect((await m.releases.promote(NAME, "test")).ok).toBe(true);
  liveHtml = await (await fetch(url(NAME))).text();
  ({ clientId } = await issueTestToken(deps, {}));
  setGrants(deps.db, clientId, { createApps: false, apps: new Set([NAME]) });
  createGitToken(deps.db, NAME, { kind: "oauth", clientId });
  // An app whose name looks like the one the old container might get.
  await deps.runtime.createContainer({
    name: containerName(`${NAME}-old`),
    image: base.image,
    command: ["sleep", "600"],
    labels: { [APP_LABEL]: `${NAME}-old` },
  });
  work = join(root, "work");
  await run("git", ["clone", "--quiet", deps.repos.path(NAME), work], { env: gitEnv() });
}, LONG);

afterAll(async () => {
  for (const c of [containerName(NAME), oldContainerName(NAME), containerName(`${NAME}-old`)]) await deps.runtime.remove(c);
  for (const kind of ["good", "broken", "vandal"]) await deps.runtime.removeImage(image(kind));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("a failed upgrade puts the old container back", () => {
  it("when the new container exits at once", async () => {
    const m = manager(registry("1.1.0", image("broken")));
    expect(m.apps.get(NAME)?.updateTo).toBe("1.1.0");
    const started = Date.now();
    const job = await m.upgrade();
    expect(job).toMatchObject({ status: "failed", type: "upgrade" });
    expect(job.error).toMatch(/exited with code 3\. The app is back on 1\.0\.0\./);
    expect(job.logTail).toContain("the agent broke");
    // It noticed the exit, and did not wait for the health timeout.
    expect(Date.now() - started).toBeLessThan(120_000);
    await expectIntact(m, "1.0.0");
  }, LONG);

  it("with the original files, when the new container damaged them", async () => {
    const before = readFileSync(join(paths().src, "index.html"), "utf8");
    const m = manager(registry("1.1.0", image("vandal")));
    expect((await m.upgrade()).error).toContain("exited with code 4");
    expect(readFileSync(join(paths().src, "index.html"), "utf8")).toBe(before);
    await expectIntact(m, "1.0.0");
  }, LONG);

  it("when it is cancelled during the first start, undoing data steps in reverse", async () => {
    const calls: string[] = [];
    const step = (to: string): DataStep => ({
      template: base.id,
      to,
      up: () => Promise.resolve(void calls.push(`up ${to}`)),
      down: () => Promise.resolve(void calls.push(`down ${to}`)),
    });
    const steps = [step("1.1.0"), step("1.0.0"), step("1.0.5"), step("1.2.0")];
    const m = manager(registry("1.1.0", image("good")), { steps });
    const { id } = startUpgrade(m, WHO, NAME);
    expect(() => startUpgrade(m, WHO, NAME)).toThrow(/already waiting or running/);
    await waitFor("the first start", () => m.jobs.get(id)?.step === "first start", 120_000);
    await expect(m.apps.delete(NAME, "test")).rejects.toMatchObject({ status: 409 });
    await expect(m.apps.stop(NAME, "test")).rejects.toMatchObject({ status: 409 });
    m.jobs.cancel(id);
    expect(await m.jobs.wait(id, LONG)).toMatchObject({ status: "cancelled", error: "Cancelled. The app is back on 1.0.0." });
    expect(calls).toEqual(["up 1.0.5", "up 1.1.0", "down 1.1.0", "down 1.0.5"]);
    await expectIntact(m, "1.0.0");
  }, LONG);
});

describe("a manager that dies during an upgrade", () => {
  /** Start an upgrade that never gets past `point`. */
  async function dieAt(point: "copied" | "renamed" | "stored", templates: TemplateRegistry): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const m = manager(templates, {
        reached: (p) => (p === point ? (resolve(), new Promise(() => {})) : Promise.resolve()),
      });
      m.upgrade().then((j) => reject(new Error(`ended: ${j.error}`)), reject);
    });
  }

  it.each(["copied", "renamed"] as const)("is undone at the next start when it was only %s", async (point) => {
    const templates = registry("1.1.0", image("good"));
    await dieAt(point, templates);
    const m = manager(templates);
    expect(m.apps.get(NAME)?.status).toBe("upgrading");
    expect(await m.boot()).toMatchObject({ report: { failed: [] }, log: [`${NAME}: interrupted upgrade undone`] });
    expect(m.jobs.latest(NAME, "upgrade")).toMatchObject({ status: "failed", error: "The manager restarted during this job." });
    await expectIntact(m, "1.0.0");
  }, LONG);

  it("tries a failed undo again at the next start, and refuses to start the app until then", async () => {
    const templates = registry("1.1.0", image("good"));
    await dieAt("renamed", templates);
    const down = (): Promise<void> => Promise.reject(new Error("disk full"));
    const failing = manager(templates, { steps: [{ template: base.id, to: "1.1.0", up: () => Promise.resolve(), down }] });
    expect((await failing.boot()).report.failed).toMatchObject([{ name: NAME, error: "disk full" }]);
    expect(failing.apps.get(NAME)).toMatchObject({ status: "error" });
    expect(failing.apps.get(NAME)?.statusDetail).toContain("Restart App Toolchest to try again");
    await expect(failing.apps.start(NAME, "test")).rejects.toMatchObject({ status: 409 });

    const m = manager(templates);
    await m.boot();
    await expectIntact(m, "1.0.0");
  }, LONG);

  it("is finished at the next start when the new version was stored, and a push from meanwhile is applied", async () => {
    const templates = registry("1.1.0", image("good"));
    await dieAt("stored", templates);
    const m = manager(templates);
    appendFileSync(join(work, "index.html"), "<!-- pushed during the upgrade -->\n");
    await git("commit", "--quiet", "-am", "feat: during the upgrade");
    await git("push", "--quiet", "origin", "HEAD:main");
    await m.pushes.handle(NAME);
    expect(readFileSync(join(paths().src, "index.html"), "utf8")).not.toContain("pushed during");

    expect((await m.boot()).log).toContain(`${NAME}: interrupted upgrade finished`);
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    await waitFor("the push", async () => (await m.apps.agent(NAME).status()).syncCommit === head, 60_000);
    expect(await (await fetch(url(`${NAME}-preview`))).text()).toContain("pushed during the upgrade");
    await expectIntact(m, "1.1.0");
  }, LONG);
});

describe("a successful upgrade", () => {
  it("keeps data, live, URLs, grants and git tokens", async () => {
    const m = manager(registry("1.2.0", image("good")));
    const before = m.apps.get(NAME)!;
    const job = await m.upgrade();
    expect(job).toMatchObject({ status: "succeeded", result: { ok: true, from: "1.1.0", to: "1.2.0" } });
    await expectIntact(m, "1.2.0");
    const after = m.apps.get(NAME)!;
    expect(after).toMatchObject({ urls: before.urls, ports: before.ports, liveCommit: before.liveCommit, updateTo: null });
    expect(getGrants(deps.db, clientId).apps).toEqual(new Set([NAME]));
    expect(deps.db.select().from(gitTokens).all()).toMatchObject([{ appName: NAME, revokedAt: null }]);
    expect((await m.apps.exec(NAME, "echo $TC_TEST_IMAGE", { timeoutSec: 10 })).stdout.trim()).toBe("good");
    expect((await m.backups.list(NAME)).backups.some((b) => b.reason === "manual")).toBe(true);
    expect(() => startUpgrade(m, WHO, NAME)).toThrow(/already has the newest/);
  }, LONG);

  it("checks a stopped app and stops it again", async () => {
    const m = manager(registry("1.3.0", image("good")));
    await m.apps.stop(NAME, "test");
    expect(await m.upgrade()).toMatchObject({ status: "succeeded" });
    expect(m.apps.get(NAME)).toMatchObject({ status: "stopped", templateVersion: "1.3.0" });
    expect((await deps.runtime.inspect(containerName(NAME)))?.state).not.toBe("running");
    await expectTidy();
    await m.apps.start(NAME, "test");
    await expectIntact(m, "1.3.0");
  }, LONG);

  it("never touched the container of an app with a similar name", async () => {
    expect(await deps.runtime.inspect(containerName(`${NAME}-old`))).toMatchObject({ state: "created" });
  });
});
