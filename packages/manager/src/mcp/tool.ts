import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { AgentError } from "../apps/agent-client.js";
import { AppError } from "../apps/service.js";
import { audit } from "../audit.js";
import { ToolError, type McpContext } from "./context.js";

/** Text content for a tool result: strings as-is, everything else as pretty JSON. */
export function text(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

/**
 * Register a tool whose handler returns plain data. Every call is audited.
 * Expected failures (no grant, bad input, app errors) come back as
 * `isError` results the agent can read, not protocol errors.
 */
export function defineTool<S extends z.ZodRawShape>(
  server: McpServer,
  ctx: McpContext,
  name: string,
  config: { title: string; description: string; input: S; annotations?: ToolAnnotations },
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
): void {
  server.registerTool(
    name,
    {
      title: config.title,
      description: config.description,
      inputSchema: config.input,
      ...(config.annotations ? { annotations: config.annotations } : {}),
    },
    (async (args: z.infer<z.ZodObject<S>>) => {
      const app = typeof (args as { app?: unknown }).app === "string" ? (args as { app: string }).app : undefined;
      try {
        const result = await handler(args);
        audit(ctx.deps.db, ctx.actor, `mcp.${name}`, app);
        return isToolResult(result) ? result : text(result);
      } catch (err) {
        const expected = err instanceof ToolError || err instanceof AppError || err instanceof AgentError;
        const message = (err as Error).message;
        audit(ctx.deps.db, ctx.actor, `mcp.${name}`, app, { error: message });
        if (!expected) console.error(`[mcp] ${name} failed:`, err);
        return { isError: true, content: [{ type: "text", text: expected ? message : `Internal error: ${message}` }] };
      }
    }) as never,
  );
}

function isToolResult(v: unknown): v is CallToolResult {
  return typeof v === "object" && v !== null && Array.isArray((v as { content?: unknown }).content);
}
