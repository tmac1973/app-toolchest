import type { IncomingMessage } from "node:http";
import type { Context } from "hono";
import type { AppEnv } from "./context.js";

/**
 * The header in which the host Caddy passes on who sent a request. Caddy sets
 * it on every route, over anything the client sent under this name, and only
 * believes `X-Forwarded-For` from a proxy the owner trusts.
 */
export const CLIENT_IP_HEADER = "X-Toolchest-Client-IP";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Who sent a request, for rate limiting. The manager listens on loopback
 * behind the host Caddy, so only a peer there is asked for the header.
 */
function resolve(peer: string | undefined, header: string | undefined): string {
  if (peer === undefined || LOOPBACK.has(peer)) return header?.trim() || (peer ?? "unknown");
  return peer;
}

export function clientIp(c: Context<AppEnv>): string {
  // `c.env` is undefined under `app.request()` in tests.
  const env = c.env as AppEnv["Bindings"] | undefined;
  return resolve(env?.incoming?.socket.remoteAddress, c.req.header(CLIENT_IP_HEADER));
}

/** Make Express, which trusts loopback, find the same address in `X-Forwarded-For` as `clientIp` does. */
export function useClientIp(req: IncomingMessage): void {
  const header = req.headers[CLIENT_IP_HEADER.toLowerCase()];
  req.headers["x-forwarded-for"] = resolve(req.socket.remoteAddress, Array.isArray(header) ? header[0] : header);
}
