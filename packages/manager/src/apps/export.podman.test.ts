import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitEnv } from "../git/git.js";
import { startCreate, startExport, startPromote } from "../jobs/operations.js";
import type { JobView } from "../jobs/service.js";
import { freePort, makeDeps, startTestCaddy, waitFor, type TestDeps } from "../testing/stack.test-helper.js";
import { containerName, exportsDir } from "./paths.js";

/** Exports an app of each template and runs the bundle with nothing but its own files. */

const TEMPLATES = ["web-pocketbase", "static", "node-sqlite"];
const nameOf = (template: string) => `x${process.pid}-${template.slice(0, 3)}`;
const WHO = { actor: "test" };
let root: string;
let deps: TestDeps;
let stopCaddy: () => void;

const sh = promisify(execFile);
const podman = async (...args: string[]) => (await sh("podman", args)).stdout.trim();
const live = (app: string, path: string) => `http://${app}.localhost:${deps.config.caddyPort}${path}`;
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function finish(job: JobView): Promise<JobView> {
  const ended = await deps.jobs.wait(job.id, 300_000);
  return ended!;
}
async function ok(job: JobView): Promise<void> {
  const ended = await finish(job);
  expect(ended, `${ended.error}\n${ended.logTail}`).toMatchObject({ status: "succeeded" });
}

