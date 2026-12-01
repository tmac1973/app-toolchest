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
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

const json = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as Record<string, string>;

it("apps_create provisions an app, grants it, and app_connect's clone command works", async () => {
  const created = json(await client.callTool({ name: "apps_create", arguments: { name: NAME } }, undefined, { timeout: 200_000 }));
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
