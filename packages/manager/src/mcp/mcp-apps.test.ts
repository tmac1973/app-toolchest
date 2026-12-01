import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
