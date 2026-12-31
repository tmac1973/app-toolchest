import { spawn, type ChildProcess } from "node:child_process";
import { chromiumArgs } from "../browser/network.js";
import { BrowserPool } from "../browser/pool.js";
import { SessionStore } from "../browser/sessions.js";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { BackupService } from "../apps/backups.js";
import { ExportService } from "../apps/export.js";
import { AppLocks } from "../apps/locks.js";
import { ReleaseService } from "../apps/releases.js";
import { AppService } from "../apps/service.js";
import { UpgradeService } from "../apps/upgrade.js";
import { FailureLimiter } from "../auth/rate-limit.js";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db/index.js";
import { canBind } from "../apps/ports.js";
import { apps as appsTable } from "../db/schema.js";
import { JobService } from "../jobs/service.js";
import { PushHandler } from "../git/post-receive.js";
import { RepoStore } from "../git/repos.js";
import { addressesOf } from "../addresses.js";
import { OAuthProvider } from "../oauth/provider.js";
import type { Deps } from "../http/context.js";
import { createApp, startServer } from "../http/server.js";
import { CaddyAdmin } from "../routing/caddy.js";
import { renderHostCaddyfile } from "../routing/caddyfile.js";
import { createRuntime } from "../runtime/index.js";
import { watchCertificate } from "../tls/watch.js";
import { TemplateRegistry } from "../templates/registry.js";

/** This file's number among the test files that run right now, from 1. */
const slot = Number(process.env.VITEST_POOL_ID ?? 1) % 100;
let nextPort = 0;

/**
 * A port for something a test starts itself. Test files run in parallel, so
 * each has its own block: a port the kernel picks and we release again can be
 * picked for another file too, and two Caddys share a port without an error,
 * each answering some of the other's requests with a 404. The blocks stay below
 * the kernel's ephemeral range (32768 and up), where any outgoing connection
 * could hold a port.
 */
export async function freePort(): Promise<number> {
  const block = 10000 + slot * 100;
  while (nextPort < 100) {
    const port = block + nextPort++;
    if (await canBind(port)) return port;
  }
  throw new Error(`no free port left in ${block}-${block + 99}`);
}

/** App ports for this test file: separate DBs would hand out the same port, so each file has a block here too. */
export function testPortRange(): string {
  const block = 20000 + slot * 100;
  return `${block}-${block + 99}`;
}

/** Public app ports for this test file, with `appAddresses = "port"`. */
export function testAppPortRange(): string {
  const block = 30000 + (slot % 27) * 100;
  return `${block}-${block + 99}`;
}

