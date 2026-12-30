import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { agentApi } from "@toolchest/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { seal } from "../crypto.js";
import { apps as appsTable } from "../db/schema.js";
import { freePort, insertAppRow, issueTestToken, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";
import { MIGRATION_EXAMPLES } from "./tools/pocketbase.js";

const AGENT_TOKEN = "agent-test-token";

let root: string;
let deps: TestDeps;
let server: Server;
const agentServers: Server[] = [];
let base: string;
let client: Client;
/** Requests the fake agent saw: "METHOD /path?query" and parsed bodies. */
const seen: { route: string; body: unknown }[] = [];
let status: agentApi.StatusResponse;

function job(over: Partial<agentApi.Job> = {}): agentApi.Job {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    type: "sync",
    status: "succeeded",
    exitCode: 0,
    error: null,
    logTail: [],
    result: null,
    queuedAt: 1,
    startedAt: 2,
    finishedAt: 3,
    ...over,
  };
}

const procs = (state: agentApi.ProcessState = "running") =>
  (["pocketbase", "vite", "caddy"] as const).map((name) => ({ name, state, pid: 1, restarts: 0, startedAt: 1 }));

/** A stand-in for the in-container agent: canned answers, every request recorded. */
function startFakeAgent(): Promise<number> {
  const agentServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      seen.push({ route: `${req.method} ${url.pathname}${url.search}`, body: raw ? JSON.parse(raw) : null });
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${AGENT_TOKEN}`) return send(401, { error: "unauthorized" });
      switch (`${req.method} ${url.pathname}`) {
        case "GET /status":
          return send(200, status);
        case "POST /restart":
          return send(200, status);
        case "GET /logs":
          return send(200, {
            lines: [
              { ts: Date.UTC(2026, 0, 1), source: "vite", stream: "stdout", text: "ready in 300 ms" },
              { ts: Date.UTC(2026, 0, 1, 0, 0, 1), source: "pocketbase", stream: "stderr", text: "migration failed" },
            ],
          });
        case "GET /pb/collections":
          return send(200, {
            items: [
              { name: "_superusers", type: "auth", system: true, fields: [] },
              {
                name: "notes",
                type: "base",
                system: false,
                listRule: "owner = @request.auth.id",
                viewRule: null,
                fields: [
                  { id: "f1", name: "id", type: "text", system: true, hidden: false, required: true, primaryKey: true },
                  { id: "f2", name: "title", type: "text", system: false, hidden: false, required: true, max: 200, min: 0 },
                  { id: "f3", name: "secret", type: "text", hidden: true },
                ],
                indexes: [],
              },
            ],
          });
        case "GET /pb/records":
          return send(200, { page: 1, perPage: 5, totalItems: 1, totalPages: 1, items: [{ id: "r1", title: "hi" }] });
        case "POST /db/query":
          return send(200, { columns: ["n"], rows: [{ n: 1 }], truncated: false });
        case "GET /pb/migrations":
          return send(200, { applied: ["1_a.js"], pending: ["2_b.js"] });
        default:
          return send(404, { error: "not found" });
      }
    });
  });
  agentServers.push(agentServer);
  return new Promise((r) => agentServer.listen(0, "127.0.0.1", () => r((agentServer.address() as AddressInfo).port)));
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };
async function call(name: string, args: Record<string, unknown> = {}, c = client) {
  const res = (await c.callTool({ name, arguments: args })) as ToolResult;
  const text = res.content[0]?.text ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // plain-text result
  }
  return { isError: res.isError === true, text, json };
}

async function connect(accessToken: string): Promise<Client> {
  const c = new Client({ name: "test-harness", version: "1.0.0" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  return c;
}

beforeAll(async () => {
  const port = await freePort();
  root = mkdtempSync(join(tmpdir(), "tc-mcp-"));
  deps = makeDeps({ TC_LISTEN: `127.0.0.1:${port}`, TC_PUBLIC_URL: `http://127.0.0.1:${port}` });
  ({ server } = await startManager(deps));
  base = `http://127.0.0.1:${port}`;
  const agentPort = await startFakeAgent();
  insertAppRow(deps, "alpha", "running");
  deps.db
    .update(appsTable)
    .set({ agentPort, agentTokenEnc: seal(deps.secretKey, AGENT_TOKEN) })
    .where(eq(appsTable.name, "alpha"))
    .run();
  insertAppRow(deps, "beta", "running");
  insertAppRow(deps, "gamma", "stopped");
  insertAppRow(deps, "simple", "running", "static");
  insertAppRow(deps, "served", "running", "node-sqlite");
  deps.db
    .update(appsTable)
    .set({ agentPort: await startFakeAgent(), agentTokenEnc: seal(deps.secretKey, AGENT_TOKEN) })
    .where(eq(appsTable.name, "served"))
    .run();
  const { accessToken } = await issueTestToken(deps, { apps: ["alpha", "gamma"] });
  client = await connect(accessToken);
});

