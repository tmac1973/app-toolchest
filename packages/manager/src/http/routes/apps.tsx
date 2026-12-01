import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { and, desc, eq, like } from "drizzle-orm";
import { AppError } from "../../apps/service.js";
import { audit } from "../../audit.js";
import { auditLog } from "../../db/schema.js";
import { createGitToken, listGitTokens, revokeGitToken } from "../../git/tokens.js";
import {
  AppDetailPage,
  AppStatusBlock,
  NotFoundPage,
  type GitSection,
  type LiveSection,
} from "../../ui/pages/app-detail.js";
import { AppsPage } from "../../ui/pages/apps.js";
import { TerminalPage } from "../../ui/pages/terminal.js";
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

async function gitSection(c: Context<AppEnv>, name: string, newToken?: string): Promise<GitSection> {
  const { db, repos, config } = c.var.deps;
  const last = db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.appName, name), like(auditLog.action, "git.push%")))
    .orderBy(desc(auditLog.id))
    .limit(1)
    .get();
  return {
    cloneUrl: `${config.publicUrl}/git/${name}.git`,
    commits: await repos.log(name, 20),
    tokens: listGitTokens(db, name),
    newToken,
    lastPush: last ? { action: last.action, detail: last.detail ?? null, at: last.createdAt } : undefined,
  };
}

async function liveSection(c: Context<AppEnv>, name: string): Promise<LiveSection> {
  const { releases, backups } = c.var.deps;
  let list: Awaited<ReturnType<typeof backups.list>>;
  try {
    list = await backups.list(name);
  } catch {
    // The agent may be briefly unreachable (e.g. PocketBase restarting); fall back to records.
    list = { live: false, backups: [] };
  }
  return { promotions: releases.list(name), backups: list.backups, backupsLive: list.live };
}

async function detailOr404(
  c: Context<AppEnv>,
  name: string,
  error?: string,
  status: ContentfulStatusCode = 200,
  extra: { newToken?: string; notice?: string } = {},
) {
  const app = c.var.deps.apps.get(name);
  if (!app) return c.html(<NotFoundPage csrf={c.var.csrfToken} message={`No app named "${name}".`} />, 404);
  const [git, live] = await Promise.all([gitSection(c, name, extra.newToken), liveSection(c, name)]);
  return c.html(
    <AppDetailPage app={app} csrf={c.var.csrfToken} error={error} notice={extra.notice} git={git} live={live} />,
    status,
  );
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

appRoutes.get("/apps/:name/terminal", (c) => {
  const name = c.req.param("name");
  if (!c.var.deps.apps.get(name)) {
    return c.html(<NotFoundPage csrf={c.var.csrfToken} message={`No app named "${name}".`} />, 404);
  }
  return c.html(<TerminalPage app={name} />);
});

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

appRoutes.post("/apps/:name/git-tokens", async (c) => {
  const name = c.req.param("name");
  if (!c.var.deps.apps.get(name)) return detailOr404(c, name);
  const body = await c.req.parseBody();
  const label = typeof body.label === "string" ? body.label.trim().slice(0, 60) : "";
  if (!label) return detailOr404(c, name, "Give the token a label so you can recognize it later.", 400);
  const { id, token } = createGitToken(c.var.deps.db, name, { kind: "personal", label });
  audit(c.var.deps.db, "admin", "git.token_create", name, { id, label });
  // Render (not redirect) so the token is shown exactly once and never lands in a URL.
  c.header("Cache-Control", "no-store");
  return detailOr404(c, name, undefined, 200, { newToken: token });
});

appRoutes.post("/apps/:name/git-tokens/:id/revoke", (c) => {
  const name = c.req.param("name");
  const id = Number(c.req.param("id"));
  if (Number.isInteger(id) && revokeGitToken(c.var.deps.db, name, id)) {
    audit(c.var.deps.db, "admin", "git.token_revoke", name, { id });
  }
  return c.redirect(`/apps/${name}`, 303);
});

appRoutes.post("/apps/:name/promote", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  const ref = typeof body.ref === "string" && body.ref ? body.ref : "main";
  try {
    const result = await c.var.deps.releases.promote(name, "admin", ref);
    if (!result.ok) {
      return detailOr404(c, name, `Promote failed during ${result.failedAt}: ${result.error}. Live is unchanged.`, 422);
    }
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
  return c.redirect(`/apps/${name}`, 303);
});

appRoutes.post("/apps/:name/rollback", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  const id = typeof body.promotion === "string" && body.promotion ? Number(body.promotion) : undefined;
  try {
    await c.var.deps.releases.rollback(name, "admin", Number.isInteger(id) ? id : undefined);
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
  return c.redirect(`/apps/${name}`, 303);
});

appRoutes.post("/apps/:name/backups", async (c) => {
  const name = c.req.param("name");
  try {
    const b = await c.var.deps.backups.create(name, "admin");
    return detailOr404(c, name, undefined, 200, { notice: `Backup ${b.name} created.` });
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

appRoutes.post("/apps/:name/backups/restore", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  const backup = typeof body.name === "string" ? body.name : "";
  if (body.confirm !== name) return detailOr404(c, name, `Type "${name}" exactly to confirm the restore.`, 400);
  try {
    await c.var.deps.backups.restore(name, backup, "admin");
    return detailOr404(c, name, undefined, 200, { notice: `Restored ${backup}.` });
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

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
