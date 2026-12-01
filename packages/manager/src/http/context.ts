import type { HttpBindings } from "@hono/node-server";
import type { AppService } from "../apps/service.js";
import type { FailureLimiter } from "../auth/rate-limit.js";
import type { Session } from "../auth/session.js";
import type { Config } from "../config.js";
import type { SecretKey } from "../crypto.js";
import type { Db } from "../db/index.js";

/** Long-lived objects every route can reach. */
export interface Deps {
  config: Config;
  db: Db;
  secretKey: SecretKey;
  loginLimiter: FailureLimiter;
  apps: AppService;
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
