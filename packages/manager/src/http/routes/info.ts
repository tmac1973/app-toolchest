import { Hono } from "hono";
import { mcpResourceUrl } from "../../oauth/mount.js";
import { VERSION } from "../../version.js";
import type { AppEnv } from "../context.js";

/** `GET /api/info`: what this server is and where its MCP endpoint is. No authentication. */
export const infoRoutes = new Hono<AppEnv>();

infoRoutes.get("/api/info", (c) =>
  c.json({ name: "app-toolchest", version: VERSION, mcp_url: mcpResourceUrl(c.var.deps.config).href }),
);
