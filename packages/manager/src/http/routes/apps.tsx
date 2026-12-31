import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { and, desc, eq, like } from "drizzle-orm";
import { addressesOf } from "../../addresses.js";
import { AppError, isBusy, SHELL_OFF } from "../../apps/service.js";
import { audit } from "../../audit.js";
import { auditLog } from "../../db/schema.js";
import { startBackup, startCopyData, startCreate, startExport, startPromote, startRestore, startRollback, startUpgrade } from "../../jobs/operations.js";
import type { JobView } from "../../jobs/service.js";
import { gitCommands } from "../../git/commands.js";
import { createGitToken, listGitTokens, revokeGitToken } from "../../git/tokens.js";
import {
  AppDetailPage,
  AppStatusBlock,
  JobsBlock,
  NotFoundPage,
  type GitSection,
  type LiveSection,
} from "../../ui/pages/app-detail.js";
import { AppsPage } from "../../ui/pages/apps.js";
import { TerminalPage } from "../../ui/pages/terminal.js";
import type { AppEnv } from "../context.js";
import { logSources } from "./logs-sse.js";
import { requireAdmin } from "../middleware/require-admin.js";

export const appRoutes = new Hono<AppEnv>();
// Scoped paths: a bare `use()` would become `/*` once mounted at `/` and guard unrelated routes.
appRoutes.use("/", requireAdmin);
appRoutes.use("/apps", requireAdmin);
appRoutes.use("/apps/*", requireAdmin);

function errorStatus(err: unknown): ContentfulStatusCode {
  return err instanceof AppError ? err.status : 500;
}

async function gitSection(c: Context<AppEnv>, name: string, token?: string): Promise<GitSection> {
  const { db, repos, config } = c.var.deps;
  const last = db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.appName, name), like(auditLog.action, "git.push%")))
    .orderBy(desc(auditLog.id))
    .limit(1)
    .get();
  return {
    cloneUrl: addressesOf(config).git(name),
    commits: await repos.log(name, 20),
    tokens: listGitTokens(db, name),
    newToken: token === undefined ? undefined : { token, commands: gitCommands(config, name, token) },
    lastPush: last ? { action: last.action, detail: last.detail ?? null, at: last.createdAt } : undefined,
  };
}

async function liveSection(c: Context<AppEnv>, name: string): Promise<LiveSection> {
  const { apps, releases, backups } = c.var.deps;
  let list: Awaited<ReturnType<typeof backups.list>>;
  try {
    list = await backups.list(name);
  } catch {
    // The agent may be briefly unreachable (e.g. restarting); fall back to records.
    list = { live: false, backups: [] };
  }
  const hasData = apps.get(name)?.backend !== "none";
  const features = list.live && hasData ? await apps.agent(name).status().then((s) => s.features, () => []) : [];
  return {
    promotions: releases.list(name),
    backups: list.backups,
    backupsLive: list.live,
    exported: c.var.deps.exports.latest(name),
    splitData: features.includes("split-data"),
  };
}

const ADMIN = { actor: "admin" };

/** Without an agent's commands and process restarts: the page reloads when these end, and those come too often. */
function activeJobs(c: Context<AppEnv>, name: string): JobView[] {
  return c.var.deps.jobs.active(name).filter((j) => j.type !== "exec" && j.type !== "restart");
}

/** Active jobs, plus the job `?job=` names (the one this page started), which stays visible when it has ended. */
function pageJobs(c: Context<AppEnv>, name: string): { jobs: JobView[]; focus: string | undefined } {
  const list = activeJobs(c, name);
  const focus = c.req.query("job");
  const asked = focus && !list.some((j) => j.id === focus) ? c.var.deps.jobs.get(focus) : null;
  return { jobs: asked?.appName === name ? [...list, asked] : list, focus };
}

function toJob(c: Context<AppEnv>, name: string, job: JobView) {
  return c.redirect(`/apps/${name}?job=${job.id}`, 303);
}

/** A 404 that says what happened if the app is missing because its creation failed. */
function notFound(c: Context<AppEnv>, name: string) {
  const job = c.var.deps.jobs.latest(name, "create");
  const failed = job?.status === "failed" || job?.status === "cancelled" ? job : undefined;
  return c.html(<NotFoundPage csrf={c.var.csrfToken} message={`No app named "${name}".`} job={failed} />, 404);
}

