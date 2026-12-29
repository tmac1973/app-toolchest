import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, request as httpsRequest, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressesOf } from "./addresses.js";
import { AppLocks } from "./apps/locks.js";
import { appPaths, containerName, movedContainerName } from "./apps/paths.js";
import { moveToPublicPort, reconcile } from "./apps/reconcile.js";
import { AppService, type AppServiceDeps } from "./apps/service.js";
import { capture } from "./browser/capture.js";
import { allowedHosts } from "./browser/url.js";
import type { ContainerRuntime } from "./runtime/types.js";
import { freePort, makeDeps, startManager, startTestCaddy, type TestDeps } from "./testing/stack.test-helper.js";
import { caddyStorage, readAuthority } from "./tls/authority.js";

/**
 * An install that starts on localhost and is switched to network mode, on real
 * containers and a real Caddy. Nothing here uses DNS: `box.test` is looked up
 * by the tests themselves, and by the headless browser's own rules.
 */

const HOST = "box.test";
const NAME = `net${process.pid}`;
const SECOND = `two${process.pid}`;
const LONG = 300_000;

let root: string;
/** The same install, before and after the switch. */
let local: TestDeps;
let net: TestDeps;
let caddy: { stop: () => void };
let manager: Awaited<ReturnType<typeof startManager>>;

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A request from another device: names lead to this machine, and only our authority is trusted. */
function get(url: string, headers: Record<string, string> = {}, ca = readAuthority(net.config)?.pem): Promise<Answer> {
  const u = new URL(url);
  const secure = u.protocol === "https:";
  const lookup = (_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
    o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)(
      u,
      { headers, agent: false, lookup: lookup as never, ...(secure ? { ca: ca ?? [] } : {}) },
      (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (d: string) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on("error", reject).end();
  });
}

const http = (path: string, host: string) => get(`http://127.0.0.1:${net.config.caddyPort}${path}`, { host });
const publicPort = async (name = NAME) => (await net.runtime.spec(containerName(name)))?.env?.TC_PUBLIC_PORT;

/** The app service of a manager in network mode, with parts replaced. */
const service = (over: Partial<AppServiceDeps> = {}) => new AppService({ ...net, ...over });

/** What index.ts does at start-up. */
async function boot(apps: AppService): Promise<string[]> {
  const log: string[] = [];
  const report = await reconcile(apps, net.runtime, net.caddy, undefined, (l) => log.push(l));
  expect(report.failed).toEqual([]);
  await moveToPublicPort(apps, new AppLocks(), (l) => log.push(l));
  return log;
}

/** Put the app back into the container it had on localhost. */
async function backToLocalhost(): Promise<void> {
  await local.apps.restart(NAME, "test");
  expect(await publicPort()).toBe(String(local.config.caddyPort));
}

