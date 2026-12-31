import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig, type Config } from "../config.js";
import { freePort, startTestCaddy, waitFor } from "../testing/stack.test-helper.js";
import { testAuthority } from "../testing/certificate.test-helper.js";
import { readAuthority } from "../tls/authority.js";
import { certificateFiles, checkCertificateFiles } from "../tls/files.js";
import { servedCertificate } from "../tls/served.js";
import { CaddyAdmin, type RoutedApp } from "./caddy.js";

/**
 * A port per app, on a real Caddy: what an app's server receives and what its
 * answers may set. No containers: a server of the test's own stands in for both
 * sides of an app.
 */

const address = Object.values(networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((a) => a.family === "IPv4" && !a.internal)?.address;

const OURS = [
  "__Host-tc_session",
  "__Host-tc_csrf",
  "__Secure-tc_session",
  "tc_session",
  "tc_csrf",
  "__Host-haruspex_session",
  "haruspex_session",
  "haruspex_guest",
  "haruspex_owner",
];
const APPS_OWN = ["mine", "my_haruspex_thing", "tc", "session"];

describe.each([["a name", "box.test"], ["an address", address]])("a port per app, on %s", (_what, host) => {
  let root: string;
  let config: Config;
  let admin: CaddyAdmin;
  let caddy: { stop: () => void };
  let upstream: Server;
  let app: RoutedApp;
  /** The `Cookie` header of each request the upstream got. */
  const received: string[] = [];

  /** Cookies to answer with, from the query of the request. */
  const setCookies = (req: IncomingMessage) => new URL(req.url!, "http://x").searchParams.getAll("set");

  const get = (port: number, path = "/", headers: Record<string, string | string[]> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const ca = readAuthority(config)!.pem;
      const socket = () =>
        connect({ host: "127.0.0.1", port, ca, ...(host === address ? {} : { servername: host! }), checkServerIdentity: () => undefined });
      httpsRequest({ host, port, path, headers, createConnection: socket }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (d: string) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      })
        .on("error", reject)
        .end();
    });

  beforeAll(async () => {
    expect(host, "this machine needs a network address").toBeDefined();
    root = mkdtempSync(join(tmpdir(), "tc-port-routing-"));
    upstream = createServer((req, res) => {
      received.push(req.headers.cookie ?? "");
      res.setHeader("set-cookie", setCookies(req));
      res.setHeader("clear-site-data", '"cookies"');
      res.setHeader("strict-transport-security", "max-age=63072000; includeSubDomains");
      res.end("app");
    });
    const sockets = new WebSocketServer({ noServer: true });
    upstream.on("upgrade", (req, socket, head) => {
      received.push(req.headers.cookie ?? "");
      sockets.once("headers", (headers) => headers.push(...setCookies(req).map((c) => `Set-Cookie: ${c}`)));
      sockets.handleUpgrade(req, socket, head, (ws) => ws.send("hi"));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as AddressInfo).port;
    config = loadConfig({
      env: {
        TC_DATA_DIR: join(root, "data"),
        TC_NETWORK_HOST: host!,
        TC_APP_ADDRESSES: "port",
        TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
        TC_CADDY_PORT: String(await freePort()),
        TC_HTTPS_PORT: String(await freePort()),
      },
      configFile: "/nonexistent.toml",
    });
    caddy = await startTestCaddy(config, root);
    admin = new CaddyAdmin(config);
    app = { name: "shop", previewPort: port, livePort: port, publicPreviewPort: await freePort(), publicLivePort: await freePort() };
    await admin.upsertAppRoutes(app);
    await waitFor("the app", async () => (await get(app.publicLivePort!)).status === 200);
  }, 60_000);

  afterAll(() => {
    caddy?.stop();
    upstream?.closeAllConnections();
    upstream?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves both sides over HTTPS with the authority's certificate", async () => {
    for (const port of [app.publicLivePort!, app.publicPreviewPort!]) {
      expect(await get(port)).toMatchObject({ status: 200, body: "app" });
    }
    expect((await admin.serverIds()).sort()).toEqual(["tc-app-shop-live", "tc-app-shop-preview"]);
  });

  it("takes our cookies out of requests, and leaves the app's", async () => {
    const cookie = [...OURS, ...APPS_OWN].map((n) => `${n}=v-${n}`).join("; ");
    await get(app.publicLivePort!, "/", { cookie });
    const left = received.at(-1)!;
    expect(left.split(";").map((c) => c.split("=")[0]!.trim()).filter(Boolean)).toEqual(APPS_OWN);
  });

  it("does so in every Cookie line, and for a value that names one", async () => {
    await get(app.publicLivePort!, "/", { cookie: ["a=1; haruspex_owner=SECRET", "tc_session=SECRET; b=tc_session"] });
    expect(received.at(-1)).not.toContain("SECRET");
    expect(received.at(-1)).toContain("b=tc_session");
  });

  const attempts = [...OURS.map((n) => `${n}=evil; Path=/; Secure`), "=haruspex_guest=evil", "  tc_csrf=evil", "HARMLESS=1; Path=/"];
  const query = `/?${attempts.map((c) => `set=${encodeURIComponent(c)}`).join("&")}`;

  it("keeps an app from setting our cookies, clearing the site's data or forcing HTTPS on the host", async () => {
    const answer = await get(app.publicLivePort!, query);
    expect((answer.headers["set-cookie"] as string[]).filter(Boolean)).toEqual(["HARMLESS=1; Path=/"]);
    expect(answer.headers["clear-site-data"]).toBeUndefined();
    expect(answer.headers["strict-transport-security"]).toBeUndefined();
  });

  it("filters a WebSocket both ways, and lets it through", async () => {
    const ws = new WebSocket(`wss://${host}:${app.publicPreviewPort!}${query}`, {
      headers: { cookie: "haruspex_session=SECRET; mine=1" },
      createConnection: () =>
        connect({
          host: "127.0.0.1",
          port: app.publicPreviewPort!,
          ca: readAuthority(config)!.pem,
          ...(host === address ? {} : { servername: host! }),
          checkServerIdentity: () => undefined,
        }),
    });
    let cookies: string[] = [];
    ws.on("upgrade", (res) => (cookies = res.headers["set-cookie"] ?? []));
    const message = await new Promise<string>((resolve, reject) => {
      ws.on("message", (d: Buffer) => resolve(d.toString()));
      ws.on("error", reject);
    });
    ws.close();
    expect(message).toBe("hi");
    expect(cookies.filter(Boolean)).toEqual(["HARMLESS=1; Path=/"]);
    expect(received.at(-1)).not.toContain("SECRET");
    expect(received.at(-1)).toContain("mine=1");
  });

  it("serves the other apps when another program has one app's port", async () => {
    const blocker = createTcpServer();
    const taken = await freePort();
    await new Promise<void>((r) => blocker.listen(taken, r));
    try {
      const second = { ...app, name: "cart", publicPreviewPort: await freePort(), publicLivePort: taken };
      const failures = await admin.syncAll([second, app]);
      expect(failures.map((f) => f.name)).toEqual(["cart"]);
      expect(failures[0]!.error).toContain("address already in use");
      expect(await get(app.publicLivePort!)).toMatchObject({ status: 200 });
    } finally {
      blocker.close();
    }
  });

  it("closes the ports of apps that are gone", async () => {
    expect(await admin.syncAll([app])).toEqual([]);
    expect((await admin.serverIds()).sort()).toEqual(["tc-app-shop-live", "tc-app-shop-preview"]);
    await admin.removeAppRoutes("shop");
    expect(await admin.serverIds()).toEqual([]);
    await expect(get(app.publicLivePort!)).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe.each([["a name", "box.test"], ["an address", address]])("a supplied certificate for %s alone", (_what, host) => {
  let root: string;
  let caddy: { stop: () => void };
  afterAll(() => {
    caddy?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the manager and apps, without a wildcard", async () => {
    root = mkdtempSync(join(tmpdir(), "tc-port-files-"));
    const own = testAuthority(join(root, "ca")).issue(host!);
    const [cert, key] = [join(root, "server.crt"), join(root, "server.key")];
    writeFileSync(cert, own.cert);
    writeFileSync(key, own.key);
    const config = loadConfig({
      env: {
        TC_DATA_DIR: join(root, "data"),
        TC_NETWORK_HOST: host!,
        TC_APP_ADDRESSES: "port",
        TC_TLS: "files",
        TC_TLS_CERT: cert,
        TC_TLS_KEY: key,
        TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
        TC_CADDY_PORT: String(await freePort()),
        TC_HTTPS_PORT: String(await freePort()),
      },
      configFile: "/nonexistent.toml",
    });
    caddy = await startTestCaddy(config, root);
    const admin = new CaddyAdmin(config);
    const port = await freePort();
    await admin.upsertAppRoutes({ name: "shop", previewPort: 1, livePort: 1, publicPreviewPort: port, publicLivePort: await freePort() });
    const { fingerprint } = checkCertificateFiles(certificateFiles(config)!);
    for (const httpsPort of [config.httpsPort, port]) {
      expect((await servedCertificate({ ...config, httpsPort })).fingerprint256).toBe(fingerprint);
    }
  });
});
