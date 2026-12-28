import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, notRunning } from "../../apps/service.js";
import { audit } from "../../audit.js";
import { requireApp, type McpContext } from "../context.js";
import { truncateTail } from "../format.js";
import { defineTool } from "../tool.js";
import { finished } from "./jobs.js";
import { appArg } from "./runtime.js";

export const EXEC_OUTPUT_CHARS = 20_000;

export function registerExecTools(server: McpServer, ctx: McpContext): void {
  defineTool(
    server,
    ctx,
    "app_exec",
    {
      title: "Run a command in the container",
      description:
        "Escape hatch. Prefer app_logs, app_restart, app_promote, pb_* and git push. Runs `sh -lc <command>` in the app's container and returns the exit code, stdout and stderr (each cut to the last 20,000 characters). A command that runs longer than 40 seconds goes on as a job: you get a job_id, and job_status returns the same result when it ends. Files changed here are overwritten by the next push.",
      input: {
        app: appArg,
        command: z.string().min(1).max(10_000),
        cwd: z.string().regex(/^\//, "cwd must be an absolute path").default("/app/src"),
        timeout_sec: z.number().int().min(1).max(600).default(60).describe("The command is killed after this many seconds."),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ app, command, cwd, timeout_sec }) => {
      requireApp(ctx, app);
      const { apps, db, jobs } = ctx.deps;
      const view = apps.get(app);
      if (!view) throw new AppError(404, `No app named "${app}".`);
      if (view.status !== "running") throw notRunning(app, view.status);
      const job = jobs.start({ type: "exec", app, actor: ctx.actor, clientId: ctx.clientId }, async () => {
        const r = await apps.exec(app, command, { cwd, timeoutSec: timeout_sec });
        // Kept apart from the generic mcp.app_exec record so reviews can see what ran.
        audit(db, ctx.actor, "app.exec", app, { command: command.slice(0, 1000), cwd, exitCode: r.exitCode });
        return {
          exitCode: r.exitCode,
          ...(r.exitCode === 124 ? { note: `Killed after ${timeout_sec} s (timeout).` } : {}),
          stdout: truncateTail(r.stdout, EXEC_OUTPUT_CHARS),
          stderr: truncateTail(r.stderr, EXEC_OUTPUT_CHARS),
        };
      });
      return finished(ctx, job);
    },
  );
}
