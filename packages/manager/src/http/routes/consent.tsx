import { Hono } from "hono";
import { addressesOf } from "../../addresses.js";
import { earlierGrants, getGrants } from "../../oauth/grants.js";
import { ConsentPage, ConsentResultPage } from "../../ui/pages/consent.js";
import type { AppEnv } from "../context.js";
import { requireAdmin } from "../middleware/require-admin.js";

export const consentRoutes = new Hono<AppEnv>();
consentRoutes.use("/oauth/consent", requireAdmin);

consentRoutes.get("/oauth/consent", (c) => {
  const { oauth, apps, db, config } = c.var.deps;
  const req = oauth.getPending(c.req.query("request") ?? "");
  if (!req) {
    return c.html(<ConsentResultPage csrf={c.var.csrfToken} expired />, 404);
  }
  return c.html(
    <ConsentPage
      csrf={c.var.csrfToken}
      requestId={req.id}
      clientName={req.client.client_name ?? "An MCP client"}
      clientId={req.client.client_id}
      redirectUri={req.params.redirectUri}
      apps={apps.list().map((a) => a.name)}
      localOnly={!addressesOf(config).secure}
      current={getGrants(db, req.client.client_id)}
      earlier={earlierGrants(db, req.client.client_id, req.client.client_name)}
    />,
  );
});

consentRoutes.post("/oauth/consent", async (c) => {
  const { oauth, apps } = c.var.deps;
  const body = await c.req.parseBody({ all: true });
  const id = typeof body.request === "string" ? body.request : "";
  if (!oauth.getPending(id)) return c.html(<ConsentResultPage csrf={c.var.csrfToken} expired />, 404);

  let target: string;
  let approved: boolean;
  if (body.decision === "approve") {
    const known = new Set(apps.list().map((a) => a.name));
    const picked = ([] as unknown[]).concat(body.app ?? []).filter((v): v is string => typeof v === "string");
    target = oauth.approve(id, {
      createApps: body.create_apps === "on",
      apps: new Set(picked.filter((a) => known.has(a))),
    });
    approved = true;
  } else {
    target = oauth.deny(id);
    approved = false;
  }
  // A page (not a 302) hands the browser back to the client: CSP form-action
  // would block a redirect from this form POST to the client's own origin.
  c.header("Refresh", `0;url=${target}`);
  return c.html(<ConsentResultPage csrf={c.var.csrfToken} target={target} approved={approved} />);
});
