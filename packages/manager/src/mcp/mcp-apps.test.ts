import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { like } from "drizzle-orm";
import { auditLog } from "../db/schema.js";
import { gitAuthorized } from "../git/auth.js";
import { freePort, insertAppRow, issueTestToken, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";

let deps: TestDeps;
let server: Server;
let base: string;

async function connect(accessToken: string): Promise<Client> {
  const client = new Client({ name: "test-harness", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  return client;
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = res.content[0]?.text ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain-text result (errors)
  }
  return { isError: res.isError === true, text, json: json as Record<string, unknown> };
}

const basic = (token: string) => `Basic ${Buffer.from(`toolchest:${token}`).toString("base64")}`;

beforeAll(async () => {
  const port = await freePort();
  deps = makeDeps({ TC_LISTEN: `127.0.0.1:${port}`, TC_PUBLIC_URL: `http://127.0.0.1:${port}` });
  ({ server } = await startManager(deps));
  base = `http://127.0.0.1:${port}`;
  insertAppRow(deps, "alpha");
  insertAppRow(deps, "beta");
});

afterAll(() => server.close());

describe("MCP server", () => {
  it("lists the app tools and gives workflow instructions", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["app_connect", "app_status", "apps_create", "apps_list"]));
    expect(tools.every((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name))).toBe(true);
    expect(tools.find((t) => t.name === "apps_list")?.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toContain("git push toolchest main");
    await client.close();
  });

  it("apps_list shows only granted apps", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const res = await call(client, "apps_list");
    expect(res.json).toMatchObject({ canCreateApps: false, apps: [{ name: "alpha", status: "stopped" }] });
    expect((res.json.apps as unknown[]).length).toBe(1);
    await client.close();
  });

  it("refuses apps outside the grant and creation without the create grant", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const status = await call(client, "app_status", { app: "beta" });
    expect(status.isError).toBe(true);
    expect(status.text).toContain("Forbidden: this connection has no grant for app 'beta'");
    const create = await call(client, "apps_create", { name: "newapp" });
    expect(create.isError).toBe(true);
    expect(create.text).toContain("may not create apps");
    expect(deps.apps.get("newapp")).toBeNull();
    await client.close();
  });

  it("app_status reports a granted app", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const res = await call(client, "app_status", { app: "alpha" });
    expect(res.isError).toBe(false);
    expect(res.json).toMatchObject({ app: "alpha", status: "stopped", liveCommit: null, lastPromotion: null });
    await client.close();
  });

  it("app_connect issues a git token for that app only, which dies with the client", async () => {
    const { accessToken, clientId } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const res = await call(client, "app_connect", { app: "alpha" });
    const token = res.json.token as string;
    expect(token).toMatch(/^tcg_/);
    expect(res.json).toMatchObject({
      git_url: `${base}/git/alpha.git`,
      remote_name: "toolchest",
      clone_command: `git -c credential.helper= clone -o toolchest http://toolchest:${token}@127.0.0.1:${new URL(base).port}/git/alpha.git alpha`,
      agents_md_resource: "toolchest://apps/alpha/AGENTS.md",
    });
    expect(gitAuthorized(deps.db, "alpha", basic(token))).toBe(true);
    expect(gitAuthorized(deps.db, "beta", basic(token))).toBe(false);

    deps.oauth.revokeClient(clientId, "test");
    expect(gitAuthorized(deps.db, "alpha", basic(token))).toBe(false);
    await expect(client.listTools()).rejects.toThrow();
  });

  it("app_connect with replace revokes only the caller's own tokens for that app", async () => {
    const mine = await issueTestToken(deps, { apps: ["alpha", "beta"] });
    const other = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(mine.accessToken);
    const otherClient = await connect(other.accessToken);
    const token = async (c: Client, app: string, replace?: boolean) =>
      (await call(c, "app_connect", { app, ...(replace ? { replace } : {}) })).json.token as string;
    const old = await token(client, "alpha");
    const beta = await token(client, "beta");
    const theirs = await token(otherClient, "alpha");
    const second = await token(client, "alpha");
    expect(gitAuthorized(deps.db, "alpha", basic(old))).toBe(true);
    const fresh = await token(client, "alpha", true);
    expect([old, second, fresh, theirs].map((t) => gitAuthorized(deps.db, "alpha", basic(t)))).toEqual([false, false, true, true]);
    expect(gitAuthorized(deps.db, "beta", basic(beta))).toBe(true);
    await client.close();
    await otherClient.close();
  });

  it("job_status and job_cancel follow who started the job and who holds a grant", async () => {
    const owner = await issueTestToken(deps, { apps: ["alpha"] });
    const colleague = await issueTestToken(deps, { apps: ["alpha"] });
    const stranger = await issueTestToken(deps, { apps: ["beta"] });
    const [a, b, c] = await Promise.all([owner, colleague, stranger].map((t) => connect(t.accessToken)));
    const job = deps.jobs.start(
      { type: "promote", app: "alpha", actor: `client:${owner.clientId}`, clientId: owner.clientId },
      (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("stopped")))),
    );
    const args = { job_id: job.id };
    expect((await call(b!, "job_status", { ...args, wait_sec: 0 })).json).toMatchObject({ status: "running", app: "alpha", type: "promote" });
    expect((await call(c!, "job_status", { ...args, wait_sec: 0 })).text).toContain("No job");
    expect((await call(b!, "job_cancel", args)).text).toContain("did not start that job");
    expect((await call(c!, "job_cancel", args)).text).toContain("No job");
    expect((await call(a!, "job_status", { ...args, wait_sec: 41 })).isError).toBe(true);
    expect((await call(a!, "job_cancel", args)).json).toMatchObject({ status: "running", cancel_requested: true });
    expect((await call(a!, "job_status", args)).json).toMatchObject({ status: "cancelled" });
    await Promise.all([a, b, c].map((x) => x!.close()));
  });

  it("apps_create checks the name and template before it starts a job", async () => {
    const { accessToken } = await issueTestToken(deps, { createApps: true });
    const client = await connect(accessToken);
    expect((await call(client, "apps_create", { name: "alpha" })).text).toContain("already exists");
    expect((await call(client, "apps_create", { name: "fresh", template: "nope" })).text).toContain('Unknown template "nope"');
    expect(deps.apps.get("fresh")).toBeNull();
    expect((await call(client, "templates_list")).json).toMatchObject({
      templates: [
        { id: "node-sqlite", backend: "sqlite" },
        { id: "static", backend: "none" },
        { id: "web-pocketbase", title: "Web app with PocketBase", supports_empty: true },
      ],
    });
    await client.close();
  });

  it("/api/info identifies the server without a token", async () => {
    const res = await fetch(`${base}/api/info`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "app-toolchest", version: expect.any(String) as string, mcp_url: `${base}/mcp`, server_id: expect.stringMatching(/^[0-9a-f]{32}$/) as string, tls: "none" });
  });

  it("removing an app grant revokes that client's git tokens for the app", async () => {
    const { accessToken, clientId } = await issueTestToken(deps, { apps: ["alpha", "beta"] });
    const client = await connect(accessToken);
    const a = (await call(client, "app_connect", { app: "alpha" })).json.token as string;
    const b = (await call(client, "app_connect", { app: "beta" })).json.token as string;
    const { setGrants } = await import("../oauth/grants.js");
    setGrants(deps.db, clientId, { createApps: false, apps: new Set(["beta"]) });
    expect(gitAuthorized(deps.db, "alpha", basic(a))).toBe(false);
    expect(gitAuthorized(deps.db, "beta", basic(b))).toBe(true);
    await client.close();
  });

  it("app_connect for an empty app explains the first push instead of cloning", async () => {
    vi.spyOn(deps.repos, "isEmpty").mockResolvedValueOnce(true);
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const { json } = await call(client, "app_connect", { app: "alpha" });
    expect(json).not.toHaveProperty("clone_command");
    expect(json.add_remote_command).toMatch(/^git remote add toolchest http/);
    expect((json.notes as string[])[0]).toContain('template_guide with template "web-pocketbase"');
    await client.close();
  });

  it("template_guide returns the checklist and the template's AGENTS.md", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: [] });
    const client = await connect(accessToken);
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const { id, contract } of deps.templates.list()) {
      const { text } = await call(client, "template_guide", { template: id });
      expect(text).toContain(`# Bringing an existing project to the ${id} template`);
      expect(text.indexOf("# Working on this app")).toBeGreaterThan(text.indexOf("## Required files"));
      const adapt = readFileSync(deps.templates.get(id).adaptFile, "utf8");
      for (const name of [...contract.files, ...contract.scripts]) expect(adapt).toContain(`\`${name}\``);
      // pb_* tools are only listed for connections that can use them.
      const mentioned = [...adapt.matchAll(/`((?:app|apps|job|preview|templates|template)_[a-z_]+)`/g)].map((m) => m[1]!);
      expect(mentioned.filter((n) => !tools.has(n))).toEqual([]);
    }
    const db = readFileSync(join(deps.templates.get("node-sqlite").starterDir, "server", "db.ts"), "utf8");
    expect(readFileSync(deps.templates.get("node-sqlite").adaptFile, "utf8")).toContain(db.trim());
    expect((await call(client, "template_guide", { template: "nope" })).text).toContain("Unknown template");
    await client.close();
  });

  it("serves AGENTS.md resources and hides ungranted apps", async () => {
    const { accessToken } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining(["toolchest://templates/web-pocketbase/AGENTS.md", "toolchest://apps/alpha/AGENTS.md"]),
    );
    expect(resources.some((r) => r.uri.includes("/beta/"))).toBe(false);
    const tpl = await client.readResource({ uri: "toolchest://templates/web-pocketbase/AGENTS.md" });
    expect((tpl.contents[0] as { text: string }).text).toContain("# Working on this app");
    // Nothing was pushed to it yet, so it gets the starter's.
    expect(await client.readResource({ uri: "toolchest://apps/alpha/AGENTS.md" })).toMatchObject({ contents: [{ text: (tpl.contents[0] as { text: string }).text }] });
    await expect(client.readResource({ uri: "toolchest://apps/beta/AGENTS.md" })).rejects.toThrow(/Forbidden/);
    await client.close();
  });

  it("audits tool calls as the client", async () => {
    const { accessToken, clientId } = await issueTestToken(deps, { apps: ["alpha"] });
    const client = await connect(accessToken);
    await call(client, "app_status", { app: "alpha" });
    await call(client, "app_status", { app: "beta" });
    const rows = deps.db.select().from(auditLog).where(like(auditLog.action, "mcp.%")).all();
    const mine = rows.filter((r) => r.actor === `client:${clientId}`);
    expect(mine.map((r) => [r.action, r.appName, r.detail?.error ? "error" : "ok"])).toEqual([
      ["mcp.app_status", "alpha", "ok"],
      ["mcp.app_status", "beta", "error"],
    ]);
    await client.close();
  });
});
