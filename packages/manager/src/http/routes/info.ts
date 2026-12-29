import { Hono } from "hono";
import { addressesOf } from "../../addresses.js";
import { serverId } from "../../db/index.js";
import { serverTrust } from "../../tls/authority.js";
import { VERSION } from "../../version.js";
import type { AppEnv } from "../context.js";

/**
 * `GET /api/info`: what this server is, where its MCP endpoint is and how to
 * trust it. No authentication, so a client that does not trust the connection
 * yet can't trust the certificate in the answer either: a person has to
 * compare its fingerprint.
 */
export const infoRoutes = new Hono<AppEnv>();

infoRoutes.get("/api/info", (c) => {
  const { config, db } = c.var.deps;
  return c.json({
    name: "app-toolchest",
    version: VERSION,
    mcp_url: addressesOf(config).mcp,
    server_id: serverId(db),
    ...serverTrust(config),
  });
});
