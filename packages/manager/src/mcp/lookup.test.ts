import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { apps } from "../db/schema.js";
import { setGrants } from "../oauth/grants.js";
import { freePort, insertAppRow, issueTestToken, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";

let deps: TestDeps;
let server: Server;
let base: string;
const clients: Client[] = [];

beforeAll(async () => {
  const listen = `127.0.0.1:${await freePort()}`;
  base = `http://${listen}`;
  deps = makeDeps({ TC_LISTEN: listen, TC_PUBLIC_URL: base });
  // Apps are claimed as usual, but nothing is built.
  vi.spyOn(deps.apps, "provision").mockResolvedValue(undefined);
  ({ server } = await startManager(deps));
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  server.close();
});

async function connect(grants: { createApps?: boolean; apps?: string[] }) {
  const { accessToken, clientId } = await issueTestToken(deps, grants);
  const client = new Client({ name: "test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return res.isError ? { error: text } : (JSON.parse(text) as Record<string, unknown>);
  };
  return { call, clientId };
}
const remove = (name: string) => deps.db.delete(apps).where(eq(apps.name, name)).run();

describe("app ids and apps_lookup", () => {
  it("finds an app by its id and by the request that made it", async () => {
    const { call } = await connect({ createApps: true });
    const made = await call("apps_create", { name: "first", template: "static", request_id: "r-1" });
    expect(made.app_id).toMatch(/^[0-9a-f]{32}$/);
    const found = { result: "exists", app: "first", app_id: made.app_id, status: "creating" };
    expect(await call("apps_lookup", { app_id: made.app_id })).toEqual(found);
    expect(await call("apps_lookup", { request_id: "r-1" })).toEqual(found);
    expect((await call("apps_list")).apps).toMatchObject([{ name: "first", app_id: made.app_id }]);
    expect(await call("app_status", { app: "first" })).toMatchObject({ app_id: made.app_id });
  });

  it("tells a deleted app from a new one with its name", async () => {
    const { call } = await connect({ createApps: true });
    const old = await call("apps_create", { name: "again", template: "static", request_id: "r-1" });
    remove("again");
    expect(await call("apps_lookup", { app_id: old.app_id })).toEqual({ result: "gone" });
    expect(await call("apps_lookup", { request_id: "r-1" })).toEqual({ result: "unknown" });
    const next = await call("apps_create", { name: "again", template: "static", request_id: "r-2" });
    expect(next.app_id).not.toBe(old.app_id);
    expect(await call("apps_lookup", { app_id: old.app_id })).toEqual({ result: "gone" });
    expect(await call("apps_lookup", { request_id: "r-1" })).toEqual({ result: "unknown" });
  });

  it("says when the grant is gone but the app is not, without its name", async () => {
    const { call, clientId } = await connect({ createApps: true });
    const { app_id } = await call("apps_create", { name: "withdrawn", template: "static", request_id: "r-1" });
    setGrants(deps.db, clientId, { createApps: true, apps: new Set() });
    expect(await call("apps_lookup", { app_id })).toEqual({ result: "no_access", app_id });
    expect(await call("apps_lookup", { request_id: "r-1" })).toEqual({ result: "no_access", app_id });
  });

  it("keeps each connection's request ids to itself", async () => {
    const a = await connect({ createApps: true });
    const b = await connect({ createApps: true });
    await a.call("apps_create", { name: "of-a", template: "static", request_id: "same" });
    expect(await b.call("apps_lookup", { request_id: "same" })).toEqual({ result: "unknown" });
    expect(await b.call("apps_create", { name: "of-b", template: "static", request_id: "same" })).toMatchObject({ app: "of-b" });
    expect(await a.call("apps_lookup", { request_id: "same" })).toMatchObject({ app: "of-a" });
  });

  it("refuses a request id that made an app before, and leaves no trace of the second", async () => {
    const { call } = await connect({ createApps: true });
    await call("apps_create", { name: "once", template: "static", request_id: "r-1" });
    for (const name of ["once", "twice"]) {
      expect((await call("apps_create", { name, template: "static", request_id: "r-1" })).error).toContain('used before, for the app "once"');
    }
    expect(deps.apps.get("twice")).toBeNull();
    const both = await Promise.all(["left", "right"].map((name) => call("apps_create", { name, template: "static", request_id: "r-2" })));
    expect(both.filter((r) => r.error)).toHaveLength(1);
  });

  it("is only for connections that may create apps, and wants one id", async () => {
    insertAppRow(deps, "granted");
    const narrow = await connect({ apps: ["granted"] });
    expect((await narrow.call("apps_lookup", { app_id: deps.apps.get("granted")!.id })).error).toContain("may not create apps");
    const { call } = await connect({ createApps: true });
    expect((await call("apps_lookup")).error).toContain("either app_id or request_id");
    expect((await call("apps_lookup", { app_id: "a", request_id: "b" })).error).toContain("either app_id or request_id");
    expect(await call("apps_lookup", { app_id: "a" })).toEqual({ result: "gone" });
  });
});
