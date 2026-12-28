import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import type { AppEnv, Deps } from "../http/context.js";
import { mcpResourceUrl, resourceMetadataUrl } from "../oauth/mount.js";
import { VERSION } from "../version.js";
import { mcpContext, type McpContext } from "./context.js";
import { registerResources } from "./resources.js";
import { registerAppTools } from "./tools/apps.js";
import { registerExecTools } from "./tools/exec.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerPocketBaseTools } from "./tools/pocketbase.js";
import { registerPreviewTools } from "./tools/preview.js";
import { registerRuntimeTools } from "./tools/runtime.js";

const EXEC_HINT = `app_exec runs shell commands in the container; use it only when no other tool fits.

`;

export const SERVER_INSTRUCTIONS = `App Toolchest hosts web apps (Vite + TypeScript + PocketBase) in containers. You write code in a local git clone; App Toolchest builds, runs and serves it.

Workflow:
1. apps_list to see apps you can use, or apps_create to make a new one (templates_list shows the choices).
2. app_connect to get a clone command; clone, then read AGENTS.md in the clone (also available as a resource).
3. Edit locally, commit, and \`git push toolchest main\`. Each push updates the app's preview URL.
4. After every push, call app_sync_status until state is "synced" (or read the failure and fix it). app_logs has details.
5. See the result with preview_screenshot (or preview_console for errors only). Check the schema with pb_collections and data with pb_records.
6. When it works, app_promote publishes main to the live URL. app_rollback undoes a bad promote.

apps_create and app_promote return a job_id at once. Call job_status with it until status is succeeded, failed or cancelled; each call waits up to wait_sec for the job to end. Other tools return a job_id only when they take longer than 40 seconds. job_cancel stops a create or a promote you started.

${EXEC_HINT}Tools that take an "app" only work for apps this connection was granted.`;

/** Without the sentence about app_exec when the owner has switched it off. */
const instructions = (allowExec: boolean) => (allowExec ? SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS.replace(EXEC_HINT, ""));

/** A fresh MCP server for one request (stateless), with tools bound to the caller's grants. */
export function buildMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer(
    { name: "app-toolchest", title: "App Toolchest", version: VERSION },
    { instructions: instructions(ctx.deps.config.allowExec), capabilities: { tools: {}, resources: {} } },
  );
  registerAppTools(server, ctx);
  registerRuntimeTools(server, ctx);
  registerJobTools(server, ctx);
  registerPocketBaseTools(server, ctx);
  registerPreviewTools(server, ctx);
  if (ctx.deps.config.allowExec) registerExecTools(server, ctx);
  registerResources(server, ctx);
  return server;
}

/** `/mcp`: bearer-token auth, then a stateless Streamable HTTP exchange. */
export function mcpRoutes(deps: Deps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const resource = mcpResourceUrl(deps.config).href;

  routes.all("/mcp", async (c) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const challenge = (error?: string) =>
      `Bearer${error ? ` error="${error}",` : ""} resource_metadata="${resourceMetadataUrl(deps.config)}"`;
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
