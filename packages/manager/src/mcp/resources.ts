import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { appPaths } from "../apps/paths.js";
import { ToolError, requireApp, type McpContext } from "./context.js";

/**
 * AGENTS.md guides as MCP resources: one per template (the starter's copy),
 * and one per granted app (the app's current copy, so app edits show).
 */
export function registerResources(server: McpServer, ctx: McpContext): void {
  const { templates, apps, config } = ctx.deps;

  for (const t of templates.list()) {
    const uri = `toolchest://templates/${t.id}/AGENTS.md`;
    server.registerResource(
      `template-${t.id}-agents-md`,
      uri,
      {
        title: `AGENTS.md for the ${t.id} template`,
        description: `How to work on an app built from ${t.id} ${t.version}.`,
        mimeType: "text/markdown",
      },
      () => ({ contents: [{ uri, mimeType: "text/markdown", text: readFileSync(join(t.starterDir, "AGENTS.md"), "utf8") }] }),
    );
  }

  server.registerResource(
    "app-agents-md",
    new ResourceTemplate("toolchest://apps/{app}/AGENTS.md", {
      list: () => ({
        resources: apps
          .list()
          .filter((a) => ctx.grants.apps.has(a.name))
          .map((a) => ({ uri: `toolchest://apps/${a.name}/AGENTS.md`, name: `${a.name} AGENTS.md`, mimeType: "text/markdown" })),
      }),
    }),
    { title: "An app's AGENTS.md", description: "The app's own working guide, as of the commit on preview.", mimeType: "text/markdown" },
    (uri, vars) => {
      const app = String(vars.app);
      requireApp(ctx, app);
      let body: string;
      try {
        body = readFileSync(join(appPaths(config.dataDir, app).src, "AGENTS.md"), "utf8");
      } catch {
        throw new ToolError(`App "${app}" has no AGENTS.md on preview.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: body }] };
    },
  );
}
