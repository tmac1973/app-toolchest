import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agentLogSources } from "@toolchest/shared/agent-api";
import { z } from "zod";
import type { AgentClient } from "../../apps/agent-client.js";
import { MAIN } from "../../git/repos.js";
import { requireApp, runningAgent, ToolError, type McpContext } from "../context.js";
import { startBackup, startPromote, startRollback } from "../../jobs/operations.js";
import { formatLogLines, jobSummary, promotionOut, truncateTail } from "../format.js";
import { finished } from "./jobs.js";
import { defineTool } from "../tool.js";

export const appArg = z.string().describe("App name, as returned by apps_list or apps_create.");
const LOG_CHARS = 60_000;
const RESTART_SETTLE_MS = 30_000;

/**
 * The processes a name means in this app. Asks the running agent, because an
 * app on an older template version can have other ones than the template now.
 * `pocketbase` always works for a PocketBase app, also where preview and live
 * have one each.
 */
async function processesFor(ctx: McpContext, app: string, agent: AgentClient, name: string): Promise<string[]> {
  const known = (await agent.status()).processes.map((p) => p.name);
  if (known.includes(name)) return [name];
  if (name === "pocketbase" && ctx.deps.apps.get(app)?.backend === "pocketbase") {
    const both = known.filter((p) => p.startsWith("pocketbase-"));
    if (both.length) return both;
  }
  throw new ToolError(`App '${app}' has no process '${name}'. It has: ${known.join(", ")}.`);
}

