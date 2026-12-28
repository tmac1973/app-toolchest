import { spawn, type ChildProcess } from "node:child_process";
import { BrowserPool } from "../browser/pool.js";
import { SessionStore } from "../browser/sessions.js";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { BackupService } from "../apps/backups.js";
import { AppLocks } from "../apps/locks.js";
import { ReleaseService } from "../apps/releases.js";
import { AppService } from "../apps/service.js";
import { UpgradeService } from "../apps/upgrade.js";
import { FailureLimiter } from "../auth/rate-limit.js";
import { loadConfig, type Config } from "../config.js";
import { openDb } from "../db/index.js";
import { apps as appsTable } from "../db/schema.js";
import { JobService } from "../jobs/service.js";
import { PushHandler } from "../git/post-receive.js";
import { RepoStore } from "../git/repos.js";
import { mcpResourceUrl } from "../oauth/mount.js";
import { OAuthProvider } from "../oauth/provider.js";
import type { Deps } from "../http/context.js";
import { createApp, startServer } from "../http/server.js";
import { CaddyAdmin, renderHostCaddyfile } from "../routing/caddy.js";
import { createRuntime } from "../runtime/index.js";
import { DEFAULT_TEMPLATES_DIR, TemplateRegistry } from "../templates/registry.js";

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

/**
 * App ports for this test file. Files run in parallel with separate DBs, so
 * each needs its own block or two stacks hand out the same port. Workers that
 * run together have nearby pids. The blocks stay below the kernel's ephemeral
 * range (32768 and up), where any outgoing connection could hold a port.
 */
export function testPortRange(): string {
  const block = 20000 + (process.pid % 120) * 100;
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
  const oauth = new OAuthProvider({ db, secretKey, resourceUrl: mcpResourceUrl(config), consentPath: "/oauth/consent" });
  const pushes = new PushHandler({ db, dataDir: config.dataDir, repos, apps });
  const locks = new AppLocks();
  const jobs = new JobService({ db, locks });
  const releases = new ReleaseService({ db, dataDir: config.dataDir, repos, apps });
  const backups = new BackupService({ db, apps });
  const upgrades = new UpgradeService({ db, dataDir: config.dataDir, repos, apps, backups, jobs, pushes, runtime, templates });
  return {
    browser: new BrowserPool({ idleMs: 5_000 }),
    browserSessions: new SessionStore(),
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
    jobs,
    locks,
    oauth,
    templates,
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

/** The real templates plus `plain`, whose apps have no backend. Its image cannot be built. */
export function templatesWithPlain(dir: string): TemplateRegistry {
  cpSync(DEFAULT_TEMPLATES_DIR, dir, { recursive: true });
  const plain = join(dir, "plain");
  cpSync(join(dir, "web-pocketbase"), plain, { recursive: true });
  const file = join(plain, "template.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { mounts: Record<string, string> };
  delete manifest.mounts.pb_data;
  delete manifest.mounts.pb_data_preview;
  const over = { id: "plain", stack: "Nothing but a frontend.", backend: "none", processes: ["vite", "caddy"], image: "localhost/toolchest-test/plain:1" };
  writeFileSync(file, JSON.stringify({ ...manifest, ...over }));
  return new TemplateRegistry(dir);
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
    { codeChallenge: "unused-in-direct-exchange", redirectUri: "http://127.0.0.1:9/callback", resource: mcpResourceUrl(deps.config) },
    { redirect: (_status: number, url: string) => (location = url) } as never,
  );
  const id = new URL(location, "http://x").searchParams.get("request")!;
  const target = new URL(
    deps.oauth.approve(id, { createApps: grants.createApps ?? false, apps: new Set(grants.apps ?? []) }),
  );
  const tokens = await deps.oauth.exchangeAuthorizationCode(client, target.searchParams.get("code")!);
  return { clientId: client.client_id, accessToken: tokens.access_token, refreshToken: tokens.refresh_token! };
}
