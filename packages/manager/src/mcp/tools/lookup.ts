import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireCreate, ToolError, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";

export function registerLookupTool(server: McpServer, ctx: McpContext): void {
  const { apps } = ctx.deps;

  defineTool(
    server,
    ctx,
    "apps_lookup",
    {
      title: "Look up an app by id",
      description:
        'For programs that keep track of the apps they made; agents rarely need it. Pass an app_id, or the request_id this connection gave to apps_create. result is "exists" with the app; "no_access" if the app exists but this connection has no grant for it; "gone" if no app has that app_id any more; or "unknown" if there is no app from that request_id: it was refused, it failed, the app was deleted, or another connection sent it. Needs permission to create apps.',
      input: {
        app_id: z.string().min(1).max(100).optional().describe("The app_id that apps_create, apps_list or app_status returned."),
        request_id: z.string().min(1).max(100).optional().describe("The request_id this connection passed to apps_create."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ app_id, request_id }) => {
      requireCreate(ctx);
      if ((app_id === undefined) === (request_id === undefined)) throw new ToolError("Pass either app_id or request_id.");
      const app = app_id !== undefined ? apps.findById(app_id) : apps.findByRequest({ clientId: ctx.clientId, id: request_id! });
      if (!app) return Promise.resolve({ result: app_id !== undefined ? "gone" : "unknown" });
      if (!ctx.grants.apps.has(app.name)) return Promise.resolve({ result: "no_access", app_id: app.id });
      return Promise.resolve({ result: "exists", app: app.name, app_id: app.id, status: app.status });
    },
  );
}
