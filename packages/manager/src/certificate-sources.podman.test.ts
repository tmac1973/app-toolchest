import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressesOf } from "./addresses.js";
import { containerName } from "./apps/paths.js";
import { hashPassword } from "./auth/password.js";
import { capture } from "./browser/capture.js";
import { BrowserPool } from "./browser/pool.js";
import { allowedHosts } from "./browser/url.js";
import { gitEnv } from "./git/git.js";
import { createGitToken } from "./git/tokens.js";
import { createAdmin } from "./http/admin.js";
import { testAuthority } from "./testing/certificate.test-helper.js";
import { freePort, issueTestToken, makeDeps, startManager, startTestCaddy, waitFor, type TestDeps } from "./testing/stack.test-helper.js";
import { caddyStorage } from "./tls/authority.js";
import { checkCertificateFiles } from "./tls/files.js";
import { servedCertificate } from "./tls/served.js";

/** Network mode with a certificate from elsewhere: the owner's files, or their reverse proxy. */

const HOST = "box.test";
const LONG = 300_000;
const root = mkdtempSync(join(tmpdir(), "tc-sources-"));
const ca = testAuthority(join(root, "ca"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Plain HTTP to a port of this machine, for any host and from any loopback address. */
function send(port: number, path: string, o: { host: string; from?: string; headers?: Record<string, string>; form?: Record<string, string> }): Promise<Answer> {
  const body = o.form && new URLSearchParams(o.form).toString();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        method: body === undefined ? "GET" : "POST",
        localAddress: o.from ?? "127.0.0.1",
        headers: { host: o.host, ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }), ...o.headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (d: string) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject).end(body);
  });
}

describe("with the owner's certificate files", () => {
  const files = { certFile: join(root, "server.crt"), keyFile: join(root, "server.key"), host: HOST, wildcard: true };
  const put = ({ cert, key }: { cert: string; key: string }) => (writeFileSync(files.certFile, cert), writeFileSync(files.keyFile, key));
  let deps: TestDeps;
  let caddy: { stop: () => void };
  const served = async () => (await servedCertificate(deps.config, ca.pem)).fingerprint256;
  const app = (name: string) => ({ name, previewPort: 1, livePort: 2 });

  beforeAll(async () => {
    put(ca.issue(HOST, `*.${HOST}`));
    deps = makeDeps({
      TC_DATA_DIR: join(root, "files"),
      TC_NETWORK_HOST: HOST,
      TC_TLS: "files",
      TC_TLS_CERT: files.certFile,
      TC_TLS_KEY: files.keyFile,
      TC_CADDY_PORT: String(await freePort()),
      TC_HTTPS_PORT: String(await freePort()),
      TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    });
    caddy = await startTestCaddy(deps.config, root);
    await deps.caddy.upsertAppRoutes(app("before"));
    await deps.certificate!.check();
  });
  afterAll(async () => {
    caddy?.stop();
    await deps?.runtime.close();
  });

  it("serves them for apps, and asks no authority for any", async () => {
    expect(await served()).toBe(checkCertificateFiles(files).fingerprint);
    expect(existsSync(join(caddyStorage(deps.config), "certificates"))).toBe(false);
    expect(await send(deps.config.caddyPort, "/x", { host: HOST })).toMatchObject({ status: 307, headers: { location: `${addressesOf(deps.config).base}/x` } });
    expect((await send(deps.config.caddyPort, "/ca.crt", { host: HOST })).status).toBe(307);
  });

  it("takes new files without a restart, and loses no route that is added meanwhile", async () => {
    const old = await served();
    put(ca.issue(HOST, `*.${HOST}`));
    const names = ["one", "two", "three", "four"];
    await Promise.all([...names.slice(0, 2).map((n) => deps.caddy.upsertAppRoutes(app(n))), deps.certificate!.check(), ...names.slice(2).map((n) => deps.caddy.upsertAppRoutes(app(n)))]);
    expect(await served()).not.toBe(old);
    expect(await served()).toBe(checkCertificateFiles(files).fingerprint);
    expect((await deps.caddy.routeIds()).sort()).toEqual(["before", ...names].flatMap((n) => [`tc-${n}-live`, `tc-${n}-preview`]).sort());
    expect(deps.certificate!.warning()).toBeNull();
  });

  it("keeps the old ones when the new ones are broken, even if Caddy is asked to load them", async () => {
    const old = await served();
    const routes = await deps.caddy.routeIds();
    writeFileSync(files.certFile, "broken");
    await deps.certificate!.check();
    expect(deps.certificate!.warning()).toContain("not a certificate in PEM format");
    await expect(deps.caddy.reload()).rejects.toThrow(/PEM/);
    expect(await served()).toBe(old);
    expect(await deps.caddy.routeIds()).toEqual(routes);
  });
});

