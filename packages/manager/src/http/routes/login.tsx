import { Hono, type Context } from "hono";
import { addressesOf } from "../../addresses.js";
import { hashPassword, verifyPassword } from "../../auth/password.js";
import { createSession, deleteSession } from "../../auth/session.js";
import { audit } from "../../audit.js";
import { randomToken, safeEqual } from "../../crypto.js";
import { LoginPage } from "../../ui/pages/auth.js";
import { adminExists, getAdmin } from "../admin.js";
import { clientIp } from "../client-ip.js";
import type { AppEnv } from "../context.js";
import { safeNext } from "../middleware/require-admin.js";
import { clearSessionCookie, setSessionCookie } from "../middleware/session.js";

/** Verified against when the username is wrong, so both failure paths cost one argon2 verify. */
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomToken());
  return dummyHash;
}

/** Whether to tell visitors about the certificate they may have to trust. */
function hasOwnCertificate(c: Context<AppEnv>): boolean {
  return addressesOf(c.var.deps.config).certificate !== null;
}

export const loginRoutes = new Hono<AppEnv>();

loginRoutes.get("/login", (c) => {
  if (!adminExists(c.var.deps.db)) return c.redirect("/setup");
  const next = safeNext(c.req.query("next"));
  if (c.var.session) return c.redirect(next);
  return c.html(<LoginPage certificate={hasOwnCertificate(c)} csrf={c.var.csrfToken} next={next} />);
});

loginRoutes.post("/login", async (c) => {
  const { db, loginLimiter } = c.var.deps;
  const admin = getAdmin(db);
  if (!admin) return c.redirect("/setup", 303);

  const body = await c.req.parseBody();
  const next = safeNext(typeof body.next === "string" ? body.next : undefined);
  const ip = clientIp(c);

  if (loginLimiter.isBlocked(ip)) {
    return c.html(
      <LoginPage certificate={hasOwnCertificate(c)} csrf={c.var.csrfToken} next={next} error="Too many failed attempts. Wait a minute and try again." />,
      429,
    );
  }

  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const userOk = safeEqual(username, admin.username);
  const passOk = await verifyPassword(userOk ? admin.passwordHash : await getDummyHash(), password);

  if (!userOk || !passOk) {
    loginLimiter.recordFailure(ip);
    audit(db, "anonymous", "admin.login_failed", undefined, { ip });
    return c.html(<LoginPage certificate={hasOwnCertificate(c)} csrf={c.var.csrfToken} next={next} error="Wrong username or password." />, 401);
  }

  loginLimiter.reset(ip);
  // New session id on every login (no session fixation).
  if (c.var.session) deleteSession(db, c.var.session.idHash);
  setSessionCookie(c, createSession(db));
  audit(db, "admin", "admin.login", undefined, { ip });
  return c.redirect(next, 303);
});

loginRoutes.post("/logout", (c) => {
  const { db } = c.var.deps;
  if (c.var.session) {
    deleteSession(db, c.var.session.idHash);
    audit(db, "admin", "admin.logout");
  }
  clearSessionCookie(c);
  return c.redirect("/login", 303);
});
