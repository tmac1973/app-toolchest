import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName } from "../apps/paths.js";
import { gitEnv } from "../git/git.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";
import { MIGRATION_EXAMPLES } from "./tools/pocketbase.js";

/**
 * The agent's whole loop through MCP against a real container: push
 * migrations, watch the sync, inspect PocketBase, break and fix npm ci,
 * exec, promote twice and roll back.
 *
 * Git runs async: clone and push talk HTTP to the manager in this same
 * process, so a sync child process would deadlock the event loop.
 */

const NAME = `t${process.pid}`;
const LONG = { timeout: 600_000 };
let root: string;
let deps: TestDeps;
let server: Server;
let stopCaddy: () => void;
let client: Client;
let work: string;

const run = promisify(execFile);
const git = async (...args: string[]) =>
  (
    await run("git", args, {
      cwd: work,
      env: gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" }),
    })
  ).stdout.trim();

async function commitAndPush(message: string): Promise<string> {
  await git("add", "-A");
  await git("commit", "--quiet", "-m", message);
  await git("push", "--quiet", "toolchest", "main");
  return git("rev-parse", "HEAD");
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };
async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args }, undefined, LONG)) as ToolResult;
  const text = res.content[0]?.text ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // plain text
  }
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  return { text, json };
}

/** Poll app_sync_status until the push of `sha` is applied or has failed. */
async function waitSync(sha: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 240_000;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = (await call("app_sync_status", { app: NAME })).json;
    if (last.previewCommit === sha && last.state !== "syncing") return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`sync of ${sha} did not finish: ${JSON.stringify(last)}`);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-mcp-rt-"));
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
  const created = await call("apps_create", { name: NAME });
  expect(created.json.status).toBe("running");
  const conn = (await call("app_connect", { app: NAME })).json as { clone_command: string };
  await run("sh", ["-c", conn.clone_command], { cwd: root, env: gitEnv() });
  work = join(root, NAME);
}, 300_000);

afterAll(async () => {
  await client?.close();
  server?.close();
  await deps.runtime.remove(containerName(NAME));
  await deps.runtime.close();
  stopCaddy?.();
  rmSync(root, { recursive: true, force: true });
});

