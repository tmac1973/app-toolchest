import { and, eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { grants } from "../db/schema.js";
import { revokeGitTokensForClient } from "../git/tokens.js";

/** What one OAuth client (one harness connection) may do. */
export interface ClientGrants {
  createApps: boolean;
  apps: Set<string>;
}

export function getGrants(db: Db, clientId: string): ClientGrants {
  const rows = db.select().from(grants).where(eq(grants.clientId, clientId)).all();
  return {
    createApps: rows.some((r) => r.kind === "create_apps"),
    apps: new Set(rows.filter((r) => r.kind === "app" && r.appName).map((r) => r.appName!)),
  };
}

/**
 * Replace a client's grants. Git tokens the client holds for apps it loses
 * are revoked at the same time, so a removed grant stops git access too.
 */
export function setGrants(db: Db, clientId: string, next: ClientGrants): void {
  const prev = getGrants(db, clientId);
  db.transaction((tx) => {
    tx.delete(grants).where(eq(grants.clientId, clientId)).run();
    if (next.createApps) tx.insert(grants).values({ clientId, kind: "create_apps", appName: null }).run();
    for (const app of next.apps) tx.insert(grants).values({ clientId, kind: "app", appName: app }).run();
  });
  for (const app of prev.apps) {
    if (!next.apps.has(app)) revokeGitTokensForClient(db, clientId, app);
  }
}

/** Give a client access to one app (used when it creates the app itself). */
export function addAppGrant(db: Db, clientId: string, app: string): void {
  const exists = db
    .select({ id: grants.id })
    .from(grants)
    .where(and(eq(grants.clientId, clientId), eq(grants.kind, "app"), eq(grants.appName, app)))
    .get();
  if (!exists) db.insert(grants).values({ clientId, kind: "app", appName: app }).run();
}