/** Commit files to an app's repository, without the preview, and promote them. */
async function release(app: string, files: Record<string, string>): Promise<void> {
  const dir = mkdtempSync(join(root, "clone-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd: dir, env: gitEnv(), stdio: "pipe" });
  git("clone", "--quiet", deps.repos.path(app), ".");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git("add", "--all");
  git("commit", "--quiet", "-m", "change");
  git("push", "--quiet", "origin", "HEAD:main");
  await ok((await startPromote(deps, WHO, app)).job);
}

const leftovers = async (app: string) => ({
  containers: (await podman("ps", "-a", "--format", "{{.Names}}")).split("\n").filter((n) => n.startsWith("tc-export-") && n.endsWith(app)),
  images: (await podman("images", "--format", "{{.Repository}}")).split("\n").filter((n) => n === `localhost/${app}`),
  work: existsSync(join(deps.config.dataDir, "exports", ".work", app)),
});
const NOTHING = { containers: [], images: [], work: false };

/** Unpack the bundle elsewhere, load its image and start it as its README says. */
async function runBundle(app: string) {
  const { file } = deps.exports.latest(app)!;
  const to = mkdtempSync(join(root, "elsewhere-"));
  await sh("tar", ["-xzf", deps.exports.path(app, file), "-C", to]);
  const dir = join(to, file.replace(/\.tar\.gz$/, ""));
  const port = await freePort();
  writeFileSync(join(dir, ".env"), `PORT=127.0.0.1:${port}\n`);
  await podman("load", "-i", join(dir, "image.tar"));
  const { image } = JSON.parse(readFileSync(join(dir, "export.json"), "utf8")) as { image: string };
  const compose = (...args: string[]) => sh("podman-compose", args, { cwd: dir });
  const url = `http://127.0.0.1:${port}`;
  const up = async () => {
    await compose("up", "-d");
    await waitFor("the exported app", async () => (await fetch(url)).status === 200, 60_000);
  };
  await up();
  return {
    dir,
    url,
    image,
    compose,
    up,
    async down() {
      await compose("down", "--volumes");
      await podman("rmi", image);
    },
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-export-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  await Promise.all(
    TEMPLATES.map(async (template) => {
      const app = nameOf(template);
      await ok(await startCreate(deps, WHO, app, { template }));
      await ok((await startPromote(deps, WHO, app)).job);
    }),
  );
}, 400_000);

afterAll(async () => {
  for (const t of TEMPLATES) await deps.runtime.remove(containerName(nameOf(t)));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("export", () => {
  it.each(TEMPLATES)("%s: the bundle runs without App Toolchest and starts without data", async (template) => {
    const app = nameOf(template);
    const dangling = () => podman("images", "--filter", "dangling=true", "--quiet", "--no-trunc");
    if (template === "node-sqlite") await fetch(live(app, "/api/clicks"), { method: "POST" });
    const before = new Set((await dangling()).split("\n"));
    await ok(startExport(deps, WHO, app, false));
    expect(await leftovers(app)).toEqual(NOTHING);
    // Stages of the build are not kept. Other test files may build at the same time, so look for ours by content.
    for (const id of (await dangling()).split("\n").filter((i) => i && !before.has(i))) {
      expect(await podman("image", "inspect", "--format", "{{.Config.WorkingDir}}", id).catch(() => "")).not.toBe("/build");
    }
    expect(statSync(deps.exports.path(app, deps.exports.latest(app)!.file)).mode & 0o777).toBe(0o600);

    const b = await runBundle(app);
    try {
      expect(readdirSync(b.dir).sort()).toEqual([".env", "README.md", "compose.yaml", "export.json", "image.tar"]);
      expect(JSON.parse(readFileSync(join(b.dir, "export.json"), "utf8"))).toMatchObject({
        app,
        commit: deps.apps.get(app)!.liveCommit,
        template,
        data: false,
      });
      const page = await (await fetch(b.url)).text();
      expect(page).toBe(await (await fetch(live(app, "/"))).text());
      const script = /src="([^"]+\.js)"/.exec(page)![1]!;
      expect((await fetch(b.url + script)).headers.get("content-type")).toContain("javascript");
      expect((await fetch(`${b.url}/some/page`)).status).toBe(200);
      expect(await podman("image", "inspect", "--format", "{{.Config.User}}", b.image)).toBe("1000:1000");

      if (template === "node-sqlite") {
        expect(await (await fetch(`${b.url}/api/clicks`)).json()).toEqual({ count: 0 });
        await fetch(`${b.url}/api/clicks`, { method: "POST" });
        // The volume outlives the container.
        await b.compose("down");
        await b.up();
        expect(await (await fetch(`${b.url}/api/clicks`)).json()).toEqual({ count: 1 });
      }
    } finally {
      await b.down();
    }
  }, 400_000);

  it("web-pocketbase with data: users can sign in, and nothing of App Toolchest is left", async () => {
    const app = nameOf("web-pocketbase");
    const user = { email: "user@example.com", password: "a-long-password" };
    const signIn = (base: string) => fetch(`${base}/api/collections/users/auth-with-password`, json({ identity: user.email, password: user.password }));
    expect((await fetch(live(app, "/api/collections/users/records"), json({ ...user, passwordConfirm: user.password }))).status).toBe(200);
    const before = (await (await signIn(live(app, ""))).json()) as { token: string };
    await ok(startExport(deps, WHO, app, true));
    expect(await leftovers(app)).toEqual(NOTHING);

    const b = await runBundle(app);
    try {
      expect(readFileSync(join(b.dir, "README.md"), "utf8")).toContain("password hashes");
      const files = readdirSync(join(b.dir, "data"));
      expect(files).toContain("data.db");
      expect(files.filter((f) => f === "backups" || f.startsWith("auxiliary.db") || f.startsWith(".tc-"))).toEqual([]);
      const own = deps.apps.superuserOf(app);
      expect(readFileSync(join(b.dir, "data", "data.db")).includes(own)).toBe(false);

      const signedIn = await signIn(b.url);
      expect(signedIn.status).toBe(200);
      const { token } = (await signedIn.json()) as { token: string };
      const refresh = (t: string) => fetch(`${b.url}/api/collections/users/auth-refresh`, { method: "POST", headers: { authorization: t } });
      expect((await refresh(token)).status).toBe(200);
      expect((await refresh(before.token)).status).toBe(401);

      // The README's command makes the first superuser, who then sees that there is no other.
      await b.compose("exec", "app", "pocketbase", "superuser", "upsert", "me@example.com", "my-long-password", "--dir=/data");
      const me = (await (await fetch(`${b.url}/api/collections/_superusers/auth-with-password`, json({ identity: "me@example.com", password: "my-long-password" }))).json()) as { token: string };
      const asMe = async (path: string) => (await fetch(b.url + path, { headers: { authorization: me.token } })).json() as Promise<{ items: { email: string }[] }>;
      expect((await asMe("/api/collections/_superusers/records")).items.map((s) => s.email)).toEqual(["me@example.com"]);
      // Request logs start afresh and work.
      expect((await asMe("/api/logs")).items).toBeInstanceOf(Array);

      // A second start leaves the volume alone.
      await b.compose("down");
      await b.up();
      expect((await fetch(`${b.url}/api/collections/_superusers/auth-with-password`, json({ identity: "me@example.com", password: "my-long-password" }))).status).toBe(200);
    } finally {
      await b.down();
    }
  }, 400_000);

  it("node-sqlite with data: it starts with the live data", async () => {
    const app = nameOf("node-sqlite");
    await fetch(live(app, "/api/clicks"), { method: "POST" });
    const there = await (await fetch(live(app, "/api/clicks"))).json();
    await ok(startExport(deps, WHO, app, true));
    const b = await runBundle(app);
    try {
      expect(await (await fetch(`${b.url}/api/clicks`)).json()).toEqual(there);
      expect((await fetch(`${b.url}/api/clicks`, { method: "POST" })).status).toBe(200);
    } finally {
      await b.down();
    }
  }, 400_000);

  it("makes no bundle when it is cancelled, and keeps the one from before", async () => {
    const app = nameOf("static");
    const earlier = deps.exports.latest(app);
    const job = startExport(deps, WHO, app, false);
    await waitFor("the build", () => deps.jobs.get(job.id)?.step === "image");
    deps.jobs.cancel(job.id);
    expect(await finish(job)).toMatchObject({ status: "cancelled" });
    expect(await leftovers(app)).toEqual(NOTHING);
    expect(deps.exports.latest(app)).toEqual(earlier);
  }, 200_000);

  it("makes no bundle that contains the agent token", async () => {
    const app = nameOf("static");
    const token = deps.apps.secretsOf(app)["agent token"]!;
    await release(app, { "public/leak.txt": `token=${token}` });
    const ended = await finish(startExport(deps, WHO, app, false));
    expect(ended.status).toBe("failed");
    expect(ended.error).toMatch(/agent token, in image\.tar!.*leak\.txt/);
    expect(ended.error).not.toContain(token);
    expect(await leftovers(app)).toEqual(NOTHING);
    expect(deps.exports.latest(app)?.file).not.toContain(deps.apps.get(app)!.liveCommit!.slice(0, 7));
  }, 300_000);

  it("makes no bundle of an app that does not start on its own, and says why", async () => {
    const app = nameOf("node-sqlite");
    const source = readFileSync(join(deps.templates.get("node-sqlite").starterDir, "server/index.ts"), "utf8");
    await release(app, { "server/index.ts": `if (process.env.PUBLIC_DIR) throw new Error("only works on App Toolchest");\n${source}` });
    const ended = await finish(startExport(deps, WHO, app, false));
    expect(ended).toMatchObject({ status: "failed", step: "start check" });
    expect(ended.error).toContain("does not run on its own");
    expect(ended.logTail).toContain("only works on App Toolchest");
    expect(await leftovers(app)).toEqual(NOTHING);
    expect(deps.exports.latest(app)?.file).not.toContain(deps.apps.get(app)!.liveCommit!.slice(0, 7));

    await deps.apps.delete(app, "test");
    expect(existsSync(exportsDir(deps.config.dataDir, app))).toBe(false);
  }, 300_000);
});
