import type { Context } from "hono";
import type { AppEnv } from "./context.js";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Best-effort client IP for rate limiting. The manager listens on loopback
 * behind the host Caddy, so a loopback peer is the proxy: use the last
 * `X-Forwarded-For` entry, which Caddy appended. Otherwise use the peer.
 */
export function clientIp(c: Context<AppEnv>): string {
  // `c.env` is undefined under `app.request()` in tests.
  const env = c.env as AppEnv["Bindings"] | undefined;
  const peer = env?.incoming?.socket.remoteAddress ?? "unknown";
  if (LOOPBACK.has(peer) || peer === "unknown") {
    const xff = c.req.header("x-forwarded-for");
    const last = xff?.split(",").at(-1)?.trim();
    if (last) return last;
  }
  return peer;
}
