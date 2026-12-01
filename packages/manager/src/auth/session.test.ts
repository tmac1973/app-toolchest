import { describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { sessions } from "../db/schema.js";
import { createSession, deleteExpiredSessions, deleteSession, lookupSession, SESSION_TTL_MS } from "./session.js";

const HOUR = 60 * 60 * 1000;

describe("sessions", () => {
  it("stores only the hash of the id", () => {
    const db = openDb(":memory:");
    const s = createSession(db);
    const rows = db.select().from(sessions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.idHash).not.toBe(s.id);
    expect(JSON.stringify(rows)).not.toContain(s.id);
  });

  it("looks up a live session and rejects unknown ids", () => {
    const db = openDb(":memory:");
    const s = createSession(db);
    expect(lookupSession(db, s.id)?.csrfToken).toBe(s.csrfToken);
    expect(lookupSession(db, "nope")).toBeNull();
  });

  it("expires and deletes old sessions", () => {
    const db = openDb(":memory:");
    const t0 = new Date("2026-01-01T00:00:00Z");
    const s = createSession(db, t0);
    expect(lookupSession(db, s.id, new Date(t0.getTime() + SESSION_TTL_MS + 1))).toBeNull();
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });

  it("slides expiry forward, at most hourly", () => {
    const db = openDb(":memory:");
    const t0 = new Date("2026-01-01T00:00:00Z");
    const s = createSession(db, t0);
    const soon = lookupSession(db, s.id, new Date(t0.getTime() + 10 * 60 * 1000));
    expect(soon?.expiresAt.getTime()).toBe(t0.getTime() + SESSION_TTL_MS);
    const later = new Date(t0.getTime() + 2 * HOUR);
    expect(lookupSession(db, s.id, later)?.expiresAt.getTime()).toBe(later.getTime() + SESSION_TTL_MS);
  });

  it("deletes on logout and in the expiry sweep", () => {
    const db = openDb(":memory:");
    const t0 = new Date("2026-01-01T00:00:00Z");
    const a = createSession(db, t0);
    createSession(db, t0);
    deleteSession(db, a.idHash);
    expect(lookupSession(db, a.id, t0)).toBeNull();
    deleteExpiredSessions(db, new Date(t0.getTime() + SESSION_TTL_MS + 1));
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });
});
