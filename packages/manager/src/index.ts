import { join } from "node:path";
import { addressesOf } from "./addresses.js";
import { BackupService } from "./apps/backups.js";
import { ExportService } from "./apps/export.js";
import { AppLocks } from "./apps/locks.js";
import { keepRoutes, moveToPublicPort, reconcile } from "./apps/reconcile.js";
import { ReleaseService } from "./apps/releases.js";
import { AppService } from "./apps/service.js";
import { UpgradeService } from "./apps/upgrade.js";
import { FailureLimiter } from "./auth/rate-limit.js";
import { chromiumArgs } from "./browser/network.js";
import { BrowserPool } from "./browser/pool.js";
import { SessionStore } from "./browser/sessions.js";
import { deleteExpiredSessions } from "./auth/session.js";
import { ensureDataDir, loadConfig } from "./config.js";
import { loadOrCreateSecretKey } from "./crypto.js";
import { openDb } from "./db/index.js";
import type { Deps } from "./http/context.js";
import { beginRecovery } from "./jobs/recovery.js";
import { JobService } from "./jobs/service.js";
import { PushHandler } from "./git/post-receive.js";
import { RepoStore } from "./git/repos.js";
import { createApp, startServer } from "./http/server.js";
import { OAuthProvider } from "./oauth/provider.js";
import { CaddyAdmin } from "./routing/caddy.js";
import { createRuntime } from "./runtime/index.js";
import { watchCertificate } from "./tls/watch.js";
import { watchHost } from "./host-watch.js";
import { TemplateRegistry } from "./templates/registry.js";

export async function main(): Promise<void> {
  const config = loadConfig();
  ensureDataDir(config);
  const secretKey = loadOrCreateSecretKey(config.dataDir);
  const db = openDb(join(config.dataDir, "manager.db"));
  deleteExpiredSessions(db);

  const runtime = createRuntime(config);
  const caddy = new CaddyAdmin(config);
  const templates = new TemplateRegistry();
  const repos = new RepoStore(config.dataDir);
  const apps = new AppService({ config, db, secretKey, runtime, templates, caddy, repos });
  const pushes = new PushHandler({ db, dataDir: config.dataDir, repos, apps });
  const locks = new AppLocks();
  const jobs = new JobService({ db, locks });
  const releases = new ReleaseService({ db, dataDir: config.dataDir, repos, apps });
  const backups = new BackupService({ db, apps });
  const upgrades = new UpgradeService({ db, dataDir: config.dataDir, repos, apps, backups, jobs, pushes, runtime, templates });
  const exports = new ExportService({ db, dataDir: config.dataDir, repos, apps, backups, runtime, templates });
  const addresses = addressesOf(config);
  const oauth = new OAuthProvider({ db, secretKey, resourceUrl: new URL(addresses.mcp), consentPath: "/oauth/consent" });

  const browser = new BrowserPool({ args: () => chromiumArgs(config) });
  const deps: Deps = {
    config,
    db,
    secretKey,
    loginLimiter: new FailureLimiter(),
    apps,
    repos,
    pushes,
    releases,
    backups,
    upgrades,
    exports,
    jobs,
    oauth,
    templates,
    browser,
    browserSessions: new SessionStore(),
    certificate: watchCertificate(config, caddy),
    host: watchHost(config),
  };
  // Before serving: end what the last process left unfinished, so new jobs cannot overtake it.
  const finishRecovery = beginRecovery({ jobs, releases, locks });
  const server = await startServer(createApp(deps), deps);
  console.info(`[manager] listening on http://${config.listen} (public URL ${addresses.base})`);
  console.info(`[manager] data dir ${config.dataDir}`);

  // Bring containers and routes back in line with the DB. Does not block serving.
  void reconcile(apps, runtime, caddy, upgrades)
    .then((r) => {
      if (r.started.length) console.info(`[manager] restarted apps: ${r.started.join(", ")}`);
    })
    .finally(finishRecovery)
    .then(() => {
      if (config.appAddresses === "port") keepRoutes(apps, caddy);
      return moveToPublicPort(apps, locks);
    });
  void exports.recover(locks);
  deps.certificate?.start();
  deps.host?.start();

  const shutdown = (signal: string) => {
    console.info(`[manager] ${signal} received, shutting down`);
    server.close(() => {
      void runtime.close();
      void browser.close();
      db.$client.close();
      process.exit(0);
    });
    server.closeAllConnections();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("[manager] failed to start:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
