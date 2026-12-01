import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { BackupService } from "../apps/backups.js";
import { AppLocks } from "../apps/locks.js";
import { ReleaseService } from "../apps/releases.js";
import { AppService } from "../apps/service.js";
import { FailureLimiter } from "../auth/rate-limit.js";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db/index.js";
import { PushHandler } from "../git/post-receive.js";
import { RepoStore } from "../git/repos.js";
import type { Deps } from "../http/context.js";
import { createApp, startServer } from "../http/server.js";
import { CaddyAdmin, renderHostCaddyfile } from "../routing/caddy.js";
import { createRuntime } from "../runtime/index.js";
import { TemplateRegistry } from "../templates/registry.js";

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

export async function waitFor(what: string, fn: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await Promise.resolve(fn()).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export type TestDeps = Deps & { runtime: ReturnType<typeof createRuntime>; caddy: CaddyAdmin };

/** The manager's object graph over an in-memory DB. Nothing touches Podman or Caddy until used. */
export function makeDeps(env: Record<string, string> = {}): TestDeps {
  // Test files run in parallel with separate DBs: give each its own port block so
  // two stacks never hand out the same app port.
  const block = 42000 + Math.floor(Math.random() * 200) * 100;
  const config = loadConfig({
    env: { TC_PORT_RANGE: `${block}-${block + 99}`, ...process.env, ...env },
    home: "/home/test",
    configFile: "/nonexistent.toml",
  });
  const db = openDb(":memory:");
  const secretKey = Buffer.alloc(32, 7);
  const runtime = createRuntime(config);
  const caddy = new CaddyAdmin(config);
  const repos = new RepoStore(config.dataDir);
  const apps = new AppService({ config, db, secretKey, runtime, templates: new TemplateRegistry(), caddy, repos });
  const pushes = new PushHandler({ db, dataDir: config.dataDir, repos, apps });
  const locks = new AppLocks();
  const releases = new ReleaseService({ db, dataDir: config.dataDir, repos, apps, locks });
  const backups = new BackupService({ db, apps, locks });
  return {
    config,
    db,
    secretKey,
    loginLimiter: new FailureLimiter(5, 60_000),
    apps,
    repos,
    pushes,
    releases,
    backups,
    runtime,
    caddy,
  };
}

/** Start a throwaway host Caddy for `config` (no autosave). Resolves once its admin API answers. */
export async function startTestCaddy(config: Config, dir: string): Promise<{ stop: () => void }> {
  const file = join(dir, "Caddyfile");
  writeFileSync(file, renderHostCaddyfile(config, { persist: false }));
  let log = "";
  const proc: ChildProcess = spawn("caddy", ["run", "--config", file, "--adapter", "caddyfile"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  proc.stderr?.on("data", (d: Buffer) => (log += d.toString()));
  const caddy = new CaddyAdmin(config);
  await waitFor("caddy admin API", async () => Array.isArray(await caddy.routeIds()), 10_000).catch((err: Error) => {
    proc.kill();
    throw new Error(`${err.message}\n--- caddy stderr ---\n${log.slice(-2000)}`);
  });
  return { stop: () => proc.kill("SIGTERM") };
}

/** Serve the manager app on `deps.config.listen` (set TC_LISTEN to a free port). */
export async function startManager(deps: Deps): Promise<{ url: string; server: Server }> {
  const server = await startServer(createApp(deps), deps);
  return { url: `http://${deps.config.listen}`, server };
}