async function detailOr404(
  c: Context<AppEnv>,
  name: string,
  error?: string,
  status: ContentfulStatusCode = 200,
  extra: { newToken?: string } = {},
) {
  const app = c.var.deps.apps.get(name);
  if (!app) return notFound(c, name);
  const [git, live, sources] = await Promise.all([
    gitSection(c, name, extra.newToken),
    liveSection(c, name),
    app.status === "running" ? logSources(c.var.deps, name) : [],
  ]);
  return c.html(
    <AppDetailPage app={app} csrf={c.var.csrfToken} error={error} git={git} live={live} logSources={sources} shell={c.var.deps.config.allowExec} {...pageJobs(c, name)} />,
    status,
  );
}

appRoutes.get("/", (c) => c.html(<AppsPage apps={c.var.deps.apps.list()} templates={c.var.deps.templates.list()} csrf={c.var.csrfToken} warning={[c.var.deps.certificate?.warning(), c.var.deps.host?.warning()].filter(Boolean).join(" ")} />));

appRoutes.post("/apps", async (c) => {
  const body = await c.req.parseBody();
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const template = typeof body.template === "string" && body.template ? body.template : undefined;
  const empty = body.empty === "yes";
  try {
    await startCreate(c.var.deps, ADMIN, name, { template, empty });
  } catch (err) {
    return c.html(
      <AppsPage
        apps={c.var.deps.apps.list()}
        templates={c.var.deps.templates.list()}
        csrf={c.var.csrfToken}
        error={(err as Error).message}
        name={name}
        template={template}
        empty={empty}
      />,
      errorStatus(err),
    );
  }
  return c.redirect(`/apps/${name}`, 303);
});

appRoutes.get("/apps/:name", (c) => detailOr404(c, c.req.param("name")));

appRoutes.get("/apps/:name/terminal", (c) => {
  const name = c.req.param("name");
  if (!c.var.deps.apps.get(name)) {
    return notFound(c, name);
  }
  if (!c.var.deps.config.allowExec) return c.text(SHELL_OFF, 403);
  return c.html(<TerminalPage app={name} />);
});

appRoutes.get("/apps/:name/status", (c) => {
  const app = c.var.deps.apps.get(c.req.param("name"));
  if (!app) {
    // A failed create removed it: reload, and the 404 page says why.
    c.header("HX-Refresh", "true");
    return c.body(null, 200);
  }
  // Once creation finishes, reload the whole page so the action buttons appear.
  if (!isBusy(app.status)) c.header("HX-Refresh", "true");
  return c.html(<AppStatusBlock app={app} />);
});

appRoutes.get("/apps/:name/jobs", (c) => {
  const name = c.req.param("name");
  const { jobs, focus } = pageJobs(c, name);
  // Everything ended: reload the page, which then shows the outcome and the new state.
  if (activeJobs(c, name).length === 0) c.header("HX-Refresh", "true");
  return c.html(<JobsBlock app={name} jobs={jobs} focus={focus} csrf={c.var.csrfToken} />);
});

appRoutes.post("/apps/:name/jobs/:id/cancel", (c) => {
  const { jobs, db } = c.var.deps;
  const name = c.req.param("name");
  const job = jobs.get(c.req.param("id"));
  if (job?.appName !== name) return notFound(c, name);
  jobs.cancel(job.id);
  audit(db, "admin", "job.cancel", name, { job: job.id, type: job.type });
  return toJob(c, name, job);
});

appRoutes.post("/apps/:name/upgrade", async (c) => {
  const name = c.req.param("name");
  try {
    return toJob(c, name, startUpgrade(c.var.deps, ADMIN, name));
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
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
    return toJob(c, name, (await startPromote(c.var.deps, ADMIN, name, ref)).job);
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

appRoutes.post("/apps/:name/rollback", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  const id = typeof body.promotion === "string" && body.promotion ? Number(body.promotion) : undefined;
  try {
    return toJob(c, name, startRollback(c.var.deps, ADMIN, name, Number.isInteger(id) ? id : undefined));
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

appRoutes.post("/apps/:name/backups", async (c) => {
  const name = c.req.param("name");
  try {
    return toJob(c, name, startBackup(c.var.deps, ADMIN, name));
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
    return toJob(c, name, startRestore(c.var.deps, ADMIN, name, backup));
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

appRoutes.post("/apps/:name/copy-data", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  if (body.confirm !== "replace") return detailOr404(c, name, "Tick the box to confirm that the preview data is replaced.", 400);
  try {
    return toJob(c, name, await startCopyData(c.var.deps, ADMIN, name));
  } catch (err) {
    return detailOr404(c, name, (err as Error).message, errorStatus(err));
  }
});

appRoutes.post("/apps/:name/export", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.parseBody();
  try {
    return toJob(c, name, startExport(c.var.deps, ADMIN, name, body.data === "yes"));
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