export function registerRuntimeTools(server: McpServer, ctx: McpContext): void {
  const { apps, releases, backups, repos, jobs } = ctx.deps;
  const who = { actor: ctx.actor, clientId: ctx.clientId };

  defineTool(
    server,
    ctx,
    "app_logs",
    {
      title: "App logs",
      description:
        "Recent log lines from the app's container, oldest first, as `[time source] text` (`source!` marks stderr). Use after app_sync_status reports a failure, or when the preview misbehaves. Sources: vite (dev server and build errors), caddy, job (sync/build/backup output), agent, and the backend's processes if the app has a backend: pocketbase (API and migration errors) covers pocketbase-preview and pocketbase-live; server-preview and server-live are an app's own Node server. app_status lists the processes.",
      input: {
        app: appArg,
        source: z.string().max(32).default("all").describe("all, job, agent, or a process name."),
        tail: z.number().int().min(1).max(2000).default(200).describe("How many of the newest lines to return."),
        since: z.iso.datetime({ offset: true }).optional().describe("Only lines after this ISO 8601 time."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app, source, tail, since }) => {
      const agent = runningAgent(ctx, app);
      const sources = ["all", ...agentLogSources].includes(source) ? [source] : await processesFor(ctx, app, agent, source);
      const query = { tail, ...(since ? { since: new Date(since).getTime() } : {}) };
      const found = await Promise.all(sources.map((s) => agent.logs({ source: s, ...query })));
      const lines = found.flatMap((f) => f.lines);
      if (sources.length > 1) lines.sort((a, b) => a.ts - b.ts).splice(0, Math.max(0, lines.length - tail));
      if (lines.length === 0) return `No ${source === "all" ? "" : `${source} `}log lines${since ? ` since ${since}` : ""}.`;
      return truncateTail(formatLogLines(lines), LOG_CHARS);
    },
  );

  defineTool(
    server,
    ctx,
    "app_restart",
    {
      title: "Restart app processes",
      description:
        "Restart processes inside the app's container: vite (preview dev server), caddy, the backend's processes if the app has a backend (pocketbase-preview, pocketbase-live, or pocketbase for both; server-preview, server-live), or all. Use when a process is stuck or crashed. The backend also applies pending migrations when it restarts. Returns their states once they are up (or crashed), or a job_id for job_status if that takes longer than 40 seconds.",
      input: {
        app: appArg,
        process: z.string().max(32).default("all").describe("all, or a process name as app_status lists them."),
      },
    },
    async ({ app, process }) => {
      const agent = runningAgent(ctx, app);
      const names = process === "all" ? ["all"] : await processesFor(ctx, app, agent, process);
      const job = jobs.start({ ...who, type: "restart", app }, async () => {
        let status = await agent.restart(names[0]!);
        for (const name of names.slice(1)) status = await agent.restart(name);
        // A restarted process is "starting" until it is up; wait so the answer is the real outcome.
        const watched = (s: typeof status) => s.processes.filter((p) => process === "all" || names.includes(p.name));
        const deadline = Date.now() + RESTART_SETTLE_MS;
        while (watched(status).some((p) => p.state === "starting") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 500));
          status = await agent.status();
        }
        if (process === "all") await apps.resync(app);
        return {
          app,
          restarted: process,
          processes: Object.fromEntries(status.processes.map((p) => [p.name, { state: p.state, restarts: p.restarts }])),
        };
      });
      return finished(ctx, job);
    },
  );

  defineTool(
    server,
    ctx,
    "app_sync_status",
    {
      title: "Push and sync status",
      description:
        "Call after every `git push toolchest main`. Shows whether the pushed commit reached the preview: the commit at the head of main, the commit checked out for the preview, the commit the container last synced, and the current and last job with exit code and log tail (npm ci and migration errors show here). `state` is synced, syncing, failed, or waiting_for_first_push for an app that was created empty.",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app }) => {
      const agent = runningAgent(ctx, app);
      const view = apps.get(app)!;
      const [head, status] = await Promise.all([repos.resolve(app, MAIN), agent.status()]);
      const lastSync = status.lastJob?.type === "sync" ? status.lastJob : null;
      const current = status.currentJob;
      let state: "synced" | "syncing" | "failed" | "waiting_for_first_push";
      if (head === null && view.previewCommit === null) state = "waiting_for_first_push";
      else if (current?.type === "sync" || (head !== null && head !== view.previewCommit)) state = "syncing";
      else if (view.previewCommit !== status.syncCommit) state = lastSync && lastSync.status !== "succeeded" ? "failed" : "syncing";
      else state = "synced";
      return {
        app,
        state,
        mainHead: head,
        previewCommit: view.previewCommit,
        syncedCommit: status.syncCommit,
        processes: Object.fromEntries(status.processes.map((p) => [p.name, p.state])),
        currentJob: jobSummary(current),
        lastJob: jobSummary(status.lastJob),
        hint:
          state === "failed"
            ? "The last sync failed. Read lastJob.logTail, fix the cause, commit and push again. app_logs has more."
            : state === "syncing"
              ? "Still applying the push. Call again in a few seconds."
              : state === "synced"
                ? "The preview runs previewCommit."
                : `Nothing was pushed to main yet. Read template_guide with template "${view.template}", change the project to fit, and push it with: git push toolchest HEAD:main`,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "app_promote",
    {
      title: "Promote to live",
      description:
        "Publish a commit to the app's live URL: back up its data if it has any, run `npm ci && npm run build` for that commit in a separate directory, then switch live to it. If the app has separate live data (split_data in app_status), its new migrations are applied to that data now, and live goes back to the old version and data if the new version does not start. Returns a job_id at once: call job_status with it until the job has finished. If a step fails, live keeps serving the old version and job_status returns the log.",
      input: {
        app: appArg,
        ref: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Commit sha or branch to promote. Default: main (what the preview runs)."),
      },
      annotations: { destructiveHint: true },
    },
    async ({ app, ref }) => {
      requireApp(ctx, app);
      const { job, commit } = await startPromote(ctx.deps, who, app, ref);
      return {
        job_id: job.id,
        status: job.status,
        app,
        commit,
        next_step: "Call job_status with this job_id until status is succeeded, failed or cancelled.",
      };
    },
  );

  defineTool(
    server,
    ctx,
    "app_rollback",
    {
      title: "Roll back live",
      description:
        "Switch the live site back to an earlier promoted build (default: the newest one that is not live now). Code only: data is not restored and migrations are not undone, so the older code must work with the newer schema. Get ids from app_promotions. If another job of this app is still running, returns a job_id for job_status.",
      input: {
        app: appArg,
        promotion_id: z.number().int().positive().optional().describe("Promotion id from app_promotions."),
      },
      annotations: { destructiveHint: true },
    },
    async ({ app, promotion_id }) => {
      requireApp(ctx, app);
      return finished(ctx, startRollback(ctx.deps, who, app, promotion_id));
    },
  );

  defineTool(
    server,
    ctx,
    "app_promotions",
    {
      title: "Promotion history",
      description:
        "Past promotions of the app, newest first: id, commit, status (live, superseded, failed, cancelled, expired, building) and the backup taken before each. Failed ones include the build log tail.",
      input: { app: appArg, limit: z.number().int().min(1).max(100).default(10) },
      annotations: { readOnlyHint: true },
    },
    ({ app, limit }) => {
      requireApp(ctx, app);
      return Promise.resolve({
        app,
        promotions: releases.list(app, limit).map((p) => promotionOut(p, p.status === "failed")),
      });
    },
  );

  defineTool(
    server,
    ctx,
    "app_backup",
    {
      title: "Back up data",
      description:
        "Take a manual backup of the app's live data (with PocketBase: database and uploaded files). Fails if the app has no data. app_promote already backs up before each promote. Restoring is done by the owner in the App Toolchest UI. If it takes longer than 40 seconds, returns a job_id for job_status.",
      input: { app: appArg },
    },
    async ({ app }) => {
      requireApp(ctx, app);
      return finished(ctx, startBackup(ctx.deps, who, app));
    },
  );

  defineTool(
    server,
    ctx,
    "app_backups",
    {
      title: "List backups",
      description: "Backups of the app's live data, newest first, with size and why each was taken (promote or manual).",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app }) => {
      requireApp(ctx, app);
      const { backups: list, live } = await backups.list(app);
      return {
        app,
        ...(live ? {} : { note: "The app is not running, so sizes are unknown and only recorded backups are listed." }),
        backups: list.map((b) => ({
          name: b.name,
          size: b.size,
          createdAt: b.createdAt?.toISOString() ?? null,
          reason: b.reason,
        })),
      };
    },
  );
}