afterEach(() => {
  seen.length = 0;
  status = { processes: procs(), currentJob: null, lastJob: null, syncCommit: null, liveCommit: null, features: [] };
  vi.restoreAllMocks();
});

afterAll(async () => {
  await client.close();
  server.close();
  for (const s of agentServers) s.close();
  rmSync(root, { recursive: true, force: true });
});

status = { processes: procs(), currentJob: null, lastJob: null, syncCommit: null, liveCommit: null, features: [] };

const APP_TOOLS = [
  "app_logs",
  "app_restart",
  "app_sync_status",
  "app_promote",
  "app_rollback",
  "app_promotions",
  "app_backup",
  "app_backups",
  "pb_collections",
  "pb_records",
  "pb_migrations",
  "app_exec",
  "preview_url",
  "preview_screenshot",
  "preview_console",
];
const minimalArgs: Record<string, Record<string, unknown>> = {
  pb_records: { collection: "notes" },
  app_exec: { command: "true" },
};

describe("MCP runtime tools", () => {
  it("lists every tool with read-only and destructive hints", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of [...APP_TOOLS, "pb_migration_example"]) expect(byName.has(name), name).toBe(true);
    for (const name of ["app_exec", "app_promote", "app_rollback"]) {
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(true);
    }
    for (const name of ["app_logs", "app_sync_status", "app_promotions", "app_backups", "pb_collections", "pb_records", "pb_migrations"]) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    }
    expect(byName.get("app_exec")?.description).toContain("Escape hatch. Prefer app_logs");
    expect(byName.get("app_sync_status")?.description).toContain("after every");
  });

  it("every app tool refuses an app outside the grant", async () => {
    for (const name of APP_TOOLS) {
      const res = await call(name, { app: "beta", ...minimalArgs[name] });
      expect(res.isError, name).toBe(true);
      expect(res.text, name).toContain("Forbidden: this connection has no grant for app 'beta'");
    }
    expect(seen).toEqual([]);
  });

  it("pb_migration_example needs no app grant", async () => {
    const { accessToken } = await issueTestToken(deps, { createApps: true });
    const bare = await connect(accessToken);
    const res = await call("pb_migration_example", { kind: "add_field" }, bare);
    expect(res.isError).toBe(false);
    expect(res.text).toContain(MIGRATION_EXAMPLES.add_field.code);
    expect(res.text).toContain("pb_migrations/");
    await bare.close();
  });

  it("agent tools tell the agent when the app is not running", async () => {
    const res = await call("app_logs", { app: "gamma" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("App 'gamma' is stopped");
  });

  it("app_logs passes the query and formats lines", async () => {
    const res = await call("app_logs", { app: "alpha", source: "vite", tail: 50, since: "2026-01-01T00:00:00Z" });
    expect(res.isError).toBe(false);
    expect(seen.map((r) => r.route)).toContain(`GET /logs?source=vite&tail=50&since=${Date.UTC(2026, 0, 1)}`);
    expect(res.text).toBe(
      "[2026-01-01T00:00:00.000Z vite] ready in 300 ms\n[2026-01-01T00:00:01.000Z pocketbase!] migration failed",
    );
    expect((await call("app_logs", { app: "alpha", tail: 5000 })).isError).toBe(true);
  });

  it("app_restart defaults to all", async () => {
    deps.apps.setPreviewCommit("alpha", "a".repeat(40));
    const res = await call("app_restart", { app: "alpha" });
    expect(seen[0]).toEqual({ route: "POST /restart", body: { process: "all" } });
    expect(res.json).toMatchObject({ restarted: "all", processes: { vite: { state: "running" } } });
    // A full restart also tells the agent again which commit the preview has.
    expect(seen.at(-1)?.route).toBe("POST /sync");
  });

  it("app_sync_status reports synced, syncing and failed", async () => {
    const sha = "a".repeat(40);
    deps.apps.setPreviewCommit("alpha", sha);
    status = { ...status, syncCommit: sha, lastJob: job() };
    expect((await call("app_sync_status", { app: "alpha" })).json).toMatchObject({ state: "synced", syncedCommit: sha });

    status = { ...status, syncCommit: "b".repeat(40), currentJob: job({ status: "running" }) };
    expect((await call("app_sync_status", { app: "alpha" })).json).toMatchObject({ state: "syncing" });

    const logTail = Array.from({ length: 80 }, (_, i) => `line ${i}`);
    status = {
      ...status,
      currentJob: null,
      lastJob: job({ status: "failed", exitCode: 1, error: "npm ci failed", logTail }),
    };
    const failed = await call("app_sync_status", { app: "alpha" });
    expect(failed.json).toMatchObject({ state: "failed", lastJob: { exitCode: 1, error: "npm ci failed" } });
    const tail = (failed.json.lastJob as { logTail: string }).logTail.split("\n");
    expect(tail).toHaveLength(50);
    expect(tail.at(-1)).toBe("line 79");
  });

  it("pb_collections hides system collections and hidden fields", async () => {
    const res = await call("pb_collections", { app: "alpha" });
    expect(res.json).toEqual({
      collections: [
        {
          name: "notes",
          type: "base",
          rules: {
            listRule: "owner = @request.auth.id",
            viewRule: null,
            createRule: null,
            updateRule: null,
            deleteRule: null,
          },
          fields: [
            { name: "id", type: "text", required: true, options: { primaryKey: true } },
            { name: "title", type: "text", required: true, options: { max: 200 } },
          ],
        },
      ],
      systemCollectionsHidden: 1,
    });
  });

  it("pb_records passes paging and caps per_page at 100", async () => {
    const res = await call("pb_records", { app: "alpha", collection: "notes", filter: "title != ''", sort: "-created", per_page: 5 });
    expect(res.json).toMatchObject({ totalItems: 1, items: [{ id: "r1" }] });
    expect(seen[0]?.route).toBe(`GET /pb/records?target=preview&collection=notes&page=1&perPage=5&filter=title+%21%3D+%27%27&sort=-created`);
    expect((await call("pb_records", { app: "alpha", collection: "notes", per_page: 101 })).isError).toBe(true);
    expect((await call("pb_records", { app: "alpha", collection: "../x" })).isError).toBe(true);
  });

  it("pb_migrations returns applied and pending", async () => {
    expect((await call("pb_migrations", { app: "alpha" })).json).toEqual({ applied: ["1_a.js"], pending: ["2_b.js"] });
  });

  it("pb_* tools read live data on request", async () => {
    seen.length = 0;
    await call("pb_records", { app: "alpha", collection: "notes", target: "live" });
    await call("pb_collections", { app: "alpha", target: "live" });
    await call("pb_migrations", { app: "alpha", target: "live" });
    expect(seen.map((r) => /target=(\w+)/.exec(r.route)?.[1])).toEqual(["live", "live", "live"]);
    expect((await call("pb_collections", { app: "alpha", target: "both" })).isError).toBe(true);
  });

  it("app_status says whether a push can change live data", async () => {
    const split = async (app: string) => ((await call("app_status", { app })).json as { split_data: boolean | null }).split_data;
    expect(await split("alpha")).toBe(false); // An agent from before 2.0.0.
    status = { ...status, features: ["cancel", "build-only", "split-data"] };
    expect(await split("alpha")).toBe(true);
  });

  it("app_logs and app_restart take the names the app's agent reports", async () => {
    const unknown = await call("app_logs", { app: "alpha", source: "nginx" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("App 'alpha' has no process 'nginx'. It has: pocketbase, vite, caddy.");
    expect((await call("app_restart", { app: "alpha", process: "job" })).isError).toBe(true);

    // Where preview and live have one each, pocketbase means both.
    status = { ...status, processes: ["pocketbase-preview", "pocketbase-live", "vite"].map((name) => ({ ...procs()[0]!, name })) };
    seen.length = 0;
    const logs = await call("app_logs", { app: "alpha", source: "pocketbase", tail: 3 });
    expect(seen.filter((r) => r.route.startsWith("GET /logs")).map((r) => r.route)).toEqual([
      "GET /logs?source=pocketbase-preview&tail=3",
      "GET /logs?source=pocketbase-live&tail=3",
    ]);
    // Both answered with the same two lines: merged by time, and only the newest three kept.
    expect(logs.text.split("\n").map((l) => l.includes("ready in"))).toEqual([true, false, false]);
    const restart = await call("app_restart", { app: "alpha", process: "pocketbase" });
    expect(seen.filter((r) => r.route === "POST /restart").map((r) => r.body)).toEqual([
      { process: "pocketbase-preview" },
      { process: "pocketbase-live" },
    ]);
    expect(restart.isError).toBe(false);
  });

  it("offers no pb_* tools to a connection that has no use for them", async () => {
    const tools = async (scope: Parameters<typeof issueTestToken>[1]) => {
      const c = await connect((await issueTestToken(deps, scope)).accessToken);
      const names = (await c.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("pb_"));
      const hint = c.getInstructions()!.includes("pb_collections");
      await c.close();
      expect(hint).toBe(names.length > 0);
      return names.length;
    };
    expect(await tools({ apps: ["simple"] })).toBe(0);
    expect(await tools({ apps: ["simple", "alpha"] })).toBe(4);
    expect(await tools({ createApps: true })).toBe(4);
  });

  it("an app without a backend: pb_* and app_backup say so, app_status and templates_list show it", async () => {
    const c = await connect((await issueTestToken(deps, { apps: ["simple", "alpha"] })).accessToken);
    const records = await call("pb_records", { app: "simple", collection: "notes" }, c);
    expect(records.isError).toBe(true);
    expect(records.text).toContain("App 'simple' does not use PocketBase (template static, backend none)");
    const backup = await call("app_backup", { app: "simple" }, c);
    expect(backup.isError).toBe(true);
    expect(backup.text).toContain("This app has no data to back up.");
    expect((await call("app_backups", { app: "simple" }, c)).json).toEqual({ app: "simple", backups: [] });
    expect((await call("app_status", { app: "simple" }, c)).json).toMatchObject({ template: "static", backend: "none" });
    expect((await call("app_status", { app: "alpha" }, c)).json).toMatchObject({ backend: "pocketbase" });
    const { templates } = (await call("templates_list", {}, c)).json as { templates: { id: string; backend: string }[] };
    expect(Object.fromEntries(templates.map((t) => [t.id, t.backend]))).toEqual({ "web-pocketbase": "pocketbase", static: "none", "node-sqlite": "sqlite" });
    await c.close();
  });

  it("db_query passes the statement on, and only connections that can use it have it", async () => {
    const c = await connect((await issueTestToken(deps, { apps: ["served", "simple"] })).accessToken);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("db_query");
    expect(names.filter((n) => n.startsWith("pb_"))).toEqual([]);
    expect(c.getInstructions()).toContain("db_query");
    seen.length = 0;
    expect((await call("db_query", { app: "served", sql: "SELECT 1 AS n" }, c)).json).toEqual({ columns: ["n"], rows: [{ n: 1 }], truncated: false });
    await call("db_query", { app: "served", sql: "SELECT 1 AS n", target: "live" }, c);
    expect(seen.map((r) => r.body)).toEqual([
      { target: "preview", sql: "SELECT 1 AS n" },
      { target: "live", sql: "SELECT 1 AS n" },
    ]);
    expect((await call("db_query", { app: "simple", sql: "SELECT 1" }, c)).text).toContain("does not use SQLite (template static, backend none)");
    expect((await call("db_query", { app: "alpha", sql: "SELECT 1" }, c)).text).toContain("Forbidden");
    await c.close();
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("db_query");
  });

  it("app_exec cuts long output to its tail and reports timeouts", async () => {
    const spy = vi
      .spyOn(deps.apps, "exec")
      .mockResolvedValue({ exitCode: 124, stdout: "x".repeat(25_000) + "END", stderr: "" });
    const res = await call("app_exec", { app: "alpha", command: "yes", timeout_sec: 5 });
    expect(spy).toHaveBeenCalledWith("alpha", "yes", { cwd: "/app/src", timeoutSec: 5 });
    expect(res.json.exitCode).toBe(124);
    expect(res.json.note).toContain("5 s");
    const out = res.json.stdout as string;
    expect(out.endsWith("END")).toBe(true);
    expect(out).toContain("earlier characters cut");
    expect(out.length).toBeLessThan(20_100);
    expect((await call("app_exec", { app: "alpha", command: "true", timeout_sec: 601 })).isError).toBe(true);
  });

  it("app_exec is gone from the tools and the instructions when the owner switched it off", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    expect(client.getInstructions()).toContain("app_exec");
    deps.config.allowExec = false;
    try {
      const c = await connect(accessToken);
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("app_exec");
      expect(names).toContain("app_logs");
      expect(c.getInstructions()).not.toContain("app_exec");
      expect(c.getInstructions()).toContain("app_promote publishes main");
      expect((await call("app_exec", { app: "alpha", command: "true" }, c).catch(() => ({ isError: true }))).isError).toBe(true);
      await c.close();
    } finally {
      deps.config.allowExec = true;
    }
  });

  it("app_exec on a stopped app explains why", async () => {
    const res = await call("app_exec", { app: "gamma", command: "true" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('App "gamma" is stopped');
  });

  it("preview tools keep to the app's own site and need a running app", async () => {
    const urls = await call("preview_url", { app: "alpha" });
    expect(urls.json.previewUrl).toMatch(/^http:\/\/alpha-preview\./);
    expect(urls.json.liveUrl).toMatch(/^http:\/\/alpha\./);
    for (const path of ["//evil.com/", "http://evil.com/", "evil"]) {
      const res = await call("preview_console", { app: "alpha", path });
      expect(res.isError, path).toBe(true);
      expect(res.text, path).toContain("path must");
    }
    const stopped = await call("preview_screenshot", { app: "gamma" });
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain("App 'gamma' is stopped");
    const tooMany = await call("preview_console", { app: "alpha", actions: Array.from({ length: 21 }, () => ({ wait: 1 })) });
    expect(tooMany.isError).toBe(true);
    const evalAction = await call("preview_console", { app: "alpha", actions: [{ evaluate: "fetch('x')" }] });
    expect(evalAction.isError).toBe(true);
    const live = await call("preview_screenshot", { app: "alpha", target: "live", actions: [{ click: "#buy" }] });
    expect(live.isError).toBe(true);
    expect(live.text).toContain("only work on the preview");
    expect(deps.browser.running).toBe(false);
  });

  it("app_promote and app_backup report app errors as tool errors", async () => {
    const promote = await call("app_promote", { app: "gamma" });
    expect(promote.isError).toBe(true);
    expect(promote.text).toContain("start it first");
    const promotions = await call("app_promotions", { app: "alpha" });
    expect(promotions.json).toEqual({ app: "alpha", promotions: [] });
  });
});

describe.each([
  ["web-pocketbase", "alpha"],
  ["static", "simple"],
  ["node-sqlite", "served"],
])("AGENTS.md of %s", (template, app) => {
  let agentsMd: string;
  let client: Client;

  beforeAll(async () => {
    agentsMd = readFileSync(join(deps.templates.get(template).starterDir, "AGENTS.md"), "utf8");
    // Sees only what an app on this template needs.
    client = await connect((await issueTestToken(deps, { apps: [app] })).accessToken);
  });
  afterAll(() => client.close());

  it("names only tools the server has", async () => {
    const { tools } = await client.listTools();
    const names = new Set(tools.map((t) => t.name));
    const mentioned = [...agentsMd.matchAll(/`((?!job_id`)(?:app|apps|db|job|pb|preview)_[a-z_]+)`/g)].map((m) => m[1]!);
    expect(mentioned.length).toBeGreaterThan(10);
    expect(mentioned.filter((n) => !names.has(n))).toEqual([]);
  });

  it("mentions every tool an agent uses after cloning", async () => {
    const { tools } = await client.listTools();
    // Used before AGENTS.md exists in the clone; the server instructions cover them.
    // Used before there is a clone to read it in. apps_lookup is for programs.
    const beforeClone = new Set(["apps_lookup", "apps_create", "apps_list", "app_connect", "templates_list", "template_guide"]);
    const missing = tools.map((t) => t.name).filter((n) => !beforeClone.has(n) && !agentsMd.includes(`\`${n}\``));
    expect(missing).toEqual([]);
  });

  it.runIf(template === "static")("does not mention PocketBase", () => {
    expect(agentsMd).not.toMatch(/pocketbase|pb_|migration/i);
  });

  it.runIf(template === "web-pocketbase")("shows the same notes migration as pb_migration_example", () => {
    expect(agentsMd).toContain(MIGRATION_EXAMPLES.create_collection.code.trimEnd());
  });
});
