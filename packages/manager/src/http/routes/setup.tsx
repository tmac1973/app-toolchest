import { Hono } from "hono";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../../auth/password.js";
import { createSession } from "../../auth/session.js";
import { audit } from "../../audit.js";
import { SetupPage } from "../../ui/pages/auth.js";
import { adminExists, createAdmin } from "../admin.js";
import type { AppEnv } from "../context.js";
import { setSessionCookie } from "../middleware/session.js";

const USERNAME_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

export const setupRoutes = new Hono<AppEnv>();

setupRoutes.get("/setup", (c) => {
  if (adminExists(c.var.deps.db)) return c.notFound();
  return c.html(<SetupPage csrf={c.var.csrfToken} />);
});

setupRoutes.post("/setup", async (c) => {
  const { db } = c.var.deps;
  if (adminExists(db)) return c.notFound();

  const body = await c.req.parseBody();
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const confirm = typeof body.confirm === "string" ? body.confirm : "";

  let error: string | undefined;
  if (!USERNAME_PATTERN.test(username)) {
    error = "Username must be 1–64 characters: letters, digits, and . _ @ -";
  } else if (password.length < MIN_PASSWORD_LENGTH) {
    error = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  } else if (password !== confirm) {
    error = "The passwords do not match.";
  }
  if (error) {
    return c.html(<SetupPage csrf={c.var.csrfToken} error={error} username={username} />, 400);
  }

  if (!createAdmin(db, username, await hashPassword(password))) return c.notFound();

  setSessionCookie(c, createSession(db));
  audit(db, "admin", "admin.setup", undefined, { username });
  return c.redirect("/", 303);
});
