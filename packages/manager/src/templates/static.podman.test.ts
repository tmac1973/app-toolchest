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

/** An app on the static template through MCP: create, push, look, promote, roll back. */

const NAME = `s${process.pid}`;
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

async function push(title: string): Promise<string> {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: work,
      env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
      encoding: "utf8",
    }).trim();
  const file = join(work, "src", "main.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace(/<h1>.*<\/h1>/, `<h1>${title}</h1>`));
  git("commit", "--quiet", "-am", title);
  git("push", "--quiet", "origin", "HEAD:main");
  await deps.pushes.handle(NAME);
  return git("rev-parse", "HEAD");
}

const promote = async () => finish((await call("app_promote", { app: NAME })).json.job_id);
const live = (path = "/") => fetch(`http://${NAME}.localhost:${deps.config.caddyPort}${path}`);

/** The built script holds the title. */
async function liveHas(title: string): Promise<boolean> {
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(await (await live()).text())?.[1];
  return (await (await live(script)).text()).includes(title);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-static-"));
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
  const created = await call("apps_create", { name: NAME, template: "static" });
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

describe("static template", () => {
  it("runs only vite and caddy, and stores nothing", async () => {
    expect((await call("app_status", { app: NAME })).json).toMatchObject({ template: "static", backend: "none", split_data: true });
    const { processes } = await deps.apps.agent(NAME).status();
    expect(processes.map((p) => p.name).sort()).toEqual(["caddy", "vite"]);
    const { stdout } = await deps.apps.exec(NAME, "cat /proc/[0-9]*/comm; command -v pocketbase || echo absent", { cwd: "/app", timeoutSec: 20 });
    expect(stdout).toContain("caddy");
    expect(stdout).not.toContain("pocketbase");
    expect(stdout).toContain("absent");
    expect((await live()).status).toBe(503);
    expect((await live("/_toolchest/health")).status).toBe(200);
  }, 60_000);

  it("pushes, shows a screenshot, promotes and rolls back", async () => {
    const one = await push("First version");
    const shot = await call("preview_screenshot", { app: NAME });
    expect(shot.json).toMatchObject({ ok: true });
    expect(shot.image?.data?.length).toBeGreaterThan(1000);
    expect(await promote()).toMatchObject({ status: "succeeded", error: null });
    expect(await liveHas("First version")).toBe(true);
    expect((await live("/any/client/route")).status).toBe(200);

    const two = await push("Second version");
    expect(await promote()).toMatchObject({ status: "succeeded", error: null });
    expect(await liveHas("Second version")).toBe(true);
    expect((await call("app_status", { app: NAME })).json).toMatchObject({ previewCommit: two, liveCommit: two });

    await call("app_rollback", { app: NAME });
    expect(await liveHas("First version")).toBe(true);
    expect((await call("app_status", { app: NAME })).json).toMatchObject({ liveCommit: one });
    expect((await call("app_backups", { app: NAME })).json).toEqual({ app: NAME, backups: [] });
  }, 300_000);
});
