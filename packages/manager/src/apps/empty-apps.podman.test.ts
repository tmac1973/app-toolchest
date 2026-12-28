import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName } from "./paths.js";
import { gitEnv } from "../git/git.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";

/** Existing projects pushed to empty apps, through MCP and git over HTTP. */

const TEMPLATES = ["web-pocketbase", "static", "node-sqlite"];
const nameOf = (template: string) => `e${process.pid}-${template.slice(0, 3)}`;
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let client: Client;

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

const syncStatus = async (app: string) => (await call("app_sync_status", { app })).json as { state: string; lastJob: { error: string | null } | null };
async function synced(app: string) {
  for (;;) {
    const s = await syncStatus(app);
    if (s.state !== "syncing") return s;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
/** Over HTTP, as a client does it. Does not block: the server that answers runs in this process. */
const push = (dir: string, ...args: string[]) =>
  promisify(execFile)("git", ["push", ...args, "toolchest", "HEAD:main"], { cwd: dir, env: gitEnv() });

function commit(dir: string, message: string, files: Record<string, string | Buffer> = {}): void {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  gitIn(dir, "add", "--all");
  gitIn(dir, "commit", "--quiet", "-m", message);
}

/** A project with a history of its own: a branch called trunk, a merge, and more than fits in one HTTP chunk. */
function project(template: string): string {
  const dir = join(root, `project-${template}`);
  gitIn(root, "init", "--quiet", "--initial-branch", "trunk", dir);
  commit(dir, "first", { "README.md": "An older project" });
  gitIn(dir, "checkout", "--quiet", "-b", "side");
  commit(dir, "assets", { "big.bin": randomBytes(3_000_000) });
  gitIn(dir, "checkout", "--quiet", "trunk");
  cpSync(deps.templates.get(template).starterDir, dir, { recursive: true });
  rmSync(join(dir, "AGENTS.md"));
  commit(dir, "app");
  gitIn(dir, "merge", "--quiet", "--no-edit", "side");
  return dir;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-empty-"));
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
  await Promise.all(
    TEMPLATES.map(async (template) => {
      const { json } = await call("apps_create", { name: nameOf(template), template, empty: true });
      expect(await finish(json.job_id)).toMatchObject({ error: null, status: "succeeded" });
    }),
  );
}, 300_000);

afterAll(async () => {
  await client?.close();
  server?.close();
  await deps.browser.close();
  for (const t of TEMPLATES) await deps.runtime.remove(containerName(nameOf(t)));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("empty apps", () => {
  it.each(TEMPLATES)("%s: takes a project with its history, and promotes it", async (template) => {
    const app = nameOf(template);
    expect(await syncStatus(app)).toMatchObject({ state: "waiting_for_first_push", lastJob: null });
    // The container may restart before the first push.
    await deps.apps.restart(app, "test");
    expect(deps.apps.get(app)).toMatchObject({ status: "running", previewCommit: null });

    const dir = project(template);
    const { json } = await call("app_connect", { app });
    expect(json).not.toHaveProperty("clone_command");
    execFileSync("sh", ["-c", json.add_remote_command as string], { cwd: dir });
    await push(dir);
    expect(await synced(app)).toMatchObject({ state: "synced" });
    const head = gitIn(dir, "rev-parse", "HEAD");
    expect(deps.apps.get(app)).toMatchObject({ previewCommit: head });
    expect((await call("preview_console", { app })).json).toMatchObject({ ok: true });
    expect((await call("app_connect", { app })).json).toHaveProperty("clone_command");
    // It brought no AGENTS.md, so agents still get the template's.
    const guide = await client.readResource({ uri: `toolchest://apps/${app}/AGENTS.md` });
    expect(guide.contents[0]).toMatchObject({ text: expect.stringContaining("# Working on this app") as string });

    const promoted = await finish((await call("app_promote", { app })).json.job_id);
    expect(promoted, JSON.stringify(promoted)).toMatchObject({ status: "succeeded" });
    expect((await fetch(`http://${app}.localhost:${deps.config.caddyPort}/`)).status).toBe(200);
  }, 300_000);

  it("names what a push lacks, takes the fix, and refuses a force push", async () => {
    const app = nameOf("static");
    const dir = join(root, "project-static");
    const pkg = readFileSync(join(dir, "package.json"), "utf8");
    commit(dir, "no dev script", { "package.json": pkg.replace('"dev"', '"start"') });
    await push(dir);
    const failed = await synced(app);
    expect(failed.state).toBe("failed");
    expect(failed.lastJob?.error).toContain('package.json has no "dev" script');

    const config = readFileSync(join(dir, "vite.config.ts"), "utf8");
    commit(dir, "no server block", { "package.json": pkg, "vite.config.ts": 'import { defineConfig } from "vite";\nexport default defineConfig({});\n' });
    await push(dir);
    // Vite was still running and restarts itself on the new config; a fresh container shows the problem for certain.
    await synced(app);
    await expect(deps.apps.restart(app, "test")).rejects.toThrow(/does not answer on port 5173.*host: true/);

    commit(dir, "fixed", { "vite.config.ts": config });
    await push(dir);
    await deps.apps.start(app, "test");
    expect(await synced(app)).toMatchObject({ state: "synced" });

    gitIn(dir, "commit", "--quiet", "--amend", "-m", "rewritten");
    await expect(push(dir, "--force")).rejects.toThrow(/non-fast-forward/);
  }, 300_000);
});
