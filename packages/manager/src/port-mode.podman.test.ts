import { mkdtempSync, rmSync } from "node:fs";
import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, connect } from "node:tls";
import { isIP } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerName, movedContainerName } from "./apps/paths.js";
import { keepRoutes, moveToPublicPort, reconcile } from "./apps/reconcile.js";
import { AppService } from "./apps/service.js";
import { AppLocks } from "./apps/locks.js";
import { capture } from "./browser/capture.js";
import { allowedHosts } from "./browser/url.js";
import { freePort, makeDeps, startTestCaddy, testAppPortRange, waitFor, type TestDeps } from "./testing/stack.test-helper.js";
import { readAuthority } from "./tls/authority.js";

/**
 * An install with names for apps that is switched to a port for each, and back,
 * on real containers and a real Caddy.
 */

/** Looked up by the test itself and by the headless browser's own rules, and an address of this machine. */
const address = Object.values(networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((a) => a.family === "IPv4" && !a.internal)?.address;
const NAME = `port${process.pid}`;
const SECOND = `more${process.pid}`;
const LONG = 300_000;

describe.each([["a name", "box.test"], ["an address", address]])("a port per app, on %s", (_what, host) => {
  let root: string;
  /** The same install with names, and with ports. */
  let named: TestDeps;
  let ported: TestDeps;
  let caddy: Awaited<ReturnType<typeof startTestCaddy>>;

  /** GET over HTTPS from this machine, trusting only our authority. Null if nothing listens. */
  function status(url: string): Promise<number | null> {
    const u = new URL(url);
    const port = Number(u.port || 443);
    const ca = readAuthority(ported.config)!.pem;
    return new Promise((resolve) => {
      const sni = isIP(u.hostname) ? {} : { servername: u.hostname };
      const socket = () =>
        connect({ host: "127.0.0.1", port, ca, ...sni, checkServerIdentity: (_, cert) => checkServerIdentity(u.hostname, cert) });
      httpsRequest(u, { createConnection: socket }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      })
        .setTimeout(5_000, function (this: ClientRequest) {
          this.destroy();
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
    await caddy.exited;
    caddy = await startTestCaddy(deps.config, root);
    await boot(deps);
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "tc-port-mode-"));
    const env = {
      TC_DATA_DIR: join(root, "data"),
      TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
      TC_NETWORK_HOST: host!,
      TC_CADDY_PORT: String(await freePort()),
      TC_HTTPS_PORT: String(await freePort()),
      TC_APP_PORT_RANGE: testAppPortRange(),
    };
    // Names for apps need a name to hang them on, also where the ports use an address.
    named = makeDeps({ ...env, TC_NETWORK_HOST: "box.test" });
    const parts = makeDeps({ ...env, TC_APP_ADDRESSES: "port" });
    ported = { ...named, config: parts.config, caddy: parts.caddy, browser: parts.browser };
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
      await caddy.exited;
      const blocker = createServer();
      await new Promise<void>((resolve, reject) => blocker.once("error", reject).listen(portsOf(SECOND).live, resolve));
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
      expect(await status(`https://${host}:${old.preview}`)).toBeNull();
      await (await ported.apps.create(SECOND, "test", "static")).ready;
      const fresh = Object.values(portsOf(SECOND));
      expect(fresh).not.toContain(old.preview);
      expect(fresh).not.toContain(old.live);
    }, LONG);

    it("moves an app to new ports when the range changes, also one that is only started later", async () => {
    await ported.apps.stop(SECOND, "test");
    const { start } = ported.config.appPortRange;
    const config = { ...ported.config, appPortRange: { start: start + 50, end: start + 99 } };
    const moved = new AppService({ ...ported, config });
    await moved.start(SECOND, "test");
    const port = Number(new URL(moved.urls(SECOND).preview).port);
    expect(port).toBeGreaterThanOrEqual(start + 50);
    expect(await publicPort(SECOND)).toBe(port);
    expect(await status(moved.urls(SECOND).preview)).toBe(200);
  }, LONG);

  it("goes back to names, keeping the apps, and returns to the same ports", async () => {
      const ports = portsOf(NAME);
      await switchTo(named);
      expect(await publicPort(NAME)).toBe(named.config.httpsPort);
      expect(await status(named.apps.urls(NAME).preview)).toBe(200);
      expect(await status(`https://${host}:${ports.preview}`)).toBeNull();
      await switchTo(ported);
      expect(portsOf(NAME)).toEqual(ports);
      expect(await status(ported.apps.urls(NAME).preview)).toBe(200);
    }, LONG);

    it("takes screenshots, with live reload over wss on the preview's own port", async () => {
      const urls = ported.apps.urls(NAME);
      const shot = await capture(ported.browser, { url: urls.preview, allowedHosts: allowedHosts(urls), waitMs: 1500 });
      expect(shot).toMatchObject({ errors: [], failedRequests: [], blocked: [] });
      expect(shot.png?.length).toBeGreaterThan(1000);
      expect(shot.console.map((m) => m.text)).toContain("[vite] connected.");
    }, LONG);
});
