import { eq, lt } from "drizzle-orm";
import { randomToken, sha256 } from "../crypto.js";
import type { Db } from "../db/index.js";
import { sessions } from "../db/schema.js";

export const SESSION_COOKIE = "tc_session";
/** Pre-login CSRF token (double-submit cookie) for the setup and login forms. */
export const ANON_CSRF_COOKIE = "tc_csrf";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Extend a session at most this often, so every request does not write. */
const SLIDE_EVERY_MS = 60 * 60 * 1000;

export interface Session {
  idHash: string;
  csrfToken: string;
  expiresAt: Date;
}

export interface CreatedSession extends Session {
  /** The raw id for the cookie. Never stored. */
  id: string;
}

export function createSession(db: Db, now = new Date()): CreatedSession {
  const id = randomToken(32);
  const row = {
    idHash: sha256(id),
    csrfToken: randomToken(32),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    lastSeenAt: now,
  };
  db.insert(sessions).values(row).run();
  return { id, idHash: row.idHash, csrfToken: row.csrfToken, expiresAt: row.expiresAt };
}

/**
 * Find a live session by its raw cookie id. Expired sessions are deleted and
 * return null. Live sessions slide their expiry forward (at most hourly).
 */
export function lookupSession(db: Db, id: string, now = new Date()): Session | null {
  const idHash = sha256(id);
  const row = db.select().from(sessions).where(eq(sessions.idHash, idHash)).get();
  if (!row) return null;
  if (row.expiresAt.getTime() <= now.getTime()) {
    db.delete(sessions).where(eq(sessions.idHash, idHash)).run();
    return null;
  }
  let expiresAt = row.expiresAt;
  if (now.getTime() - row.lastSeenAt.getTime() >= SLIDE_EVERY_MS) {
    expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    db.update(sessions).set({ expiresAt, lastSeenAt: now }).where(eq(sessions.idHash, idHash)).run();
  }
  return { idHash, csrfToken: row.csrfToken, expiresAt };
}

export function deleteSession(db: Db, idHash: string): void {
  db.delete(sessions).where(eq(sessions.idHash, idHash)).run();
}

export function deleteExpiredSessions(db: Db, now = new Date()): void {
  db.delete(sessions).where(lt(sessions.expiresAt, now)).run();
}
