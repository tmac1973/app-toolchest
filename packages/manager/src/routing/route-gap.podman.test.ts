import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { freePort, makeDeps, startTestCaddy, waitFor, type TestDeps } from "../testing/stack.test-helper.js";

let root: string;
let app: Server;
let other: Server;
/** Another port that serves the same app. */
let second: number;
let deps: TestDeps;
let stopCaddy: (() => void) | undefined;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-routes-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ stop: stopCaddy } = await startTestCaddy(deps.config, root));
  app = createServer((_, res) => res.end("app")).listen(0, "127.0.0.1");
  other = createServer((_, res) => res.end("app")).listen(0, "127.0.0.1");
  await Promise.all([app, other].map((s) => once(s, "listening")));
  second = (other.address() as AddressInfo).port;
});

afterAll(async () => {
  stopCaddy?.();
  app.close();
  other.close();
  await deps.runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** The status of one request on a new connection, or 0 if the connection was cut. */
const visit = (host: string) =>
  new Promise<number>((resolve) => {
    get({ host: "127.0.0.1", port: deps.config.caddyPort, headers: { host }, agent: false }, (res) => {
      res.resume();
      res.on("close", () => resolve(res.statusCode ?? 0));
    }).on("error", () => resolve(0));
  });

/** What visitors of the preview got while `change` ran. */
async function during(change: () => Promise<void>): Promise<Set<number>> {
  const seen = new Set<number>();
  let done = false;
  const visitor = async () => {
    while (!done) seen.add(await visit("gap-preview.localhost"));
  };
  const visitors = [visitor(), visitor()];
  await change().finally(() => (done = true));
  await Promise.all(visitors);
  return seen;
}

it("does not disturb an app whose routes are already right", async () => {
  const { port } = app.address() as AddressInfo;
  const routed = { name: "gap", previewPort: port, livePort: port };
  await deps.caddy.upsertAppRoutes(routed);
  // Caddy ends its previous config in the background.
  await waitFor("the route", async () => (await visit("gap-preview.localhost")) === 200, 5_000);
  await sleep(500);
  const seen = await during(async () => {
    for (let i = 0; i < 20; i++) {
      await deps.caddy.upsertAppRoutes(routed);
      await deps.caddy.syncAll([routed]);
    }
  });
  expect([...seen]).toEqual([200]);
});

it("never answers 404 for an app whose routes change", async () => {
  const { port } = app.address() as AddressInfo;
  await deps.caddy.upsertAppRoutes({ name: "gap", previewPort: port, livePort: port });
  await sleep(500);
  const seen = await during(async () => {
    for (let i = 0; i < 20; i++) {
      await deps.caddy.upsertAppRoutes({ name: "gap", previewPort: i % 2 ? port : second, livePort: port });
    }
  });
  // A reload may cut a connection (0), but Caddy must know the app at every moment.
  expect(seen).toContain(200);
  expect(seen).not.toContain(404);
});
