import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitEnv } from "../git/git.js";
import { startCopyData, startPromote } from "../jobs/operations.js";
import { freePort, makeDeps, startTestCaddy, waitFor, type TestDeps } from "../testing/stack.test-helper.js";
import { appPaths, containerName, type AppPaths } from "./paths.js";

/** Preview and live data with real PocketBase: what a push, a promote, a failure and a crash do to each. */

const NAME = `d${process.pid}`;
const LONG = 180_000;
const WHO = { actor: "admin" };
type Side = "preview" | "live";

let root: string;
let deps: TestDeps;
let stopCaddy: () => void;
let work: string;
let paths: AppPaths;

const url = (side: Side, path = "/") =>
  `http://${NAME}${side === "preview" ? "-preview" : ""}.localhost:${deps.config.caddyPort}${path}`;
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: work,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    encoding: "utf8",
  }).trim();

/** Commit these files (null deletes), push, and optionally wait for the preview. Every commit changes the site's title. */
async function push(title: string, files: Record<string, string | null>, sync = true): Promise<string> {
  const index = join(work, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace(/<title>.*<\/title>/, `<title>${title}</title>`));
  mkdirSync(join(work, "pb_migrations"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (content === null) rmSync(join(work, name));
    else writeFileSync(join(work, name), content);
  }
  git("add", "--all");
  git("commit", "--quiet", "-m", title);
  git("push", "--quiet", "origin", "HEAD:main");
  if (sync) await deps.pushes.handle(NAME);
  return git("rev-parse", "HEAD");
}

const promote = () => deps.releases.promote(NAME, "test");

async function notes(side: Side): Promise<Record<string, unknown>[]> {
  const res = await fetch(url(side, "/api/collections/notes/records?sort=title"));
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Record<string, unknown>[] }).items;
}
const titles = async (side: Side) => (await notes(side)).map((n) => n.title);