export async function waitFor(what: string, fn: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await Promise.resolve(fn()).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export type TestDeps = Deps & { locks: AppLocks; runtime: ReturnType<typeof createRuntime>; caddy: CaddyAdmin };

/** The manager's object graph over an in-memory DB. Nothing touches Podman or Caddy until used. */
export function makeDeps(env: Record<string, string> = {}, templates = new TemplateRegistry()): TestDeps {
  const config = loadConfig({
    env: { TC_PORT_RANGE: testPortRange(), ...process.env, ...env },
    home: "/home/test",
    configFile: "/nonexistent.toml",
  });
  const db = openDb(":memory:");
  const secretKey = Buffer.alloc(32, 7);
  const runtime = createRuntime(config);
  const caddy = new CaddyAdmin(config);
  const repos = new RepoStore(config.dataDir);
  const apps = new AppService({ config, db, secretKey, runtime, templates, caddy, repos });
  const oauth = new OAuthProvider({ db, secretKey, resourceUrl: new URL(addressesOf(config).mcp), consentPath: "/oauth/consent" });
  const pushes = new PushHandler({ db, dataDir: config.dataDir, repos, apps });
  const locks = new AppLocks();
  const jobs = new JobService({ db, locks });
  const releases = new ReleaseService({ db, dataDir: config.dataDir, repos, apps });
  const backups = new BackupService({ db, apps });
  const upgrades = new UpgradeService({ db, dataDir: config.dataDir, repos, apps, backups, jobs, pushes, runtime, templates });
  const exports = new ExportService({ db, dataDir: config.dataDir, repos, apps, backups, runtime, templates });
  return {
    browser: new BrowserPool({ idleMs: 5_000, args: () => chromiumArgs(config) }),
    browserSessions: new SessionStore(),
    certificate: watchCertificate(config, caddy),
    config,
    db,
    secretKey,
    loginLimiter: new FailureLimiter(5, 60_000),
    apps,
    repos,
    pushes,
    releases,
    backups,
    upgrades,
    exports,
    jobs,
    locks,
    oauth,
    templates,
    runtime,
    caddy,
  };
}

/**
 * Start a throwaway host Caddy for `config` (no autosave). Resolves once its admin API answers.
 * Await `exited` after `stop` before using one of its ports again.
 */
export async function startTestCaddy(config: Config, dir: string): Promise<{ stop: () => void; exited: Promise<void> }> {
  const file = join(dir, "Caddyfile");
  writeFileSync(file, renderHostCaddyfile(config, { persist: false }));
  let log = "";
  const proc: ChildProcess = spawn("caddy", ["run", "--config", file, "--adapter", "caddyfile"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  proc.stderr?.on("data", (d: Buffer) => (log += d.toString()));
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const caddy = new CaddyAdmin(config);
  await waitFor("caddy admin API", async () => Array.isArray(await caddy.routeIds()), 10_000).catch((err: Error) => {
    proc.kill();
    throw new Error(`${err.message}\n--- caddy stderr ---\n${log.slice(-2000)}`);
  });
  return { stop: () => proc.kill("SIGTERM"), exited };
}

/** Serve the manager app on `deps.config.listen` (set TC_LISTEN to a free port). */
export async function startManager(deps: Deps): Promise<{ url: string; server: Server }> {
  const server = await startServer(createApp(deps), deps);
  return { url: `http://${deps.config.listen}`, server };
}

/** Insert an app row without a container (for tests that only need the record). */
export function insertAppRow(deps: Deps, name: string, status: "running" | "stopped" = "stopped", template = "web-pocketbase"): void {
  const base = 50000 + Math.floor(Math.random() * 10000) * 3;
  deps.db
    .insert(appsTable)
    .values({
      name,
      status,
      template,
      templateVersion: "1.0.0",
      previewPort: base,
      livePort: base + 1,
      agentPort: base + 2,
      agentTokenHash: "h",
      agentTokenEnc: "e",
      pbSuperuserEmail: "a@b.c",
      pbSuperuserPasswordEnc: "e",
    })
    .run();
}

/**
 * Register an OAuth client and get it an access token with the given grants,
 * going through the provider's real authorize → approve → exchange path.
 */
export async function issueTestToken(
  deps: Deps,
  grants: { createApps?: boolean; apps?: string[] } = {},
  name = "Test client",
): Promise<{ clientId: string; accessToken: string; refreshToken: string }> {
  const client = await deps.oauth.clientsStore.registerClient!({
    client_id: `test-${Math.random().toString(36).slice(2)}`,
    client_name: name,
    redirect_uris: ["http://127.0.0.1:9/callback"],
    token_endpoint_auth_method: "none",
  } as never);
  let location = "";
  await deps.oauth.authorize(
    client,
    { codeChallenge: "unused-in-direct-exchange", redirectUri: "http://127.0.0.1:9/callback", resource: new URL(addressesOf(deps.config).mcp) },
    { redirect: (_status: number, url: string) => (location = url) } as never,
  );
  const id = new URL(location, "http://x").searchParams.get("request")!;
  const target = new URL(
    deps.oauth.approve(id, { createApps: grants.createApps ?? false, apps: new Set(grants.apps ?? []) }),
  );
  const tokens = await deps.oauth.exchangeAuthorizationCode(client, target.searchParams.get("code")!);
  return { clientId: client.client_id, accessToken: tokens.access_token, refreshToken: tokens.refresh_token! };
}
