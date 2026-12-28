import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { gitEnv } from "../git/git.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";

/** An app with its own Node server and SQLite, through MCP: each side has its data, and failures and restores put it back. */

const NAME = `n${process.pid}`;
type Side = "preview" | "live";
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let client: Client;
let work: string;

interface Content {
  type: string;
  text?: string;
  data?: string;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Content[] };
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  return { json: JSON.parse(text) as Record<string, unknown>, image: res.content.find((c) => c.type === "image") };
}

async function finish(jobId: unknown): Promise<Record<string, unknown>> {
  for (;;) {
    const { json } = await call("job_status", { job_id: jobId });
    if (json.status !== "queued" && json.status !== "running") return json;
  }
}

async function push(message: string, files: Record<string, string>, sync = true): Promise<void> {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: work,
      env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(work, name), content);
  git("add", "--all");
  git("commit", "--quiet", "-m", message);
  git("push", "--quiet", "origin", "HEAD:main");
  if (!sync) return;
  await deps.pushes.handle(NAME);
  let state: Record<string, unknown>;
  do state = (await call("app_sync_status", { app: NAME })).json;
  while (state.state === "syncing");
  expect(state, JSON.stringify(state)).toMatchObject({ state: "synced" });
}

const promote = async () => finish((await call("app_promote", { app: NAME })).json.job_id);
const url = (side: Side, path = "/") => `http://${NAME}${side === "preview" ? "-preview" : ""}.localhost:${deps.config.caddyPort}${path}`;

async function notes(side: Side): Promise<string[]> {
  const res = await fetch(url(side, "/api/notes"));
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { title: string }[]).map((n) => n.title);
}
async function add(side: Side, title: string): Promise<void> {
  const res = await fetch(url(side, "/api/notes"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
  expect(res.status, await res.clone().text()).toBe(201);
}
const query = async (target: Side, sql: string) => (await call("db_query", { app: NAME, target, sql })).json.rows;

/** The examples in AGENTS.md: a route pair and the migration for it. */
const example = (language: "ts" | "sql") => {
  const guide = readFileSync(join(deps.templates.get("node-sqlite").starterDir, "AGENTS.md"), "utf8");
  return new RegExp("```" + language + "\n([^]*?)```").exec(guide)![1]!;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-sqlite-"));
  const port = await freePort();
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_LISTEN: `127.0.0.1:${port}`,
    TC_PUBLIC_URL: `http://127.0.0.1:${port}`,
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  ({ server } = await startManager(deps));
  const { accessToken } = await issueTestToken(deps, { createApps: true });
  client = new Client({ name: "test-harness", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  const created = await call("apps_create", { name: NAME, template: "node-sqlite" });
  expect(await finish(created.json.job_id)).toMatchObject({ error: null, status: "succeeded" });
  work = join(root, "work");
  execFileSync("git", ["clone", "--quiet", deps.repos.path(NAME), work], { env: gitEnv() });
}, 300_000);

afterAll(async () => {
  await client?.close();
  server?.close();
  await deps.browser.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("node-sqlite template", () => {
  it("serves the starter, with live off until the first promote", async () => {
    expect((await call("app_status", { app: NAME })).json).toMatchObject({ template: "node-sqlite", backend: "sqlite", split_data: true });
    const { processes } = await deps.apps.agent(NAME).status();
    expect(Object.fromEntries(processes.map((p) => [p.name, p.state]))).toEqual({
      "server-preview": "running",
      "server-live": "stopped",
      vite: "running",
      caddy: "running",
    });
    expect(await (await fetch(url("preview", "/api/clicks"), { method: "POST" })).json()).toEqual({ count: 1 });
    for (const path of ["/", "/api/clicks"]) expect((await fetch(url("live", path))).status, path).toBe(503);
    const shot = await call("preview_screenshot", { app: NAME });
    expect(shot.json).toMatchObject({ ok: true });
  }, 60_000);

  it("runs the example of AGENTS.md, and keeps both databases apart across a restart", async () => {
    const server = join(work, "server", "index.ts");
    const code = readFileSync(server, "utf8").replace('app.all("/api/*"', () => `${example("ts")}\napp.all("/api/*"`);
    await push("notes", { "server/index.ts": code, "migrations/0002_create_notes.sql": example("sql") });
    await add("preview", "on preview");
    const promoted = await promote();
    expect(promoted, JSON.stringify(promoted)).toMatchObject({ status: "succeeded" });
    expect(await notes("live")).toEqual([]);
    await add("live", "on live");
    await deps.apps.restart(NAME, "test");
    expect(await notes("preview")).toEqual(["on preview"]);
    expect(await notes("live")).toEqual(["on live"]);
    expect(await query("live", "SELECT title FROM notes")).toEqual([{ title: "on live" }]);
    expect(await query("preview", "SELECT title FROM notes")).toEqual([{ title: "on preview" }]);
    await expect(query("live", "DELETE FROM notes")).rejects.toThrow(/can only read/);
    // The frontend's routes are the frontend's, and server code is not served.
    expect((await fetch(url("live", "/some/route"))).status).toBe(200);
    expect(await (await fetch(url("live", "/backend/server/index.ts"))).text()).not.toContain("hono");
  }, 300_000);

  it("a promote whose migration fails leaves live as it was", async () => {
    const before = deps.apps.get(NAME)!.liveCommit;
    await push("bad", { "migrations/0003_bad.sql": "DELETE FROM notes;\nINSERT INTO nowhere VALUES (1);\n" }, false);
    const job = await promote();
    expect(job).toMatchObject({ status: "failed", result: { failedAt: "activate" } });
    expect(job.log_tail).toContain("migrations/0003_bad.sql failed");
    expect(await notes("live")).toEqual(["on live"]);
    expect((await call("app_status", { app: NAME })).json).toMatchObject({ liveCommit: before });
  }, 300_000);

  it("a restored backup brings deleted rows back, and live data can be copied to preview", async () => {
    const backup = await deps.backups.create(NAME, "test");
    expect(backup.name).toMatch(/\.tar\.gz$/);
    await add("live", "after the backup");
    await deps.backups.restore(NAME, backup.name, "test");
    expect(await notes("live")).toEqual(["on live"]);

    await push("fixed", { "migrations/0003_bad.sql": "UPDATE notes SET title = title || '!';\n" });
    expect(await notes("preview")).toEqual(["on preview!"]);
    await deps.backups.copyToPreview(NAME, "test");
    expect(await notes("preview")).toEqual(["on live!"]);
    expect(await notes("live")).toEqual(["on live"]);
  }, 300_000);
});
