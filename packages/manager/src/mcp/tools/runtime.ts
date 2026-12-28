import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PromotionView } from "../../apps/releases.js";
import { MAIN } from "../../git/repos.js";
import { requireApp, runningAgent, type McpContext } from "../context.js";
import { formatLogLines, jobSummary, truncateTail } from "../format.js";
import { defineTool } from "../tool.js";

export const appArg = z.string().describe("App name, as returned by apps_list or apps_create.");
const LOG_CHARS = 60_000;
const RESTART_SETTLE_MS = 30_000;

function promotionOut(p: PromotionView, withLog = false) {
  return {
    id: p.id,
    commit: p.commit,
    status: p.status,
    backup: p.backupName,
    createdAt: p.createdAt.toISOString(),
    ...(withLog && p.logTail ? { logTail: truncateTail(p.logTail, 8_000) } : {}),
  };
}

export function registerRuntimeTools(server: McpServer, ctx: McpContext): void {
  const { apps, releases, backups, repos } = ctx.deps;

  defineTool(
    server,
    ctx,
    "app_logs",
    {
      title: "App logs",
      description:
        "Recent log lines from the app's container, oldest first, as `[time source] text` (`source!` marks stderr). Use after app_sync_status reports a failure, or when the preview misbehaves. Sources: vite (dev server and build errors), pocketbase (API and migration errors), caddy, job (sync/build/backup output), agent.",
      input: {
        app: appArg,
        source: z.enum(["pocketbase", "vite", "caddy", "job", "agent", "all"]).default("all"),
        tail: z.number().int().min(1).max(2000).default(200).describe("How many of the newest lines to return."),
        since: z.iso.datetime({ offset: true }).optional().describe("Only lines after this ISO 8601 time."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app, source, tail, since }) => {
      const agent = runningAgent(ctx, app);
      const { lines } = await agent.logs({
        source,
        tail,
        ...(since ? { since: new Date(since).getTime() } : {}),
      });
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
        "Restart processes inside the app's container: vite (preview dev server), pocketbase, caddy, or all. Use when a process is stuck or crashed. PocketBase also applies pending migrations when it restarts. Waits until the restarted processes are up (or crashed) and returns their states.",
      input: {
        app: appArg,
        process: z.enum(["pocketbase", "vite", "caddy", "all"]).default("all"),
      },
    },
    async ({ app, process }) => {
      const agent = runningAgent(ctx, app);
      let status = await agent.restart(process);
      // A restarted process is "starting" until it is up; wait so the answer is the real outcome.
      const watched = (s: typeof status) => s.processes.filter((p) => process === "all" || p.name === process);
      const deadline = Date.now() + RESTART_SETTLE_MS;
      while (watched(status).some((p) => p.state === "starting") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        status = await agent.status();
      }
      return {
        app,
        restarted: process,
        processes: Object.fromEntries(status.processes.map((p) => [p.name, { state: p.state, restarts: p.restarts }])),
      };
    },
  );

  defineTool(
    server,
    ctx,
    "app_sync_status",
    {
      title: "Push and sync status",
      description:
        "Call after every `git push toolchest main`. Shows whether the pushed commit reached the preview: the commit at the head of main, the commit checked out for the preview, the commit the container last synced, and the current and last job with exit code and log tail (npm ci and PocketBase migration errors show here). `state` is synced, syncing or failed.",
      input: { app: appArg },
      annotations: { readOnlyHint: true },
    },
    async ({ app }) => {
      const agent = runningAgent(ctx, app);
      const view = apps.get(app)!;
      const [head, status] = await Promise.all([repos.resolve(app, MAIN), agent.status()]);
      const lastSync = status.lastJob?.type === "sync" ? status.lastJob : null;
      const current = status.currentJob;
      let state: "synced" | "syncing" | "failed";
      if (current?.type === "sync" || (head !== null && head !== view.previewCommit)) state = "syncing";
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
              : "The preview runs previewCommit.",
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
        "Publish a commit to the app's live URL: back up PocketBase data, run `npm ci && npm run build` for that commit in a separate directory, then switch live to it. If the backup or build fails, live keeps serving the old version and the build log is returned. Takes up to a few minutes.",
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
      const result = await releases.promote(app, ctx.actor, ref ?? MAIN);
      if (!result.ok) {
        return {
          ok: false,
          failedAt: result.failedAt,
          error: result.error,
          promotion: promotionOut(result.promotion, true),
          hint: "Live is unchanged. Fix the error (run `npm run build` locally), push, and promote again.",
        };
      }
      return { ok: true, liveUrl: apps.urls(app).live, promotion: promotionOut(result.promotion) };
    },
  );

  defineTool(
    server,
    ctx,
    "app_rollback",
    {
      title: "Roll back live",
      description:
        "Switch the live site back to an earlier promoted build (default: the newest one that is not live now). Code only: PocketBase data and migrations are not rolled back. Get ids from app_promotions.",
      input: {
        app: appArg,
        promotion_id: z.number().int().positive().optional().describe("Promotion id from app_promotions."),
      },
      annotations: { destructiveHint: true },
    },
    async ({ app, promotion_id }) => {
      requireApp(ctx, app);
      const p = await releases.rollback(app, ctx.actor, promotion_id);
      return { ok: true, liveUrl: apps.urls(app).live, live: promotionOut(p) };
    },
  );

  defineTool(
    server,
    ctx,
    "app_promotions",
    {
      title: "Promotion history",
      description:
        "Past promotions of the app, newest first: id, commit, status (live, superseded, failed, expired, building) and the backup taken before each. Failed ones include the build log tail.",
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
        "Take a manual backup of the app's PocketBase data (database and uploaded files). app_promote already backs up before each promote. Restoring is done by the owner in the App Toolchest UI.",
      input: { app: appArg },
    },
    async ({ app }) => {
      requireApp(ctx, app);
      const b = await backups.create(app, ctx.actor);
      return { ok: true, backup: { name: b.name, createdAt: b.createdAt?.toISOString() ?? null } };
    },
  );

  defineTool(
    server,
    ctx,
    "app_backups",
    {
      title: "List backups",
      description: "The app's PocketBase data backups, newest first, with size and why each was taken (promote or manual).",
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

