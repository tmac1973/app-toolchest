import type { HostWatch } from "../host-watch.js";
import type { HttpBindings } from "@hono/node-server";
import type { BackupService } from "../apps/backups.js";
import type { BrowserPool } from "../browser/pool.js";
import type { SessionStore } from "../browser/sessions.js";
import type { ExportService } from "../apps/export.js";
import type { ReleaseService } from "../apps/releases.js";
import type { UpgradeService } from "../apps/upgrade.js";
import type { AppService } from "../apps/service.js";
import type { JobService } from "../jobs/service.js";
import type { FailureLimiter } from "../auth/rate-limit.js";
import type { Session } from "../auth/session.js";
import type { Config } from "../config.js";
import type { SecretKey } from "../crypto.js";
import type { Db } from "../db/index.js";
import type { PushHandler } from "../git/post-receive.js";
import type { OAuthProvider } from "../oauth/provider.js";
import type { TemplateRegistry } from "../templates/registry.js";
import type { CertificateWatch } from "../tls/watch.js";
import type { RepoStore } from "../git/repos.js";

/** Long-lived objects every route can reach. */
export interface Deps {
  config: Config;
  db: Db;
  secretKey: SecretKey;
  loginLimiter: FailureLimiter;
  apps: AppService;
  repos: RepoStore;
  pushes: PushHandler;
  releases: ReleaseService;
  backups: BackupService;
  upgrades: UpgradeService;
  exports: ExportService;
  jobs: JobService;
  oauth: OAuthProvider;
  templates: TemplateRegistry;
  /** Headless Chromium for preview screenshots. */
  browser: BrowserPool;
  browserSessions: SessionStore;
  /** Looks after a certificate the owner supplied. Null when there is none. */
  certificate: CertificateWatch | null;
  /** Warns when the network host no longer leads here. Only with a port per app. */
  host?: HostWatch | null;
}

/** Hono env for the manager app. */
export interface AppEnv {
  Bindings: Partial<HttpBindings>;
  Variables: {
    deps: Deps;
    session: Session | null;
    /** Token that POST forms must echo back as `_csrf`. */
    csrfToken: string;
  };
}
