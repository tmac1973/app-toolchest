import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { gitEnv } from "../git/git.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";

const NAME = `m${process.pid}`;
const OTHER = `n${process.pid}`;
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let client: Client;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-mcp-"));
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
}, 30_000);

afterAll(async () => {
  await client?.close();
  server?.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.remove(containerName(OTHER));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

const json = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as Record<string, string>;

/** apps_create, then job_status until the app is ready. Returns the job's result. */
async function create(name: string): Promise<Record<string, string>> {
  const started = json(await client.callTool({ name: "apps_create", arguments: { name } }));
  for (;;) {
    const job = json(await client.callTool({ name: "job_status", arguments: { job_id: started.job_id } }));
    if (job.status === "queued" || job.status === "running") continue;
    expect(job).toMatchObject({ status: "succeeded", error: null });
    return job.result as unknown as Record<string, string>;
  }
}

it("apps_create provisions an app, grants it, and app_connect's clone command works", async () => {
  const created = await create(NAME);
  expect(created).toMatchObject({ name: NAME, status: "running" });
  expect(created.next_step).toContain("app_connect");

  const listed = json(await client.callTool({ name: "apps_list", arguments: {} }));
  expect(JSON.stringify(listed)).toContain(NAME);

  const conn = json(await client.callTool({ name: "app_connect", arguments: { app: NAME } }));
  // Run the clone command exactly as an agent would, in a fresh directory.
  const work = mkdtempSync(join(root, "agent-"));
  await promisify(execFile)("sh", ["-c", conn.clone_command!], { cwd: work, env: gitEnv() });
  expect(existsSync(join(work, NAME, "AGENTS.md"))).toBe(true);
  const { stdout } = await promisify(execFile)("git", ["remote"], { cwd: join(work, NAME), env: gitEnv() });
  expect(stdout.trim()).toBe("toolchest");
}, 240_000);

it("keeps a client granted one app out of every other app, over MCP and git", async () => {
  await create(OTHER);
  const { accessToken } = await issueTestToken(deps, { apps: [OTHER] }, "Only other");
  const narrow = new Client({ name: "narrow", version: "1.0.0" });
  await narrow.connect(
    new StreamableHTTPClientTransport(new URL(`${deps.config.publicUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  try {
    const text = (r: unknown) => (r as { isError?: boolean; content: { text: string }[] });
    const own = text(await narrow.callTool({ name: "app_status", arguments: { app: OTHER } }));
    expect(own.isError).toBeFalsy();
    for (const [name, args] of [
      ["app_status", { app: NAME }],
      ["app_logs", { app: NAME }],
      ["app_connect", { app: NAME }],
      ["preview_url", { app: NAME }],
      ["apps_create", { name: "sneaky" }],
    ] as const) {
      const r = text(await narrow.callTool({ name, arguments: args }));
      expect(r.isError, name).toBe(true);
    }
    const listed = text(await narrow.callTool({ name: "apps_list", arguments: {} })).content[0]!.text;
    expect(listed).toContain(OTHER);
    expect(listed).not.toContain(NAME);

    // The narrow client's git token clones its own app but not the other one.
    const conn = json(await narrow.callTool({ name: "app_connect", arguments: { app: OTHER } }));
    const ownUrl = /clone -o toolchest (\S+)/.exec(conn.clone_command!)![1]!;
    const otherUrl = ownUrl.replace(`/${OTHER}.git`, `/${NAME}.git`);
    const run = promisify(execFile);
    await run("git", ["ls-remote", ownUrl], { env: gitEnv() });
    await expect(run("git", ["ls-remote", otherUrl], { env: gitEnv() })).rejects.toThrow(/40[13]|Authentication failed|denied/i);
  } finally {
    await narrow.close();
  }
}, 240_000);
