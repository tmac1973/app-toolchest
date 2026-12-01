import { createMiddleware } from "hono/factory";
import { adminExists } from "../admin.js";
import type { AppEnv } from "../context.js";

/** Only allow a relative in-app path as a post-login redirect. */
export function safeNext(next: string | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  return next;
}

/** Send visitors to `/setup` (no admin yet) or `/login` (not logged in). */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!adminExists(c.var.deps.db)) return c.redirect("/setup");
  if (!c.var.session) {
    const target = c.req.path + (new URL(c.req.url).search || "");
    return c.redirect(`/login?next=${encodeURIComponent(target)}`);
  }
  return next();
});
