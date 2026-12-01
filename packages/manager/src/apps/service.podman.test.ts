import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db/index.js";
import { CaddyAdmin, renderHostCaddyfile } from "../routing/caddy.js";
import { createRuntime } from "../runtime/index.js";
import { TemplateRegistry } from "../templates/registry.js";
import { appPaths, containerName } from "./paths.js";
import { reconcile } from "./reconcile.js";
import { AppError, AppService } from "./service.js";

const NAME = `t${process.pid}`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, fn: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

let root: string;
let config: Config;
let caddyProc: ChildProcess;
let caddy: CaddyAdmin;
let service: AppService;
const runtime = createRuntime(loadConfig({ env: process.env, configFile: "/nonexistent.toml" }));

const url = (host: string, path = "/") => `http://${host}.localhost:${config.caddyPort}${path}`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tc-service-"));
  const caddyPort = await freePort();
  const adminPort = await freePort();
  config = loadConfig({
    env: {
      ...process.env,
      TC_DATA_DIR: join(root, "data"),
      TC_CADDY_PORT: String(caddyPort),
      TC_CADDY_ADMIN: `http://127.0.0.1:${adminPort}`,
    },
    configFile: "/nonexistent.toml",
  });
  const caddyfile = join(root, "Caddyfile");
  writeFileSync(caddyfile, renderHostCaddyfile(config, { persist: false }));
  let caddyLog = "";
  caddyProc = spawn("caddy", ["run", "--config", caddyfile, "--adapter", "caddyfile"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  caddyProc.stderr?.on("data", (d: Buffer) => (caddyLog += d.toString()));
  caddy = new CaddyAdmin(config);
  let lastErr = "";
  await waitFor(
    "caddy admin",
    async () => {
      try {
        return Array.isArray(await caddy.routeIds());
      } catch (err) {
        lastErr = (err as Error).message;
        return false;
      }
    },
    10_000,
  ).catch((err: Error) => {
    throw new Error(`${err.message}; last error: ${lastErr}\n--- caddy stderr ---\n${caddyLog.slice(-2000)}`);
  });

  service = new AppService({
    config,
    db: openDb(":memory:"),
    secretKey: Buffer.alloc(32, 7),
    runtime,
    templates: new TemplateRegistry(),
    caddy,
  });
}, 30_000);

afterAll(async () => {
  await runtime.remove(containerName(NAME));
  await runtime.close();
  caddyProc?.kill("SIGTERM");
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

    const report = await reconcile(service, runtime, caddy, () => {});
    expect(report).toMatchObject({ started: [NAME], failed: [], routesSynced: true });
    expect((await runtime.inspect(containerName(NAME)))?.state).toBe("running");
    expect((await fetch(url(`${NAME}-preview`))).status).toBe(200);
  }, 120_000);

  it("deletes the container, directory, routes and row", async () => {
    await service.delete(NAME, "test");
    expect(await runtime.inspect(containerName(NAME))).toBeNull();
    expect(existsSync(appPaths(config.dataDir, NAME).root)).toBe(false);
    expect((await caddy.routeIds()).filter((id) => id.includes(NAME))).toEqual([]);
    expect(service.get(NAME)).toBeNull();
    const res = await fetch(url(NAME));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("No app here");
  }, 60_000);
});
