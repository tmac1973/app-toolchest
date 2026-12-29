import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../auth/session.js";
import { createAdmin } from "../http/admin.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { freePort, insertAppRow, makeDeps, startManager, type TestDeps } from "../testing/stack.test-helper.js";
import { getGrants } from "./grants.js";

let deps: TestDeps;
let server: Server;
let base: string;
let cookie: string;
let csrf: string;
const REDIRECT = "http://127.0.0.1:9/callback";

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(name = "Test Harness"): Promise<string> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** GET /authorize → consent request id. */
async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}): Promise<string> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-123",
    resource: `${base}/mcp`,
    ...extra,
  });
  const res = await fetch(`${base}/authorize?${q.toString()}`, { redirect: "manual" });
  expect(res.status).toBe(302);
  const location = res.headers.get("location")!;
  expect(location).toMatch(/^\/oauth\/consent\?request=/);
  return new URL(location, base).searchParams.get("request")!;
}

async function decide(requestId: string, form: Record<string, string | string[]>): Promise<URL> {
  const body = new URLSearchParams({ _csrf: csrf, request: requestId });
  for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
  const res = await fetch(`${base}/oauth/consent`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  expect(res.status).toBe(200);
  const refresh = res.headers.get("refresh")!;
  return new URL(refresh.replace(/^0;url=/, ""));
}

async function token(params: Record<string, string>) {
  const res = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

beforeAll(async () => {
  const port = await freePort();
  deps = makeDeps({ TC_LISTEN: `127.0.0.1:${port}`, TC_PUBLIC_URL: `http://127.0.0.1:${port}` });
  ({ server } = await startManager(deps));
  base = `http://127.0.0.1:${port}`;
  createAdmin(deps.db, "owner", "unused-hash");
  const s = createSession(deps.db);
  cookie = `${SESSION_COOKIE}=${s.id}`;
  csrf = s.csrfToken;
  insertAppRow(deps, "alpha");
  insertAppRow(deps, "beta");
});

afterAll(() => {
  server.close();
});

describe("discovery", () => {
  it("publishes authorization server metadata with PKCE S256 and DCR", async () => {
    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      issuer: `${base}/`,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("publishes protected resource metadata for /mcp", async () => {
    const meta = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [`${base}/`] });
  });

  it("answers /mcp without a token with 401 pointing at the metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
  });
});

describe("authorization code flow", () => {
  it("register → authorize → consent → token with PKCE, then refresh rotates", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const requestId = await authorize(clientId, challenge);

    // The consent page needs the owner to be logged in.
    const anon = await fetch(`${base}/oauth/consent?request=${requestId}`, { redirect: "manual" });
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toContain("/login?next=");
    const page = await (await fetch(`${base}/oauth/consent?request=${requestId}`, { headers: { cookie } })).text();
    expect(page).toContain("Test Harness");
    expect(page).toContain("alpha");

    const back = await decide(requestId, { decision: "approve", app: "alpha" });
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-123");
    const code = back.searchParams.get("code")!;
    expect(getGrants(deps.db, clientId)).toEqual({ createApps: false, apps: new Set(["alpha"]) });

    const wrong = await token({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: "x".repeat(43), redirect_uri: REDIRECT });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");

    const ok = await token({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT });
    expect(ok.status).toBe(200);
    expect(ok.body.access_token).toMatch(/^tco_/);
    expect(ok.body.refresh_token).toMatch(/^tcr_/);
    expect(ok.body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });

    // Codes are single use.
    const again = await token({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT });
    expect(again.status).toBe(400);

    const refreshed = await token({ grant_type: "refresh_token", client_id: clientId, refresh_token: ok.body.refresh_token! });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refresh_token).not.toBe(ok.body.refresh_token);
    const reused = await token({ grant_type: "refresh_token", client_id: clientId, refresh_token: ok.body.refresh_token! });
    expect(reused.status).toBe(400);

    // The access token works on /mcp.
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${refreshed.body.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(200);
  });

  it("a denial redirects with access_denied and grants nothing", async () => {
    const clientId = await register("Denied Harness");
    const requestId = await authorize(clientId, pkce().challenge);
    const back = await decide(requestId, { decision: "deny" });
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("st-123");
    expect(getGrants(deps.db, clientId)).toEqual({ createApps: false, apps: new Set() });
  });

  it("ignores app names that do not exist and requires CSRF on consent", async () => {
    const clientId = await register();
    const requestId = await authorize(clientId, pkce().challenge);
    const noCsrf = await fetch(`${base}/oauth/consent`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request: requestId, decision: "approve" }),
    });
    expect(noCsrf.status).toBe(403);
    await decide(requestId, { decision: "approve", app: ["beta", "ghost"], create_apps: "on" });
    expect(getGrants(deps.db, clientId)).toEqual({ createApps: true, apps: new Set(["beta"]) });
  });

  it("offers the access of an earlier client with the same name, but ticks nothing", async () => {
    const first = await register("Haruspex <x>");
    await decide(await authorize(first, pkce().challenge), { decision: "approve", app: ["beta"], create_apps: "on" });
    const page = async (clientId: string) => {
      const id = await authorize(clientId, pkce().challenge);
      return (await fetch(`${base}/oauth/consent?request=${id}`, { headers: { cookie } })).text();
    };
    const again = await page(await register("Haruspex <x>"));
    expect(again).toContain("Previously allowed for Haruspex &lt;x&gt;");
    expect(again).toContain("create new apps, beta");
    expect(again).toContain("Select these");
    expect(again).not.toContain("checked");
    expect(await page(await register("Somebody else"))).not.toContain("Previously allowed");
  });

  it("refuses tokens for a different resource", async () => {
    const clientId = await register();
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      resource: "https://elsewhere.example/mcp",
    });
    const res = await fetch(`${base}/authorize?${q.toString()}`, { redirect: "manual" });
    // Errors after the redirect URI is validated go back to the client.
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });

  it("revoking a client kills its access token", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const back = await decide(await authorize(clientId, challenge), { decision: "approve" });
    const ok = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    deps.oauth.revokeClient(clientId, "test");
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${ok.body.access_token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});

