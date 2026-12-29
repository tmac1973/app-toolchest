import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { addressesOf } from "../../addresses.js";
import { lookupSession, SESSION_COOKIE, SESSION_TTL_MS, type CreatedSession } from "../../auth/session.js";
import { randomToken, safeEqual } from "../../crypto.js";
import type { AppEnv } from "../context.js";

/** Pre-login CSRF token (double-submit cookie) for the setup and login forms. */
const ANON_CSRF_COOKIE = "tc_csrf";

/** Paths that use bearer/basic auth instead of cookies, so CSRF does not apply. */
const CSRF_EXEMPT_PREFIXES = ["/git/", "/mcp"];

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function secureCookies(c: Context<AppEnv>): boolean {
  return addressesOf(c.var.deps.config).secure;
}

/**
 * Over HTTPS the names start with `__Host-`. Browsers then refuse such a cookie
 * from any other host, so an app's site, which shares our parent domain, can't
 * plant one over ours.
 */
function cookieName(c: Context<AppEnv>, name: string): string {
  return secureCookies(c) ? `__Host-${name}` : name;
}

export function setSessionCookie(c: Context<AppEnv>, session: CreatedSession): void {
  setCookie(c, cookieName(c, SESSION_COOKIE), session.id, {
    httpOnly: true,
    sameSite: "Lax",
    secure: secureCookies(c),
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, cookieName(c, SESSION_COOKIE), { path: "/", secure: secureCookies(c) });
}

/** Load the session from its cookie into `c.var.session`. */
export const sessionMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const id = getCookie(c, cookieName(c, SESSION_COOKIE));
  const session = id ? lookupSession(c.var.deps.db, id) : null;
  if (id && !session) clearSessionCookie(c);
  c.set("session", session);
  await next();
});

/**
 * Expose the CSRF token as `c.var.csrfToken` and check it on unsafe methods.
 * Logged in: the per-session token. Logged out: a random cookie value.
 * Forms send it as `_csrf`; scripts may send the `X-CSRF-Token` header.
 */
export const csrfMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  if (CSRF_EXEMPT_PREFIXES.some((p) => c.req.path.startsWith(p))) {
    c.set("csrfToken", "");
    return next();
  }

  let token = c.var.session?.csrfToken;
  if (!token) {
    token = getCookie(c, cookieName(c, ANON_CSRF_COOKIE));
    if (!token) {
      token = randomToken(24);
      setCookie(c, cookieName(c, ANON_CSRF_COOKIE), token, {
        httpOnly: true,
        sameSite: "Strict",
        secure: secureCookies(c),
        path: "/",
      });
    }
  }
  c.set("csrfToken", token);

  if (UNSAFE_METHODS.has(c.req.method)) {
    let sent = c.req.header("x-csrf-token");
    if (!sent) {
      const contentType = c.req.header("content-type") ?? "";
      if (contentType.includes("form")) {
        const body = await c.req.parseBody();
        sent = typeof body._csrf === "string" ? body._csrf : undefined;
      }
    }
    if (!sent || !safeEqual(sent, token)) {
      return c.text("Invalid or missing CSRF token. Reload the page and try again.", 403);
    }
  }
  return next();
});
