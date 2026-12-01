import type { Db } from "./db/index.js";
import { auditLog } from "./db/schema.js";

/**
 * Record an action. `actor` is `admin`, `client:<client_id>` or `system`.
 * `detail` must never contain secrets (tokens, passwords).
 */
export function audit(
  db: Db,
  actor: string,
  action: string,
  appName?: string,
  detail?: Record<string, unknown>,
): void {
  db.insert(auditLog)
    .values({ actor, action, appName: appName ?? null, detail: detail ?? null })
    .run();
}