describe("MCP runtime tools against a real app", () => {
  it(
    "applies the example migrations from a push and shows them in pb_*",
    async () => {
      mkdirSync(join(work, "pb_migrations"), { recursive: true });
      for (const ex of Object.values(MIGRATION_EXAMPLES)) writeFileSync(join(work, ex.file), ex.code);
      const sha = await commitAndPush("feat: notes collection");

      const sync = await waitSync(sha);
      expect(sync).toMatchObject({ state: "synced", syncedCommit: sha, mainHead: sha });

      const migrations = (await call("pb_migrations", { app: NAME })).json as { applied: string[]; pending: string[] };
      expect(migrations.pending).toEqual([]);
      for (const ex of Object.values(MIGRATION_EXAMPLES)) {
        expect(migrations.applied).toContain(ex.file.replace("pb_migrations/", ""));
      }

      const { collections } = (await call("pb_collections", { app: NAME })).json as {
        collections: { name: string; rules: Record<string, string | null>; fields: { name: string; type: string }[] }[];
      };
      const notes = collections.find((c) => c.name === "notes");
      expect(notes?.fields.map((f) => `${f.name}:${f.type}`)).toEqual(
        expect.arrayContaining(["title:text", "owner:relation", "done:bool", "priority:number", "color:select"]),
      );
      expect(notes?.rules.listRule).toBe("owner = @request.auth.id");
      expect(collections.find((c) => c.name === "users")?.rules.listRule).toBe("@request.auth.id != ''");
      expect(collections.some((c) => c.name.startsWith("_"))).toBe(false);

      const records = (await call("pb_records", { app: NAME, collection: "notes", per_page: 5 })).json;
      expect(records).toMatchObject({ totalItems: 0, items: [] });

      const logs = await call("app_logs", { app: NAME, source: "pocketbase", tail: 50 });
      expect(logs.text).toMatch(/\[\S+ pocketbase!?\] /);
    },
    LONG.timeout,
  );

  it(
    "shows a failed npm ci in app_sync_status, then recovers",
    async () => {
      // The classic mistake: a dependency added to package.json without `npm install`.
      // A whitespace change to the lockfile makes the agent run npm ci, which refuses.
      const pkgPath = join(work, "package.json");
      const lockPath = join(work, "package-lock.json");
      const goodPkg = readFileSync(pkgPath, "utf8");
      const goodLock = readFileSync(lockPath, "utf8");
      const pkg = JSON.parse(goodPkg) as { dependencies?: Record<string, string> };
      pkg.dependencies = { ...pkg.dependencies, "left-pad": "1.3.0" };
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      writeFileSync(lockPath, goodLock.replace(/\n$/, "") + "\n\n");
      const bad = await commitAndPush("chore: dependency without lockfile");

      const failed = await waitSync(bad);
      expect(failed.state).toBe("failed");
      const lastJob = failed.lastJob as { type: string; status: string; logTail: string };
      expect(lastJob).toMatchObject({ type: "sync", status: "failed" });
      expect(lastJob.logTail).toMatch(/npm (ci|error)/i);

      writeFileSync(pkgPath, goodPkg);
      writeFileSync(lockPath, goodLock);
      const fixed = await commitAndPush("fix: restore lockfile");
      expect(await waitSync(fixed)).toMatchObject({ state: "synced" });
    },
    LONG.timeout,
  );

  it(
    "app_exec runs in the container and app_restart restarts a process",
    async () => {
      const node = (await call("app_exec", { app: NAME, command: "node -v && pwd" })).json;
      expect(node.exitCode).toBe(0);
      expect(node.stdout).toMatch(/^v26\.[\s\S]*\/app\/src\n?$/);

      const slow = (await call("app_exec", { app: NAME, command: "sleep 30", timeout_sec: 1 })).json;
      expect(slow.exitCode).toBe(124);

      const restarted = (await call("app_restart", { app: NAME, process: "vite" })).json;
      expect(restarted).toMatchObject({ restarted: "vite", processes: { vite: { state: "running" } } });
    },
    LONG.timeout,
  );

  it(
    "promotes twice, rolls back, and lists promotions and backups",
    async () => {
      const first = await call("app_promote", { app: NAME });
      expect(first.json).toMatchObject({ ok: true, promotion: { status: "live" } });
      const firstId = (first.json.promotion as { id: number }).id;

      const main = join(work, "src", "main.ts");
      writeFileSync(main, `${readFileSync(main, "utf8")}\nconsole.log("release two");\n`);
      const two = await commitAndPush("feat: release two");
      await waitSync(two);
      const second = await call("app_promote", { app: NAME });
      expect(second.json).toMatchObject({ ok: true, promotion: { commit: two, status: "live" } });

      const rolled = await call("app_rollback", { app: NAME });
      expect(rolled.json).toMatchObject({ ok: true, live: { id: firstId, status: "live" } });
      expect(deps.apps.get(NAME)?.liveCommit).toBe((first.json.promotion as { commit: string }).commit);

      const { promotions } = (await call("app_promotions", { app: NAME })).json as {
        promotions: { id: number; status: string; backup: string | null }[];
      };
      expect(promotions.map((p) => p.status)).toEqual(["superseded", "live"]);
      expect(promotions.every((p) => p.backup)).toBe(true);

      await call("app_backup", { app: NAME });
      const { backups } = (await call("app_backups", { app: NAME })).json as { backups: { reason: string }[] };
      expect(backups.map((b) => b.reason).sort()).toEqual(["manual", "promote", "promote"]);
    },
    LONG.timeout,
  );
});