describe("behind the owner's reverse proxy", () => {
  const NAME = `px${process.pid}`;
  let deps: TestDeps;
  let caddy: { stop: () => void };
  let front: ChildProcess;
  let frontLog = "";
  /** Where the front proxy takes plain HTTP, so that tools here need neither DNS nor its certificate. */
  let plain: number;
  let server: Server;
  let client: Client;

  async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
    if (res.isError) throw new Error(`${name}: ${res.content[0]?.text}`);
    return JSON.parse(res.content[0]!.text!) as Record<string, unknown>;
  }

  beforeAll(async () => {
    const httpsPort = await freePort();
    plain = await freePort();
    deps = makeDeps({
      TC_DATA_DIR: join(root, "proxy"),
      TC_NETWORK_HOST: HOST,
      TC_TLS: "proxy",
      TC_TRUSTED_PROXIES: "127.0.0.1",
      TC_HTTPS_PORT: String(httpsPort),
      TC_CADDY_PORT: String(await freePort()),
      TC_LISTEN: `127.0.0.1:${await freePort()}`,
      TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    });
    createAdmin(deps.db, "owner", await hashPassword("a-long-enough-password"));
    caddy = await startTestCaddy(deps.config, root);
    ({ server } = await startManager(deps));

    const { cert, key } = ca.issue(HOST, `*.${HOST}`);
    writeFileSync(join(root, "front.crt"), cert);
    writeFileSync(join(root, "front.key"), key);
    const config = join(root, "Caddyfile.front");
    writeFileSync(
      config,
      `{
\tadmin off
\tauto_https off
\tpersist_config off
}
https://${HOST}:${httpsPort}, https://*.${HOST}:${httpsPort} {
\ttls ${join(root, "front.crt")} ${join(root, "front.key")}
\treverse_proxy 127.0.0.1:${deps.config.caddyPort}
}
http://:${plain} {
\treverse_proxy 127.0.0.1:${deps.config.caddyPort} {
\t\theader_up Host ${HOST}:${httpsPort}
\t}
}
`,
    );
    front = spawn("caddy", ["run", "--config", config, "--adapter", "caddyfile"], { stdio: ["ignore", "ignore", "pipe"] });
    front.stderr!.on("data", (d: Buffer) => (frontLog += d.toString()));
    await waitFor("the front proxy", async () => (await send(plain, "/healthz", { host: "x" })).status === 200, 10_000).catch((err: Error) => {
      throw new Error(`${err.message}\n${frontLog.slice(-2000)}`);
    });

    const { accessToken } = await issueTestToken(deps, { createApps: true });
    client = new Client({ name: "test-harness", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${plain}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }),
    );
  }, LONG);

  afterAll(async () => {
    await client?.close();
    front?.kill();
    server?.closeAllConnections();
    server?.close();
    await deps?.browser.close();
    await deps?.runtime.remove(containerName(NAME));
    await deps?.runtime.close();
    caddy?.stop();
  }, 60_000);

  it("creates an app over MCP and follows the job", async () => {
    let job = await call("apps_create", { name: NAME, template: "static" });
    const id = job.job_id;
    while (job.status !== "succeeded" && job.status !== "failed") job = await call("job_status", { job_id: id });
    expect(job).toMatchObject({ status: "succeeded", error: null });
    expect(deps.apps.urls(NAME).preview).toBe(`https://${NAME}-preview.${HOST}:${deps.config.httpsPort}`);
  }, LONG);

  it("answers the proxy, and nobody else", async () => {
    const port = deps.config.caddyPort;
    const hosts = [HOST, `${NAME}.${HOST}`, `${NAME}-preview.${HOST}`, `nobody.${HOST}`, "localhost"];
    for (const host of hosts) {
      expect((await send(port, "/", { host, from: "127.0.0.2", headers: { "x-forwarded-for": "127.0.0.1" } })).status, host).toBe(403);
    }
    expect((await send(port, "/healthz", { host: HOST })).status).toBe(200);
    expect((await send(port, "/", { host: `${NAME}-preview.${HOST}` })).status).toBe(200);
    expect((await send(port, "/", { host: `nobody.${HOST}` })).status).toBe(404);
    for (const path of ["/certificate", "/ca.crt"]) expect((await send(plain, path, { host: HOST })).status).toBe(404);
  });

  it("takes a git push of 50 MB", async () => {
    const work = join(root, "work");
    // The manager runs in this process, so nothing may block it while git talks to it.
    const env = gitEnv({ GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
    const git = async (...args: string[]) => (await promisify(execFile)("git", args, { env })).stdout.trim();
    const { token } = createGitToken(deps.db, NAME, { kind: "personal", label: "test" });
    await git("clone", "--quiet", `http://git:${token}@127.0.0.1:${plain}/git/${NAME}.git`, work);
    writeFileSync(join(work, "large.bin"), randomBytes(50 * 1024 * 1024));
    await git("-C", work, "add", "-A");
    await git("-C", work, "commit", "--quiet", "-m", "large");
    await git("-C", work, "push", "--quiet", "origin", "HEAD:main");
    expect(await git("-C", deps.repos.path(NAME), "rev-parse", "main")).toBe(await git("-C", work, "rev-parse", "HEAD"));
  }, LONG);

  it("loads the preview through the proxy, with live reload", async () => {
    // The proxy's certificate and DNS are the owner's affair, so the test stands in for both.
    const spki = execFileSync("sh", ["-c", `openssl x509 -in "$1" -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`, "sh", join(root, "front.crt")]).toString().trim();
    const browser = new BrowserPool({
      idleMs: 5_000,
      args: () => Promise.resolve([`--host-resolver-rules=MAP *.${HOST} 127.0.0.1`, `--ignore-certificate-errors-spki-list=${spki}`]),
    });
    try {
      const urls = deps.apps.urls(NAME);
      const r = await capture(browser, { url: urls.preview, allowedHosts: allowedHosts(urls), waitMs: 1500 });
      expect(r).toMatchObject({ errors: [], failedRequests: [], blocked: [] });
      expect(r.console.map((m) => m.text)).toContain("[vite] connected.");
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("counts wrong passwords per client, whatever address one claims", async () => {
    const login = async (from: string, password: string, headers: Record<string, string> = {}) => {
      const page = await send(plain, "/login", { host: HOST, from });
      const cookie = page.headers["set-cookie"]![0]!.split(";")[0]!;
      const csrf = /name="_csrf" value="([^"]+)"/.exec(page.body)![1]!;
      return (await send(plain, "/login", { host: HOST, from, headers: { cookie, ...headers }, form: { _csrf: csrf, username: "owner", password } })).status;
    };
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push(await login("127.0.0.3", "wrong", { "x-forwarded-for": `10.9.9.${i}`, "x-toolchest-client-ip": `10.9.9.${i}` }));
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
    expect(await login("127.0.0.3", "a-long-enough-password")).toBe(429);
    expect(await login("127.0.0.4", "a-long-enough-password")).toBe(303);
  }, 60_000);
});
