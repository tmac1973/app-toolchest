import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../config.js";
import type { CaddyAdmin } from "../routing/caddy.js";
import { freePort, makeDeps, startTestCaddy, type TestDeps } from "../testing/stack.test-helper.js";
import { appPaths, containerName } from "./paths.js";
import { reconcile } from "./reconcile.js";
import { AppError, type AppService } from "./service.js";

const NAME = `t${process.pid}`;

let root: string;
let config: Config;
let deps: TestDeps;
let caddy: CaddyAdmin;
let service: AppService;
let runtime: TestDeps["runtime"];
let stopCaddy: () => void;

const url = (host: string, path = "/") => `http://${host}.localhost:${config.caddyPort}${path}`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-service-"));
  deps = makeDeps({
    TC_DATA_DIR: join(root, "data"),
    TC_CADDY_PORT: String(await freePort()),
    TC_CADDY_ADMIN: `http://127.0.0.1:${await freePort()}`,
  });
  ({ config, caddy, apps: service, runtime } = deps);
  ({ stop: stopCaddy } = await startTestCaddy(config, root));
}, 30_000);

afterAll(async () => {
  await runtime.remove(containerName(NAME));
  await runtime.close();
  stopCaddy?.();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("AppService with real Podman and Caddy", () => {
  it("rejects bad names", async () => {
    await expect(service.create("Bad_Name", "test")).rejects.toThrow(AppError);
    await expect(service.create("x-preview", "test")).rejects.toThrow(/reserved/);
  });

  it("creates an app and serves preview and live through Caddy", async () => {
    const { app, ready } = await service.create(NAME, "test");
    expect(app.status).toBe("creating");
    await ready;
    expect(service.get(NAME)?.status).toBe("running");

    const html = await (await fetch(url(`${NAME}-preview`))).text();
    expect(html).toContain('<div id="app">');
    expect((await fetch(url(NAME, "/api/health"))).status).toBe(200);
    expect(await caddy.routeIds()).toEqual(expect.arrayContaining([`tc-${NAME}-live`, `tc-${NAME}-preview`]));
  }, 300_000);

  it("refuses a duplicate name", async () => {
    await expect(service.create(NAME, "test")).rejects.toMatchObject({ status: 409 });
  });

  it("stop makes preview fail; start brings it back", async () => {
    await service.stop(NAME, "test");
    expect(service.get(NAME)?.status).toBe("stopped");
    expect((await fetch(url(`${NAME}-preview`))).status).toBe(502);

    await service.start(NAME, "test");
    expect(service.get(NAME)?.status).toBe("running");
    expect((await fetch(url(`${NAME}-preview`))).status).toBe(200);
  }, 120_000);

  it("reconcile restarts a container that stopped behind the manager's back", async () => {
    await runtime.stop(containerName(NAME), 5);
    expect((await runtime.inspect(containerName(NAME)))?.state).not.toBe("running");

    const report = await reconcile(service, runtime, caddy, undefined, () => {});
    expect(report).toMatchObject({ started: [NAME], failed: [], routesSynced: true });
    expect((await runtime.inspect(containerName(NAME)))?.state).toBe("running");
    expect((await fetch(url(`${NAME}-preview`))).status).toBe(200);
  }, 120_000);

  it("deletes the container, directory, repo, routes and row", async () => {
    await service.delete(NAME, "test");
    expect(await runtime.inspect(containerName(NAME))).toBeNull();
    expect(existsSync(appPaths(config.dataDir, NAME).root)).toBe(false);
    expect(deps.repos.exists(NAME)).toBe(false);
    expect((await caddy.routeIds()).filter((id) => id.includes(NAME))).toEqual([]);
    expect(service.get(NAME)).toBeNull();
    const res = await fetch(url(NAME));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("No app here");
  }, 60_000);
});
