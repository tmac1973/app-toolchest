import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitEnv } from "../git/git.js";
import { freePort, makeDeps, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";
import { containerName } from "./paths.js";

const NAME = `r${process.pid}`;

let root: string;
let deps: TestDeps;
let stopCaddy: () => void;
let work: string;

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: work,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    encoding: "utf8",
  }).trim();

/** Edit src/main.ts in the working clone, commit and push to the app's repo. Returns the sha. */
function commitMain(edit: (src: string) => string, message: string): string {
  const main = join(work, "src", "main.ts");
  writeFileSync(main, edit(readFileSync(main, "utf8")));
  git("commit", "--quiet", "-am", message);
  git("push", "--quiet", "origin", "main");
  return git("rev-parse", "HEAD");
}

/** The live site's text: index.html plus its JS bundle. */
async function liveText(): Promise<{ status: number; text: string }> {
  const base = `http://${NAME}.localhost:${deps.config.caddyPort}`;
  const res = await fetch(`${base}/`);
  const html = await res.text();
  if (!res.ok) return { status: res.status, text: html };
  const src = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
  const js = src ? await (await fetch(`${base}${src}`)).text() : "";
  return { status: res.status, text: html + js };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-releases-int-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  await (await deps.apps.create(NAME, "test")).ready;
  work = join(root, "work");
  execFileSync("git", ["clone", "--quiet", deps.repos.path(NAME), work], { env: gitEnv() });
}, 300_000);

afterAll(async () => {
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

describe("promote and rollback with a real container", () => {
  it("live answers 503 before the first promote", async () => {
    expect((await liveText()).status).toBe(503);
  });

  it("promote builds main, serves it on live and takes a backup first", async () => {
    commitMain((s) => s.replace("Your app is running", "Release one"), "feat: release one");
    const result = await deps.releases.promote(NAME, "test");
    expect(result.ok, result.error).toBe(true);
    expect(result.promotion.backupName).toMatch(/^promote-\d{8}-\d{6}-\d{3}\.zip$/);

    const live = await liveText();
    expect(live.status).toBe(200);
    expect(live.text).toContain("Release one");
    const { backups } = await deps.backups.list(NAME);
    expect(backups.map((b) => b.name)).toContain(result.promotion.backupName);
  }, 180_000);

  it("a TypeScript error fails the promote and leaves live unchanged", async () => {
    commitMain((s) => `${s}\nconst broken: number = "not a number";\nconsole.log(broken);\n`, "break the build");
    const result = await deps.releases.promote(NAME, "test");
    expect(result).toMatchObject({ ok: false, failedAt: "build" });
    expect(result.promotion.logTail).toMatch(/TS2322|not assignable/);
    expect((await liveText()).text).toContain("Release one");
  }, 180_000);

  it("a fix promotes, and rollback brings the previous build back", async () => {
    const fixed = commitMain(
      (s) => s.replace(/\nconst broken[\s\S]*$/, "\n").replace("Release one", "Release two"),
      "fix and release two",
    );
    const result = await deps.releases.promote(NAME, "test");
    expect(result.ok, result.error).toBe(true);
    expect(deps.apps.get(NAME)?.liveCommit).toBe(fixed);
    expect((await liveText()).text).toContain("Release two");

    await deps.releases.rollback(NAME, "test");
    const live = await liveText();
    expect(live.text).toContain("Release one");
    expect(live.text).not.toContain("Release two");
    expect(deps.releases.list(NAME).map((p) => p.status)).toEqual(["superseded", "failed", "live"]);
  }, 180_000);
});

describe("backup and restore with real PocketBase", () => {
  const api = (path: string, init?: RequestInit) =>
    fetch(`http://${NAME}.localhost:${deps.config.caddyPort}/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...init?.headers },
    });
  const userCount = async () =>
    ((await deps.apps.agent(NAME).pbRecords({ collection: "users" }, "live")) as { totalItems: number }).totalItems;

  it("a deleted record comes back after a restore", async () => {
    const email = "restore-test@example.test";
    const password = "restore-test-password";
    const created = await api("/collections/users/records", {
      method: "POST",
      body: JSON.stringify({ email, password, passwordConfirm: password }),
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const { id } = (await created.json()) as { id: string };
    expect(await userCount()).toBe(1);

    const backup = await deps.backups.create(NAME, "test");

    const auth = (await (
      await api("/collections/users/auth-with-password", {
        method: "POST",
        body: JSON.stringify({ identity: email, password }),
      })
    ).json()) as { token: string };
    const del = await api(`/collections/users/records/${id}`, {
      method: "DELETE",
      headers: { authorization: auth.token },
    });
    expect(del.status).toBe(204);
    expect(await userCount()).toBe(0);

    await deps.backups.restore(NAME, backup.name, "test");
    expect(await userCount()).toBe(1);
  }, 180_000);
});
