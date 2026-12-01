import type { Deps } from "../http/context.js";
import { getGrants, type ClientGrants } from "../oauth/grants.js";

/** Who is calling, for one MCP request. */
export interface McpContext {
  clientId: string;
  /** Audit actor: `client:<client_id>`. */
  actor: string;
  grants: ClientGrants;
  deps: Deps;
}

export function mcpContext(deps: Deps, clientId: string): McpContext {
  return { clientId, actor: `client:${clientId}`, grants: getGrants(deps.db, clientId), deps };
}

/** A tool failure the agent should read and act on (shown as an `isError` tool result). */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export function requireApp(ctx: McpContext, app: string): void {
  if (!ctx.grants.apps.has(app)) {
    throw new ToolError(
      `Forbidden: this connection has no grant for app '${app}'. Ask the owner to grant it in App Toolchest under Connections, or use apps_list to see the apps you can use.`,
    );
  }
}

export function requireCreate(ctx: McpContext): void {
  if (!ctx.grants.createApps) {
    throw new ToolError(
      "Forbidden: this connection may not create apps. Ask the owner to allow 'Create new apps' for this connection in App Toolchest under Connections.",
    );
  }
}
