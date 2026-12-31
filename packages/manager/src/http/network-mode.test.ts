import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession } from "../auth/session.js";
import { insertAppRow, makeDeps } from "../testing/stack.test-helper.js";
import { authorityDir } from "../tls/authority.js";
import { createAdmin } from "./admin.js";
import { createApp } from "./server.js";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "tc-net-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const deps = (env: Record<string, string> = {}) => makeDeps({ TC_DATA_DIR: join(root, "data"), ...env });
const network = () => deps({ TC_NETWORK_HOST: "box.lan" });

describe("headers and cookies", () => {
  it.each([["localhost", {}], ["network", { TC_NETWORK_HOST: "box.lan" }]])("sends no HSTS in %s mode", async (_mode, env) => {
    const app = createApp(deps(env));
    for (const path of ["/", "/setup", "/healthz", "/api/info", "/apps/x/terminal"]) {
      expect((await app.request(path)).headers.has("strict-transport-security"), path).toBe(false);
    }
  });

  it("uses host-only cookies in network mode, so an app's site can't replace the session", async () => {
    const d = network();
    createAdmin(d.db, "owner", "a-long-enough-password");
    const app = createApp(d);
    const { id } = createSession(d.db);
    const status = async (cookie: string) => (await app.request("/", { headers: { cookie } })).status;
    expect(await status(`__Host-tc_session=${id}`)).toBe(200);
    // What an app could set for the whole domain.
    expect(await status(`tc_session=planted; __Host-tc_session=${id}`)).toBe(200);
    expect(await status(`tc_session=${id}`)).toBe(302);
    const [cookie] = (await app.request("/login")).headers.getSetCookie();
    expect(cookie).toMatch(/^__Host-tc_csrf=.*Secure/);
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
  });

  it("keeps the plain names on localhost", async () => {
    const [cookie] = (await createApp(deps()).request("/setup")).headers.getSetCookie();
    expect(cookie).toMatch(/^tc_csrf=/);
    expect(cookie).not.toContain("Secure");
  });
});

describe("requests from apps that share the host", () => {
  const form = async (env: Record<string, string>, headers: Record<string, string>) => {
    const app = createApp(deps(env));
    const [cookie] = (await app.request("/setup")).headers.getSetCookie();
    const token = cookie!.split(";")[0]!.split("=")[1]!;
    const res = await app.request("/login", {
      method: "POST",
      headers: { cookie: cookie!.split(";")[0]!, "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ _csrf: token, username: "nobody", password: "wrong" }),
    });
    return res.status;
  };
  const byPort = { TC_NETWORK_HOST: "box.lan", TC_APP_ADDRESSES: "port" };
  const appPage = "https://box.lan:9000";

  it.each([
    [{ "sec-fetch-site": "same-site", origin: appPage }],
    [{ "sec-fetch-site": "same-site", origin: "null" }],
    [{ "sec-fetch-site": "cross-site", origin: "null" }],
    [{ origin: appPage }],
  ])("are refused with a port per app, even with the right token: %j", async (headers) => {
    expect(await form(byPort, headers)).toBe(403);
  });

  it.each([
    [{ "sec-fetch-site": "same-origin", origin: "null" }],
    [{ origin: "https://box.lan:8443" }],
    [{}],
  ])("do not include our own forms: %j", async (headers) => {
    expect(await form(byPort, headers)).not.toBe(403);
  });
});

describe("the certificate page", () => {
  it("is not there without network mode, or before Caddy made the authority", async () => {
    const files = deps({ TC_NETWORK_HOST: "box.lan", TC_TLS: "files", TC_TLS_CERT: "/c", TC_TLS_KEY: "/k" });
    for (const d of [deps(), network(), files]) {
      expect((await createApp(d).request("/certificate")).status).toBe(404);
      expect((await createApp(d).request("/ca.crt")).status).toBe(404);
    }
  });

  it("shows the fingerprint and hands out only the certificate, without a login", async () => {
    const d = network();
    const dir = authorityDir(d.config);
    mkdirSync(dir, { recursive: true });
    const key = join(dir, "root.key");
    const crt = join(dir, "root.crt");
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", crt, "-subj", "/CN=Test CA", "-days", "30"], { stdio: "ignore" });
    const fingerprint = execFileSync("openssl", ["x509", "-in", crt, "-noout", "-fingerprint", "-sha256"]).toString().trim().split("=")[1]!;
    // Even if somebody put the key into the same file.
    writeFileSync(crt, execFileSync("cat", [crt, key]));
    const app = createApp(d);
    const page = await (await app.request("/certificate")).text();
    expect(page.replace(/\s/g, "")).toContain(fingerprint);
    expect(page).toContain("http://box.lan:8080/ca.crt");
    const file = await app.request("/ca.crt");
    expect(file.headers.get("content-type")).toBe("application/x-x509-ca-cert");
    const pem = await file.text();
    expect(pem).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(pem).not.toContain("PRIVATE KEY");
    createAdmin(d.db, "owner", "a-long-enough-password");
    expect(await (await app.request("/login")).text()).toContain('href="/certificate"');

    const info = (await (await app.request("/api/info")).json()) as Record<string, string>;
    expect(info).toMatchObject({ tls: "private", ca_pem: pem, ca_sha256: fingerprint });
  });
});

describe("connecting from another computer", () => {
  const own = "NODE_EXTRA_CA_CERTS";
  it.each([
    ["localhost", {}, "http://localhost:8080/mcp", false],
    ["its own certificate", { TC_NETWORK_HOST: "box.lan" }, "https://box.lan:8443/mcp", true],
    ["your certificate", { TC_NETWORK_HOST: "box.lan", TC_TLS: "files", TC_TLS_CERT: "/c", TC_TLS_KEY: "/k" }, "https://box.lan:8443/mcp", false],
  ])("the pages have the right commands with %s", async (_mode, env, url, needsCertificate) => {
    const d = deps(env);
    createAdmin(d.db, "owner", "a-long-enough-password");
    insertAppRow(d, "notes");
    const app = createApp(d);
    const s = createSession(d.db);
    const cookie = `${"TC_NETWORK_HOST" in env ? "__Host-" : ""}tc_session=${s.id}`;
    const connections = await (await app.request("/connections", { headers: { cookie } })).text();
    expect(connections).toContain(`claude mcp add -s user --transport http toolchest ${url}`);
    expect(connections.includes(own)).toBe(needsCertificate);

    const page = await (
      await app.request("/apps/notes/git-tokens", {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ _csrf: s.csrfToken, label: "laptop" }).toString(),
      })
    ).text();
    expect(page).toMatch(/git remote add toolchest https?:\/\/toolchest:tcg_/);
    expect(page.includes("sslCAInfo")).toBe(needsCertificate);
    expect(page.includes('href="/ca.crt"')).toBe(needsCertificate);
  });
});

describe("a supplied certificate", () => {
  it("shows its problems on the home page", async () => {
    const d = deps({ TC_NETWORK_HOST: "box.lan", TC_HTTPS_PORT: "1", TC_TLS: "files", TC_TLS_CERT: join(root, "missing.crt"), TC_TLS_KEY: "/k" });
    createAdmin(d.db, "owner", "a-long-enough-password");
    const { id } = createSession(d.db);
    await d.certificate!.check();
    const page = await (await createApp(d).request("/", { headers: { cookie: `__Host-tc_session=${id}` } })).text();
    expect(page).toMatch(/role="alert">.*missing\.crt does not exist/s);
  });
});
