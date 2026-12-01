import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { AppError } from "../../apps/service.js";
import { AppDetailPage, AppStatusBlock, NotFoundPage } from "../../ui/pages/app-detail.js";
import { AppsPage } from "../../ui/pages/apps.js";
import type { AppEnv } from "../context.js";
import { requireAdmin } from "../middleware/require-admin.js";

export const appRoutes = new Hono<AppEnv>();
// Scoped paths: a bare `use()` would become `/*` once mounted at `/` and guard unrelated routes.
appRoutes.use("/", requireAdmin);
appRoutes.use("/apps", requireAdmin);
appRoutes.use("/apps/*", requireAdmin);

function errorStatus(err: unknown): ContentfulStatusCode {
  return err instanceof AppError ? err.status : 500;
}

function detailOr404(c: Context<AppEnv>, name: string, error?: string, status: ContentfulStatusCode = 200) {
  const app = c.var.deps.apps.get(name);
  if (!app) return c.html(<NotFoundPage csrf={c.var.csrfToken} message={`No app named "${name}".`} />, 404);
  return c.html(<AppDetailPage app={app} csrf={c.var.csrfToken} error={error} />, status);
}

appRoutes.get("/", (c) => c.html(<AppsPage apps={c.var.deps.apps.list()} csrf={c.var.csrfToken} />));

appRoutes.post("/apps", async (c) => {
  const body = await c.req.parseBody();
  const name = typeof body.name === "string" ? body.name.trim() : "";
  try {
    await c.var.deps.apps.create(name, "admin");
  } catch (err) {
    return c.html(
      <AppsPage apps={c.var.deps.apps.list()} csrf={c.var.csrfToken} error={(err as Error).message} name={name} />,
      errorStatus(err),
    );
  }
  return c.redirect(`/apps/${name}`, 303);
});

appRoutes.get("/apps/:name", (c) => detailOr404(c, c.req.param("name")));

appRoutes.get("/apps/:name/status", (c) => {
  const app = c.var.deps.apps.get(c.req.param("name"));
  if (!app) return c.text("gone", 404);
  // Once creation finishes, reload the whole page so the action buttons appear.
  if (app.status !== "creating" && app.status !== "deleting") c.header("HX-Refresh", "true");
  return c.html(<AppStatusBlock app={app} />);
});

for (const action of ["start", "stop", "restart"] as const) {
  appRoutes.post(`/apps/:name/${action}`, async (c) => {
    const name = c.req.param("name");
    try {
      await c.var.deps.apps[action](name, "admin");
    } catch (err) {
      return detailOr404(c, name, (err as Error).message, errorStatus(err));
    }
    return c.redirect(`/apps/${name}`, 303);
  });
}

appRoutes.post("/apps/:name/delete", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  if (body.confirm !== name) {
    return detailOr404(c, name, `Type "${name}" exactly to confirm deletion.`, 400);
  }
  try {
    await c.var.deps.apps.delete(name, "admin");
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
  return c.redirect("/", 303);
});
