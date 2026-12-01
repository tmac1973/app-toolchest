import type { Db } from "../db/index.js";
import { verifyGitToken } from "./tokens.js";

/** Password from an HTTP Basic `Authorization` header (the username is ignored). */
export function basicPassword(header: string | undefined): string | null {
  if (!header?.toLowerCase().startsWith("basic ")) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  return colon === -1 ? null : decoded.slice(colon + 1);
}

/** True if the request carries a live git token for `app`. */
export function gitAuthorized(db: Db, app: string, authorization: string | undefined): boolean {
  const password = basicPassword(authorization);
  return password !== null && verifyGitToken(db, password, app);
}