describe("a client revoking its own tokens", () => {
  /** Register a client and take it through consent to its first tokens. */
  async function signIn(name: string) {
    const clientId = await register(name);
    const { verifier, challenge } = pkce();
    const back = await decide(await authorize(clientId, challenge), { decision: "approve" });
    const { status, body } = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    expect(status).toBe(200);
    return { clientId, access: body.access_token!, refresh: body.refresh_token! };
  }

  const refreshWith = (clientId: string, refresh: string) =>
    token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refresh });

  async function revoke(clientId: string, value: string): Promise<void> {
    const res = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, token: value }),
    });
    expect(res.status).toBe(200);
  }

  async function mcpStatus(access: string): Promise<number> {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    await res.text();
    return res.status;
  }

  it("ends every access token of that client with the refresh token, and nobody else's", async () => {
    const leaving = await signIn("Leaving");
    const staying = await signIn("Staying");
    // Refreshing leaves the earlier access token live, so there are two to end.
    const second = await refreshWith(leaving.clientId, leaving.refresh);
    expect(await mcpStatus(leaving.access)).toBe(200);
    expect(await mcpStatus(second.body.access_token!)).toBe(200);

    await revoke(leaving.clientId, second.body.refresh_token!);

    expect(await mcpStatus(leaving.access)).toBe(401);
    expect(await mcpStatus(second.body.access_token!)).toBe(401);
    expect((await refreshWith(leaving.clientId, second.body.refresh_token!)).status).toBe(400);
    expect(await mcpStatus(staying.access)).toBe(200);
    expect((await refreshWith(staying.clientId, staying.refresh)).status).toBe(200);
  });

  it("leaves the refresh token alone when only the access token is revoked", async () => {
    const { clientId, access, refresh } = await signIn("Access only");
    await revoke(clientId, access);
    expect(await mcpStatus(access)).toBe(401);
    const refreshed = await refreshWith(clientId, refresh);
    expect(refreshed.status).toBe(200);
    expect(await mcpStatus(refreshed.body.access_token!)).toBe(200);
  });

  it("cannot revoke another client's tokens", async () => {
    const victim = await signIn("Victim");
    const other = await signIn("Other");
    await revoke(other.clientId, victim.refresh);
    await revoke(other.clientId, victim.access);
    expect(await mcpStatus(victim.access)).toBe(200);
    expect(await mcpStatus(other.access)).toBe(200);
    expect((await refreshWith(victim.clientId, victim.refresh)).status).toBe(200);
  });

  it("ignores a refresh token that was already spent", async () => {
    const { clientId, refresh } = await signIn("Late");
    const current = await refreshWith(clientId, refresh);
    await revoke(clientId, refresh);
    expect(await mcpStatus(current.body.access_token!)).toBe(200);
  });
});