async function expectMoved(): Promise<void> {
  expect(await publicPort()).toBe(String(net.config.httpsPort));
  expect(await net.runtime.spec(movedContainerName(NAME))).toBeNull();
  expect(net.apps.get(NAME)).toMatchObject({ status: "running", statusDetail: null });
  const answer = await get(net.apps.urls(NAME).preview);
  expect(answer).toMatchObject({ status: 200 });
  expect(answer.body).toContain("written on localhost");
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-network-"));
  const listen = `127.0.0.1:${await freePort()}`;
  const env = { TC_DATA_DIR: join(root, "data"), TC_LISTEN: listen, TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}` };
  local = makeDeps({ ...env, TC_CADDY_PORT: String(await freePort()) });
  caddy = await startTestCaddy(local.config, root);
  for (const name of [NAME, SECOND]) await (await local.apps.create(name, "test", "static")).ready;
  const page = join(appPaths(local.config.dataDir, NAME).src, "index.html");
  writeFileSync(page, readFileSync(page, "utf8").replace("</body>", "<p>written on localhost</p></body>"));
  caddy.stop();

  const parts = makeDeps({ ...env, TC_NETWORK_HOST: HOST, TC_CADDY_PORT: String(await freePort()), TC_HTTPS_PORT: String(await freePort()) });
  net = { ...local, config: parts.config, caddy: parts.caddy, oauth: parts.oauth, browser: parts.browser };
  net.apps = service();
  caddy = await startTestCaddy(net.config, root);
  manager = await startManager(net);
}, LONG);

afterAll(async () => {
  await net?.browser.close();
  manager?.server.closeAllConnections();
  manager?.server.close();
  for (const name of [NAME, SECOND]) {
    for (const c of [containerName(name), movedContainerName(name)]) await local.runtime.remove(c);
  }
  await local.runtime.close();
  caddy?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("switching an install to network mode", () => {
  it("moves running apps to containers for the new port, and leaves stopped ones stopped", async () => {
    await local.apps.stop(SECOND, "test");
    const before = (await net.runtime.spec(containerName(NAME)))!;
    expect(before.env?.TC_PUBLIC_PORT).toBe(String(local.config.caddyPort));

    expect(await boot(net.apps)).toEqual([`${NAME}: moving to the new public port`]);
    await expectMoved();
    const after = (await net.runtime.spec(containerName(NAME)))!;
    expect(after).toEqual({ ...before, env: { ...before.env, TC_PUBLIC_PORT: String(net.config.httpsPort), HOSTNAME: after.env?.HOSTNAME } });
    // Once is enough.
    expect(await boot(net.apps)).toEqual([]);

    expect(await publicPort(SECOND)).toBe(String(local.config.caddyPort));
    expect((await net.runtime.inspect(containerName(SECOND)))?.state).not.toBe("running");
    await net.apps.start(SECOND, "test");
    expect(await publicPort(SECOND)).toBe(String(net.config.httpsPort));
    expect(await get(net.apps.urls(SECOND).preview)).toMatchObject({ status: 200 });
  }, LONG);

  it("goes back to the old container when the new one does not start", async () => {
    await backToLocalhost();
    const before = (await net.runtime.spec(containerName(NAME)))!;
    const runtime = new Proxy<ContainerRuntime>(net.runtime, {
      get(target, key) {
        if (key === "createContainer") {
          return (spec: Parameters<ContainerRuntime["createContainer"]>[0]) =>
            target.createContainer({ ...spec, entrypoint: ["sh", "-c", "exit 3"] });
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
    const broken = service({ runtime });
    await moveToPublicPort(broken, new AppLocks(), () => {});
    expect(await net.runtime.spec(containerName(NAME))).toEqual(before);
    expect(await net.runtime.spec(movedContainerName(NAME))).toBeNull();
    expect(broken.get(NAME)).toMatchObject({ status: "running" });
    expect(await get(net.apps.urls(NAME).preview)).toMatchObject({ status: 200 });
  }, LONG);

  it.each(["renamed", "created"] as const)("recovers at the next start when the manager died with the old container %s", async (point) => {
    await backToLocalhost();
    let reached!: () => void;
    const stopped = new Promise<void>((r) => (reached = r));
    const dying = service({ moveReached: (p) => (p === point ? (reached(), new Promise(() => {})) : Promise.resolve()) });
    await new Promise<void>((resolve, reject) => {
      void stopped.then(resolve);
      dying.start(NAME, "test").then(() => reject(new Error("it did not stop")), reject);
    });
    expect(await net.runtime.spec(movedContainerName(NAME))).not.toBeNull();
    // Nobody can get in between.
    await expect(dying.start(NAME, "test")).rejects.toMatchObject({ status: 409 });
    await expect(dying.stop(NAME, "test")).rejects.toMatchObject({ status: 409 });
    await expect(dying.delete(NAME, "test")).rejects.toMatchObject({ status: 409 });
    expect(await boot(net.apps)).toEqual([
      `${NAME}: interrupted change of public port undone`,
      expect.stringMatching(/container is .*; starting/),
    ]);
    await expectMoved();
  }, LONG);
});

describe("the host Caddy in network mode", () => {
  it("serves the manager and apps over HTTPS, to whoever trusts the authority", async () => {
    const { base, mcp } = addressesOf(net.config);
    const info = await get(`${base}/api/info`);
    expect(JSON.parse(info.body)).toMatchObject({ name: "app-toolchest", mcp_url: mcp });
    expect(info.headers["strict-transport-security"]).toBeUndefined();
    const metadata = JSON.parse((await get(`${base}/.well-known/oauth-authorization-server`)).body) as { issuer: string };
    expect(metadata.issuer.replace(/\/$/, "")).toBe(base);
    expect((await get(net.apps.urls("nobody").live)).status).toBe(404);
    await expect(get(`${base}/api/info`, {}, "")).rejects.toThrow(/certificate/);
  });

  it("needs no certificate for each app", () => {
    // The tests above went back to localhost names for a while, which are not our concern here.
    const names = readdirSync(join(caddyStorage(net.config), "certificates", "local")).filter((n) => n.endsWith(HOST));
    expect(names.sort()).toEqual([HOST, `wildcard_.${HOST}`]);
  });

  it("only redirects plain HTTP and hands out the certificate, whatever host a request claims", async () => {
    const at = (host: string) => `https://${host}:${net.config.httpsPort}/x?y=1`;
    const app = NAME;
    for (const [host, to] of [
      [HOST, at(HOST)],
      [`${app}.${HOST}`, at(`${app}.${HOST}`)],
      ["localhost", at(HOST)],
      [`localhost:${net.config.caddyPort}`, at(HOST)],
      [`${app}-preview.localhost`, at(`${app}-preview.${HOST}`)],
    ] as const) {
      expect(await http("/x?y=1", host), host).toMatchObject({ status: 307, headers: { location: to } });
    }
    expect((await http("/", "elsewhere.example")).status).toBe(404);
    for (const host of [HOST, "127.0.0.1"]) expect((await http("/ca.crt", host)).body.trim()).toBe(readAuthority(net.config)!.pem.trim());
    for (const path of ["/root.key", "/ca.crt/../root.key", "/ca.crt/root.key"]) {
      expect((await http(path, HOST)).body).not.toContain("PRIVATE KEY");
    }
  });
});

