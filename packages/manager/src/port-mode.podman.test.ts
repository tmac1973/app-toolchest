import { mkdtempSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, movedContainerName } from "./apps/paths.js";
import { keepRoutes, moveToPublicPort, reconcile } from "./apps/reconcile.js";
import { AppService } from "./apps/service.js";
import { AppLocks } from "./apps/locks.js";
import { freePort, makeDeps, startTestCaddy, testAppPortRange, waitFor, type TestDeps } from "./testing/stack.test-helper.js";
import { readAuthority } from "./tls/authority.js";

/**
 * An install with names for apps that is switched to a port for each, and back,
 * on real containers and a real Caddy.
 */

const HOST = "box.test";
const NAME = `port${process.pid}`;
const SECOND = `more${process.pid}`;
const LONG = 300_000;

let root: string;
/** The same install with names, and with ports. */
let named: TestDeps;
let ported: TestDeps;
let caddy: { stop: () => void };

/** GET over HTTPS from this machine, trusting only our authority. Null if nothing listens. */
function status(url: string): Promise<number | null> {
  const u = new URL(url);
  const port = Number(u.port || 443);
  const ca = readAuthority(ported.config)!.pem;
  return new Promise((resolve) => {
    const socket = () => connect({ host: "127.0.0.1", port, ca, servername: u.hostname });
    httpsRequest(u, { createConnection: socket }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on("error", () => resolve(null))
      .end();
  });
}

const publicPort = async (name: string) => Number((await ported.runtime.spec(containerName(name)))?.env?.TC_PUBLIC_PORT);
const portsOf = (name: string) => ({
  preview: Number(new URL(ported.apps.urls(name).preview).port),
  live: Number(new URL(ported.apps.urls(name).live).port),
});

async function boot(deps: TestDeps): Promise<void> {
  const report = await reconcile(deps.apps, deps.runtime, deps.caddy, undefined, () => {});
  expect(report).toMatchObject({ failed: [], routesSynced: true });
  await moveToPublicPort(deps.apps, new AppLocks(), () => {});
}

async function switchTo(deps: TestDeps): Promise<void> {
  caddy.stop();
  caddy = await startTestCaddy(deps.config, root);
  await boot(deps);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-port-mode-"));
  const env = {
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
    TC_NETWORK_HOST: HOST,
    TC_CADDY_PORT: String(await freePort()),
    TC_HTTPS_PORT: String(await freePort()),
    TC_APP_PORT_RANGE: testAppPortRange(),
  };
  named = makeDeps(env);
  const parts = makeDeps({ ...env, TC_APP_ADDRESSES: "port" });
  ported = { ...named, config: parts.config, caddy: parts.caddy };
  ported.apps = new AppService(ported);
  caddy = await startTestCaddy(named.config, root);
  await (await named.apps.create(NAME, "test", "static")).ready;
}, LONG);

afterAll(async () => {
  for (const name of [NAME, SECOND]) {
    for (const c of [containerName(name), movedContainerName(name)]) await named.runtime.remove(c);
  }
  await named.runtime.close();
  caddy?.stop();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("a port per app", () => {
  it("gives an app made before the switch its ports, and a container that knows its own", async () => {
    await switchTo(ported);
    const ports = portsOf(NAME);
    expect(ports.preview).not.toBe(ports.live);
    expect(await publicPort(NAME)).toBe(ports.preview);
    expect(await status(ported.apps.urls(NAME).preview)).toBe(200);
    // Nothing promoted yet, so the live site says so itself.
    expect(await status(ported.apps.urls(NAME).live)).toBe(503);
  }, LONG);

  it("gives a new app ports of its own, and keeps them across a stop and start", async () => {
    await (await ported.apps.create(SECOND, "test", "static")).ready;
    const ports = portsOf(SECOND);
    expect(Object.values(portsOf(NAME))).not.toContain(ports.preview);
    expect(await publicPort(SECOND)).toBe(ports.preview);
    await ported.apps.stop(SECOND, "test");
    await ported.apps.start(SECOND, "test");
    expect(portsOf(SECOND)).toEqual(ports);
    expect(await status(ported.apps.urls(SECOND).preview)).toBe(200);
  }, LONG);

  it("puts the apps back into a Caddy that restarted, all but one whose port is taken", async () => {
    caddy.stop();
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(portsOf(SECOND).live, r));
    caddy = await startTestCaddy(ported.config, root);
    const stop = keepRoutes(ported.apps, ported.caddy, 200, () => {});
    try {
      await waitFor("the first app", async () => (await status(ported.apps.urls(NAME).preview)) === 200);
      await waitFor("the second to be marked", () => ported.apps.get(SECOND)?.status === "error");
      expect(ported.apps.get(SECOND)?.statusDetail).toContain("address already in use");
    } finally {
      stop();
      blocker.close();
    }
    await ported.apps.start(SECOND, "test");
    expect(await status(ported.apps.urls(SECOND).preview)).toBe(200);
  }, LONG);

  it("does not give a deleted app's ports to the next one", async () => {
    const old = portsOf(SECOND);
    await ported.apps.delete(SECOND, "test");
    expect(await status(`https://${HOST}:${old.preview}`)).toBeNull();
    await (await ported.apps.create(SECOND, "test", "static")).ready;
    const fresh = Object.values(portsOf(SECOND));
    expect(fresh).not.toContain(old.preview);
    expect(fresh).not.toContain(old.live);
  }, LONG);

  it("goes back to names, keeping the apps, and returns to the same ports", async () => {
    const ports = portsOf(NAME);
    await switchTo(named);
    expect(await publicPort(NAME)).toBe(named.config.httpsPort);
    expect(await status(named.apps.urls(NAME).preview)).toBe(200);
    expect(await status(`https://${HOST}:${ports.preview}`)).toBeNull();
    await switchTo(ported);
    expect(portsOf(NAME)).toEqual(ports);
    expect(await status(ported.apps.urls(NAME).preview)).toBe(200);
  }, LONG);
});
