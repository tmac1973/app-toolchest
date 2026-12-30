import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCopyData, startUpgrade } from "../jobs/operations.js";
import { git } from "../git/git.js";
import { compareVersions, DEFAULT_TEMPLATES_DIR, TemplateRegistry } from "../templates/registry.js";
import { freePort, makeDeps, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";
import { containerName, oldContainerName } from "./paths.js";
import { AppService } from "./service.js";

/**
 * Apps on template versions whose agents this repository no longer builds.
 * Their images only exist on machines that had them, so CI skips this file.
 */

const NAME = `o${process.pid}`;
const NEW = `${NAME}-new`;
let root: string;
let deps: TestDeps;
let stopCaddy: () => void;

const imageOf = (version: string) => `localhost/toolchest/web-pocketbase:${version}`;
const available: string[] = [];
{
  const { runtime } = makeDeps();
  for (const v of ["1.0.0", "1.1.0", "1.2.0", "2.0.0", "2.1.0", "2.2.0"]) if (await runtime.imageExists(imageOf(v)).catch(() => false)) available.push(v);
  await runtime.close();
}

const url = (host: string, path = "/") => `http://${host}.localhost:${deps.config.caddyPort}${path}`;

const AUTHOR = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" };
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';
const signUp = (host: string, user: string) => {
  const body = new FormData();
  for (const [k, v] of Object.entries({ email: `${user}@example.com`, password: "keep-me-123", passwordConfirm: "keep-me-123" })) body.set(k, v);
  body.set("avatar", new Blob([PICTURE], { type: "image/svg+xml" }), "me.svg");
  return fetch(url(host, "/api/collections/users/records"), { method: "POST", body });
};

/** Accounts with a file each. */
async function seed(host: string): Promise<void> {
  for (const user of ["ann", "ben", "cat"]) {
    const res = await signUp(host, user);
    expect(res.status, await res.clone().text()).toBe(200);
  }
}

/** All accounts as the superuser sees them, and the content of the first one's file. */
async function data(side: "preview" | "live") {
  const users = (await deps.apps.agent(NAME).pbRecords({ collection: "users", sort: "email" }, side)) as {
    totalItems: number;
    items: { id: string; avatar: string }[];
  };
  const { id, avatar } = users.items[0]!;
  const file = await fetch(url(side === "live" ? NAME : `${NAME}-preview`, `/api/files/users/${id}/${avatar}`));
  return { users, photo: await file.text() };
}

describe.skipIf(available.length === 0)("apps on an older template version", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "tc-old-"));
    deps = makeDeps({
      TC_DATA_DIR: join(root, "data"),
      TC_CADDY_PORT: String(await freePort()),
      TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    });
    ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
    await (await deps.apps.create(NEW, "test")).ready;
  }, 300_000);

  afterAll(async () => {
    for (const c of [containerName(NAME), oldContainerName(NAME), containerName(NEW)]) await deps.runtime.remove(c);
    await deps.runtime.close();
    stopCaddy?.();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it.each(available)("%s works beside a current app, and upgrades", async (version) => {
    const { apps, backups, releases, jobs } = deps;
    const dir = join(root, `templates-${version}`);
    cpSync(DEFAULT_TEMPLATES_DIR, dir, { recursive: true });
    const file = join(dir, "web-pocketbase", "template.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as object;
    writeFileSync(file, JSON.stringify({ ...manifest, version, image: imageOf(version) }));
    const then = new AppService({ ...deps, templates: new TemplateRegistry(dir) });
    await (await then.create(NAME, "test")).ready;

    // Everything from here on is the current manager.
    const status = await apps.agent(NAME).status();
    const split = compareVersions(version, "2.0.0") >= 0;
    expect(status.ready).toBe(compareVersions(version, "1.2.0") >= 0 ? true : undefined);
    expect(status.features.includes("split-data")).toBe(split);
    if (!split) await expect(startCopyData(deps, { actor: "admin" }, NAME)).rejects.toThrow(/still share their data/);
    await seed(NAME);
    if (split) await seed(`${NAME}-preview`);
    expect(apps.get(NAME)).toMatchObject({ templateVersion: version, updateTo: deps.templates.get("web-pocketbase").version });
    await apps.restart(NAME, "test");
    const { name } = await backups.create(NAME, "test");
    await backups.restore(NAME, name, "test");
    expect((await releases.promote(NAME, "test")).ok).toBe(true);
    for (const app of [NAME, NEW]) {
      expect((await fetch(url(`${app}-preview`))).status, app).toBe(200);
      expect((await fetch(url(app, "/api/health"))).status, app).toBe(200);
    }
    const live = await (await fetch(url(NAME))).text();
    const before = await data("live");
    expect(before).toMatchObject({ users: { totalItems: 3 }, photo: PICTURE });
    const previewBefore = await data("preview");
    if (!split) expect(previewBefore).toEqual(before);

    const job = await jobs.wait(startUpgrade(deps, { actor: "admin" }, NAME).id, 120_000);
    expect(job, job?.error ?? "").toMatchObject({ status: "succeeded" });
    expect(await apps.agent(NAME).status()).toMatchObject({ ready: true });
    expect(await (await fetch(url(NAME))).text()).toBe(live);
    // Every record and file is on both sides, and from now on they differ.
    expect(await data("live")).toEqual(before);
    expect(await data("preview")).toEqual(previewBefore);
    expect((await signUp(`${NAME}-preview`, "preview-only")).status).toBe(200);
    expect(await data("live")).toEqual(before);
    // The new agent can promote on what the step prepared.
    const repo = ["--git-dir", deps.repos.path(NAME)];
    const next = await git([...repo, "commit-tree", "main^{tree}", "-p", "main", "-m", "next"], { env: AUTHOR });
    await git([...repo, "update-ref", "refs/heads/main", next]);
    const promoted = await releases.promote(NAME, "test");
    expect(promoted.ok, promoted.error).toBe(true);
    expect(await data("live")).toEqual(before);
    expect((await backups.list(NAME)).backups.map((b) => b.name)).toContain(name);
    await apps.delete(NAME, "test");
  }, 300_000);
});