describe("the headless browser in network mode", () => {
  const shoot = (waitMs = 1500) => {
    const urls = net.apps.urls(NAME);
    return capture(net.browser, { url: urls.preview, allowedHosts: allowedHosts(urls), waitMs });
  };

  it("loads the preview, with live reload over wss", async () => {
    const r = await shoot();
    expect(r).toMatchObject({ errors: [], failedRequests: [], blocked: [] });
    expect(r.png?.length).toBeGreaterThan(1000);
    expect(r.console.map((m) => m.text)).toContain("[vite] connected.");
  }, LONG);

  it("does not accept a bad certificate from another site", async () => {
    const [key, cert] = [join(root, "bad.key"), join(root, "bad.crt")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-days", "2"], { stdio: "ignore" });
    let served = 0;
    const bad: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => {
      served++;
      res.end("document.title = 'taken over'");
    });
    await new Promise<void>((r) => bad.listen(0, "127.0.0.1", r));
    const page = join(appPaths(net.config.dataDir, NAME).src, "index.html");
    const original = readFileSync(page, "utf8");
    try {
      writeFileSync(page, original.replace("</head>", `<script src="https://localhost:${(bad.address() as AddressInfo).port}/x.js"></script></head>`));
      const r = await shoot();
      // More than once if live reload noticed the edit while the page was open.
      expect(new Set(r.failedRequests.map((f) => f.failure))).toEqual(new Set(["net::ERR_CERT_AUTHORITY_INVALID"]));
      expect(r.title).not.toBe("taken over");
      expect(served).toBe(0);
    } finally {
      writeFileSync(page, original);
      bad.close();
    }
  }, LONG);

  it("still works after Caddy restarts with a new intermediate, and the authority stays the same", async () => {
    const { fingerprint } = readAuthority(net.config)!;
    const store = caddyStorage(net.config);
    const intermediate = join(store, "pki", "authorities", "local", "intermediate.crt");
    const old = readFileSync(intermediate, "utf8");
    caddy.stop();
    for (const f of ["intermediate.crt", "intermediate.key"]) rmSync(join(store, "pki", "authorities", "local", f));
    rmSync(join(store, "certificates"), { recursive: true });
    caddy = await startTestCaddy(net.config, root);
    await reconcile(net.apps, net.runtime, net.caddy, undefined, () => {});
    expect(readFileSync(intermediate, "utf8")).not.toBe(old);
    expect(readAuthority(net.config)!.fingerprint).toBe(fingerprint);
    expect(await shoot()).toMatchObject({ errors: [], failedRequests: [] });
  }, LONG);
});
