import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { sha256 } from "../crypto.js";
import type { Db } from "../db/index.js";
import { gitTokens } from "../db/schema.js";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const GIT_TOKEN_PREFIX = "tcg_";

/** 32 random bytes as base62 (43 chars), prefixed so leaked tokens are recognizable. */
export function newGitToken(): string {
  let n = BigInt(`0x${randomBytes(32).toString("hex")}`);
  let out = "";
  while (out.length < 43) {
    out = BASE62[Number(n % 62n)]! + out;
    n /= 62n;
  }
  return GIT_TOKEN_PREFIX + out;
}

export type GitTokenSource = { kind: "personal"; label: string } | { kind: "oauth"; clientId: string };

export interface GitTokenInfo {
  id: number;
  source: "personal" | "oauth";
  label: string | null;
  clientId: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

/** Create a token for one app. The raw token is returned once and never stored. */
export function createGitToken(db: Db, app: string, source: GitTokenSource): { id: number; token: string } {
  const token = newGitToken();
  const row = db
    .insert(gitTokens)
    .values({
      tokenHash: sha256(token),
      appName: app,
      source: source.kind,
      clientId: source.kind === "oauth" ? source.clientId : null,
      label: source.kind === "personal" ? source.label : null,
    })
    .returning({ id: gitTokens.id })
    .get();
  return { id: row.id, token };
}

/** The app a live token grants, or null. Records last use. */
export function verifyGitToken(db: Db, token: string, app: string): boolean {
  if (!token.startsWith(GIT_TOKEN_PREFIX)) return false;
  const row = db
    .select({ id: gitTokens.id, appName: gitTokens.appName, revokedAt: gitTokens.revokedAt })
    .from(gitTokens)
    .where(eq(gitTokens.tokenHash, sha256(token)))
    .get();
  if (!row || row.revokedAt || row.appName !== app) return false;
  db.update(gitTokens).set({ lastUsedAt: new Date() }).where(eq(gitTokens.id, row.id)).run();
  return true;
}

export function listGitTokens(db: Db, app: string): GitTokenInfo[] {
  return db
    .select({
      id: gitTokens.id,
      source: gitTokens.source,
      label: gitTokens.label,
      clientId: gitTokens.clientId,
      createdAt: gitTokens.createdAt,
      lastUsedAt: gitTokens.lastUsedAt,
      revokedAt: gitTokens.revokedAt,
    })
    .from(gitTokens)
    .where(eq(gitTokens.appName, app))
    .orderBy(desc(gitTokens.createdAt))
    .all();
}

/** Revoke one token of an app. Returns false if no such live token. */
export function revokeGitToken(db: Db, app: string, id: number): boolean {
  const res = db
    .update(gitTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(gitTokens.id, id), eq(gitTokens.appName, app), isNull(gitTokens.revokedAt)))
    .run();
  return res.changes === 1;
}

/**
 * Revoke the git tokens issued to an OAuth client — for one app (its grant
 * was removed) or all apps (the client was revoked).
 */
export function revokeGitTokensForClient(db: Db, clientId: string, app?: string): number {
  const where = app
    ? and(eq(gitTokens.clientId, clientId), eq(gitTokens.appName, app), isNull(gitTokens.revokedAt))
    : and(eq(gitTokens.clientId, clientId), isNull(gitTokens.revokedAt));
  return db.update(gitTokens).set({ revokedAt: new Date() }).where(where).run().changes;
}
