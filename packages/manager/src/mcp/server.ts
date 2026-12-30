import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import type { AppEnv, Deps } from "../http/context.js";
import { addressesOf } from "../addresses.js";
import { VERSION } from "../version.js";
import { mayUseBackend, mcpContext, type McpContext } from "./context.js";
import { registerResources } from "./resources.js";
import { registerAppTools } from "./tools/apps.js";
import { registerExecTools } from "./tools/exec.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerLookupTool } from "./tools/lookup.js";
import { POCKETBASE_HINT, registerPocketBaseTools } from "./tools/pocketbase.js";
import { registerPreviewTools } from "./tools/preview.js";
import { registerRuntimeTools } from "./tools/runtime.js";
import { registerSqliteTools, SQLITE_HINT } from "./tools/sqlite.js";

/** What clients read when they connect. Leaves out the tools this connection does not have. */
export function serverInstructions(has: { exec: boolean; pocketbase: boolean; sqlite: boolean }): string {
  return `App Toolchest hosts web apps in containers. Each app is made from a template, which sets its stack: a frontend and, in some templates, a backend with data. You write code in a local git clone; App Toolchest builds, runs and serves it.

Workflow:
1. apps_list to see apps you can use, or apps_create to make a new one (templates_list shows the choices). For a project that already exists, pass empty: true and follow template_guide before the first push.
2. app_connect to get a clone command; do what its notes say, clone, then read AGENTS.md in the clone (also available as a resource). It explains the app's stack and rules.
3. Edit locally, commit, and \`git push toolchest main\`. Each push updates the app's preview URL.
4. After every push, call app_sync_status until state is "synced" (or read the failure and fix it). app_logs has details.
5. See the result with preview_screenshot (or preview_console for errors only).${has.pocketbase ? ` ${POCKETBASE_HINT}` : ""}${has.sqlite ? ` ${SQLITE_HINT}` : ""}
6. When it works, app_promote publishes main to the live URL. app_rollback undoes a bad promote.

apps_create and app_promote return a job_id at once. Call job_status with it until status is succeeded, failed or cancelled; each call waits up to wait_sec for the job to end. Other tools return a job_id only when they take longer than 40 seconds. job_cancel stops a create or a promote you started.

${has.exec ? "app_exec runs shell commands in the container; use it only when no other tool fits.\n\n" : ""}Tools that take an "app" only work for apps this connection was granted.`;
}

/** A fresh MCP server for one request (stateless), with tools bound to the caller's grants. */
export function buildMcpServer(ctx: McpContext): McpServer {
  const has = { exec: ctx.deps.config.allowExec, pocketbase: mayUseBackend(ctx, "pocketbase"), sqlite: mayUseBackend(ctx, "sqlite") };
  const server = new McpServer(
    { name: "app-toolchest", title: "App Toolchest", version: VERSION },
    { instructions: serverInstructions(has), capabilities: { tools: {}, resources: {} } },
  );
  registerAppTools(server, ctx);
  registerLookupTool(server, ctx);
  registerRuntimeTools(server, ctx);
  registerJobTools(server, ctx);
  if (has.pocketbase) registerPocketBaseTools(server, ctx);
  if (has.sqlite) registerSqliteTools(server, ctx);
  registerPreviewTools(server, ctx);
  if (has.exec) registerExecTools(server, ctx);
  registerResources(server, ctx);
  return server;
}

/** `/mcp`: bearer-token auth, then a stateless Streamable HTTP exchange. */
export function mcpRoutes(deps: Deps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { mcp: resource, resourceMetadata } = addressesOf(deps.config);

  routes.all("/mcp", async (c) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const challenge = (error?: string) =>
      `Bearer${error ? ` error="${error}",` : ""} resource_metadata="${resourceMetadata}"`;
    if (!token) {
      return c.json({ error: "unauthorized", error_description: "Authorization required" }, 401, {
        "WWW-Authenticate": challenge(),
      });
    }
    let auth;
    try {
      auth = await deps.oauth.verifyAccessToken(token);
    } catch {
      return c.json({ error: "invalid_token", error_description: "Invalid or expired access token" }, 401, {
        "WWW-Authenticate": challenge("invalid_token"),
      });
    }
    if (auth.resource && auth.resource.href.replace(/\/$/, "") !== resource.replace(/\/$/, "")) {
      return c.json({ error: "invalid_token", error_description: "Token was issued for another resource" }, 401, {
        "WWW-Authenticate": challenge("invalid_token"),
      });
    }

    const server = buildMcpServer(mcpContext(deps, auth.clientId));
    // No sessionIdGenerator: stateless mode, one server per request.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw, { authInfo: auth });
    } finally {
      void server.close();
    }
  });

  return routes;
}