async function add(side: Side, record: Record<string, string>): Promise<void> {
  const res = await fetch(url(side, "/api/collections/notes/records"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(record),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

const liveTitle = async () => /<title>(.*)<\/title>/.exec(await (await fetch(url("live"))).text())?.[1];

/** Live serves this release, runs its migrations, and has these notes; nothing of an activation is left. */
async function expectLive(title: string, commit: string, expected: string[]): Promise<void> {
  await deps.apps.waitHealthy(NAME, 60_000);
  expect(await liveTitle()).toBe(title);
  expect(await titles("live")).toEqual(expected);
  expect((await deps.apps.agent(NAME).status()).liveCommit).toBe(commit);
  expect(deps.apps.get(NAME)?.liveCommit).toBe(commit);
  const files = readdirSync(join(paths.live, "backend", commit, "pb_migrations")).filter((f) => f.endsWith(".js"));
  expect(await deps.apps.agent(NAME).pbMigrations("live")).toEqual({ applied: files.sort(), pending: [] });
  for (const left of [".activating", "data-rollback"]) expect(existsSync(join(paths.live, left)), left).toBe(false);
}

const CREATE = `migrate((app) => {
  app.save(new Collection({ type: "base", name: "notes", listRule: "", viewRule: "", createRule: "", updateRule: "", deleteRule: "",
    fields: [{ type: "text", name: "title" }, { type: "text", name: "secret" }] }));
}, (app) => {});`;
const DROP = `migrate((app) => {
  const c = app.findCollectionByNameOrId("notes");
  c.fields.removeByName("secret");
  app.save(c);
}, (app) => {});`;
/** Deletes every note, then does \`then\`. */
const wipe = (then: string) => `migrate((app) => {
  app.db().newQuery("DELETE FROM notes").execute();
  ${then}
}, (app) => {});`;

let one: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-live-data-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  await (await deps.apps.create(NAME, "test")).ready;
  paths = appPaths(deps.config.dataDir, NAME);
  work = join(root, "work");
  execFileSync("git", ["clone", "--quiet", deps.repos.path(NAME), work], { env: gitEnv() });
  one = await push("one", { "pb_migrations/1_create.js": CREATE });
  await waitFor("the notes collection", async () => (await fetch(url("preview", "/api/collections/notes/records"))).ok, 60_000);
  // Live has nothing of it until the promote.
  expect((await fetch(url("live", "/api/collections/notes/records"))).status).toBe(404);
  const first = await promote();
  expect(first.ok, first.error).toBe(true);
  await add("live", { title: "customer", secret: "s3cret" });
  await add("preview", { title: "test", secret: "x" });
}, 300_000);

afterAll(async () => {
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("live data with real PocketBase", () => {
  it("cannot be read from preview, or the other way round", async () => {
    expect(await titles("preview")).toEqual(["test"]);
    await expectLive("one", one, ["customer"]);
    // Neither the migrations nor the hooks are served.
    expect(await (await fetch(url("live", "/backend/pb_migrations/1_create.js"))).text()).not.toContain("migrate(");
  });

  it("a promote whose migration throws goes back at once, and says why", async () => {
    await push("bad", { "pb_migrations/2_bad.js": wipe('throw new Error("boom in migration");') }, false);
    const result = await promote();
    expect(result).toMatchObject({ ok: false, failedAt: "activate", promotion: { status: "failed" } });
    expect(result.promotion.logTail).toContain("boom in migration");
    await expectLive("one", one, ["customer"]);
  }, LONG);

  it("a cancelled promote goes back while the new version starts", async () => {
    await push("slow", { "pb_migrations/2_bad.js": wipe("sleep(60000);") }, false);
    const { job } = await startPromote(deps, WHO, NAME);
    await waitFor("the activation", () => existsSync(join(paths.live, ".activating")), 120_000);
    deps.jobs.cancel(job.id);
    expect(await deps.jobs.wait(job.id, 60_000)).toMatchObject({ status: "cancelled", result: { failedAt: "activate" } });
    await expectLive("one", one, ["customer"]);
  }, LONG);

  it("a container killed during the migration comes back with the old version", async () => {
    // Still the slow migration from above.
    const running = promote();
    await waitFor("the activation", () => existsSync(join(paths.live, ".activating")), 120_000);
    await waitFor("the migration", async () => (await deps.apps.agent(NAME).status()).processes.some((p) => p.name === "pocketbase-live" && p.state === "running"));
    execFileSync("podman", ["kill", containerName(NAME)], { stdio: "ignore" });
    await deps.runtime.start(containerName(NAME));
    expect(await running).toMatchObject({ ok: false });
    await expectLive("one", one, ["customer"]);
  }, LONG);

  it("a push that deletes a field changes preview only; the promote changes live, after a backup", async () => {
    await push("two", { "pb_migrations/2_bad.js": null, "pb_migrations/3_drop.js": DROP });
    await waitFor("the field to go", async () => !("secret" in (await notes("preview"))[0]!), 60_000);
    expect(await notes("live")).toMatchObject([{ title: "customer", secret: "s3cret" }]);

    const saved = join(root, "saved");
    cpSync(paths.pb_data, saved, { recursive: true, filter: (p) => !p.endsWith("/backups") });
    const result = await promote();
    expect(result.ok, result.error).toBe(true);
    expect((await notes("live"))[0]).not.toHaveProperty("secret");
    const two = result.promotion.commit;

    // A container that dies in the instant between the switch and the end of the job leaves exactly this.
    for (const switched of [true, false]) {
      await deps.apps.stop(NAME, "test");
      cpSync(saved, join(paths.live, "data-rollback"), { recursive: true });
      writeFileSync(join(paths.live, ".activating"), JSON.stringify({ from: one, to: two }));
      if (!switched) execFileSync("ln", ["-sfn", `releases/${one}`, join(paths.live, "current")]);
      deps.db.run(`UPDATE apps SET live_commit = '${one}' WHERE name = '${NAME}'`);
      await deps.apps.start(NAME, "test");
      expect(await notes("live")).toMatchObject([{ secret: "s3cret" }]);
      await expectLive("one", one, ["customer"]);
    }

    // The way forward still works, and the backup from before it has the field.
    const again = await promote();
    expect(again.ok, again.error).toBe(true);
    expect((await notes("live"))[0]).not.toHaveProperty("secret");
    await deps.backups.restore(NAME, again.promotion.backupName!, "test");
    // Restored data gets the live release's migrations again, so the field goes once more.
    await expectLive("two", two, ["customer"]);
  }, 300_000);

  it("a rollback across that migration starts the older code on the newer data", async () => {
    await add("live", { title: "later" });
    await deps.releases.rollback(NAME, "test");
    await expectLive("one", one, ["customer", "later"]);
    expect((await notes("live"))[0]).not.toHaveProperty("secret");
  }, LONG);

  it("copies live data to preview, and preview stays separate", async () => {
    const job = await startCopyData(deps, WHO, NAME);
    expect(await deps.jobs.wait(job.id, 60_000)).toMatchObject({ status: "succeeded", error: null });
    expect(await titles("preview")).toEqual(["customer", "later"]);
    await add("preview", { title: "only here" });
    expect(await titles("live")).toEqual(["customer", "later"]);
    expect(readdirSync(paths.pb_data_preview)).not.toContain(".incoming");
    expect((await deps.backups.list(NAME)).backups.some((b) => b.name.startsWith("copy-"))).toBe(false);
  }, LONG);
});
