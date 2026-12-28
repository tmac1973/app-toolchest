import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DbQueryRequest } from "@toolchest/shared/agent-api";
import { backendAgent, type McpContext } from "../context.js";
import { defineTool } from "../tool.js";
import { targetArg } from "./pocketbase.js";
import { appArg } from "./runtime.js";

/** Part of the server instructions for connections that have this tool. */
export const SQLITE_HINT = "In an app with SQLite, check the schema and data with db_query.";

export function registerSqliteTools(server: McpServer, ctx: McpContext): void {
  defineTool(
    server,
    ctx,
    "db_query",
    {
      title: "Query SQLite",
      description:
        "Run one read-only SQL statement on the SQLite database of an app with a Node server (template node-sqlite), on preview or live. Returns { columns, rows, truncated } with at most 100 rows; long values are cut. Writes, ATTACH and a second statement are refused, and a query is stopped after 5 seconds. SELECT name, sql FROM sqlite_schema shows the schema. To change data or schema, use the app itself or a migration.",
      input: {
        app: appArg,
        target: targetArg,
        sql: DbQueryRequest.shape.sql.describe("One SELECT, WITH … SELECT, EXPLAIN or a reading PRAGMA such as table_info."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app, target, sql }) => backendAgent(ctx, app, "sqlite", "SQLite").dbQuery({ target, sql }),
  );
}
