import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { addressesOf } from "../../addresses.js";
import { audit } from "../../audit.js";
import { oauthClients } from "../../db/schema.js";
import { getGrants, setGrants } from "../../oauth/grants.js";
import { ConnectionsPage } from "../../ui/pages/connections.js";
import type { AppEnv } from "../context.js";
import { requireAdmin } from "../middleware/require-admin.js";

export const connectionRoutes = new Hono<AppEnv>();
connectionRoutes.use("/connections", requireAdmin);
connectionRoutes.use("/connections/*", requireAdmin);

connectionRoutes.get("/connections", (c) => {
  const { db, apps, config } = c.var.deps;
  const connections = db
    .select()
    .from(oauthClients)
    .orderBy(desc(oauthClients.createdAt))
    .all()
    .map((r) => ({
      clientId: r.clientId,
      name: r.clientName,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      grants: getGrants(db, r.clientId),
    }));
  return c.html(
    <ConnectionsPage
      csrf={c.var.csrfToken}
      connections={connections}
      apps={apps.list().map((a) => a.name)}
      mcpUrl={addressesOf(config).mcp}
      ownCertificate={addressesOf(config).certificate !== null}
    />,
  );
});

connectionRoutes.post("/connections/:clientId/grants", async (c) => {
  const { db, apps } = c.var.deps;
  const clientId = c.req.param("clientId");
  if (!db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get()) {
    return c.text("No such connection", 404);
  }
  const body = await c.req.parseBody({ all: true });
  const known = new Set(apps.list().map((a) => a.name));
  const picked = ([] as unknown[]).concat(body.app ?? []).filter((v): v is string => typeof v === "string");
  const next = { createApps: body.create_apps === "on", apps: new Set(picked.filter((a) => known.has(a))) };
  setGrants(db, clientId, next);
  audit(db, "admin", "oauth.grants", undefined, { clientId, createApps: next.createApps, apps: [...next.apps] });
  return c.redirect("/connections", 303);
});

connectionRoutes.post("/connections/:clientId/revoke", (c) => {
  c.var.deps.oauth.revokeClient(c.req.param("clientId"), "admin");
  return c.redirect("/connections", 303);
});
