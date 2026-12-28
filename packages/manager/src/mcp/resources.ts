import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireApp, ToolError, type McpContext } from "./context.js";

/**
 * AGENTS.md guides as MCP resources: one per template (the starter's copy),
 * and one per granted app (the app's current copy, so app edits show; the
 * starter's while the app has none).
 */
export function registerResources(server: McpServer, ctx: McpContext): void {
  const { templates, apps, repos } = ctx.deps;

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
    async (uri, vars) => {
      const app = String(vars.app);
      requireApp(ctx, app);
      const view = apps.get(app);
      if (!view) throw new ToolError(`App "${app}" no longer exists.`);
      const own = view.previewCommit ? await repos.readFile(app, view.previewCommit, "AGENTS.md") : null;
      const text = own ?? readFileSync(join(templates.get(view.template).starterDir, "AGENTS.md"), "utf8");
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
