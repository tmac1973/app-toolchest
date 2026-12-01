import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { audit } from "../../audit.js";
import { requireApp, type McpContext } from "../context.js";
import { truncateTail } from "../format.js";
import { defineTool } from "../tool.js";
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
        "Escape hatch. Prefer app_logs, app_restart, app_promote, pb_* and git push. Runs `sh -lc <command>` in the app's container and returns the exit code, stdout and stderr (each cut to the last 20,000 characters). Files changed here are overwritten by the next push.",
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
      const r = await ctx.deps.apps.exec(app, command, { cwd, timeoutSec: timeout_sec });
      // Kept apart from the generic mcp.app_exec record so reviews can see what ran.
      audit(ctx.deps.db, ctx.actor, "app.exec", app, { command: command.slice(0, 1000), cwd, exitCode: r.exitCode });
      return {
        exitCode: r.exitCode,
        ...(r.exitCode === 124 ? { note: `Killed after ${timeout_sec} s (timeout).` } : {}),
        stdout: truncateTail(r.stdout, EXEC_OUTPUT_CHARS),
        stderr: truncateTail(r.stderr, EXEC_OUTPUT_CHARS),
      };
    },
  );
}
