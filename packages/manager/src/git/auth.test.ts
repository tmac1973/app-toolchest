import { describe, expect, it } from "vitest";
import { openDb } from "../db/index.js";
import { apps, oauthClients } from "../db/schema.js";
import { basicPassword, gitAuthorized } from "./auth.js";
import { createGitToken, listGitTokens, newGitToken, revokeGitToken, revokeGitTokensForClient } from "./tokens.js";

function dbWithApps(...names: string[]) {
  const db = openDb(":memory:");
  names.forEach((name, i) =>
    db
      .insert(apps)
      .values({
        name,
        status: "running",
        template: "t",
        templateVersion: "1.0.0",
        previewPort: 1000 + i * 3,
        livePort: 1001 + i * 3,
        agentPort: 1002 + i * 3,
        agentTokenHash: "h",
        agentTokenEnc: "e",
        pbSuperuserEmail: "a@b.c",
        pbSuperuserPasswordEnc: "e",
      })
      .run(),
  );
  return db;
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

describe("git tokens", () => {
  it("are prefixed base62 with 43 chars of entropy", () => {
    const t = newGitToken();
    expect(t).toMatch(/^tcg_[0-9A-Za-z]{43}$/);
    expect(newGitToken()).not.toBe(t);
  });

  it("authorize only their own app, and stop working when revoked", () => {
    const db = dbWithApps("alpha", "beta");
    const { id, token } = createGitToken(db, "alpha", { kind: "personal", label: "laptop" });
    expect(gitAuthorized(db, "alpha", basic("anyone", token))).toBe(true);
    expect(gitAuthorized(db, "beta", basic("anyone", token))).toBe(false);
    expect(listGitTokens(db, "alpha")[0]?.lastUsedAt).toBeInstanceOf(Date);

    expect(revokeGitToken(db, "beta", id)).toBe(false);
    expect(revokeGitToken(db, "alpha", id)).toBe(true);
    expect(gitAuthorized(db, "alpha", basic("anyone", token))).toBe(false);
  });

  it("rejects missing, malformed and unknown credentials", () => {
    const db = dbWithApps("alpha");
    expect(gitAuthorized(db, "alpha", undefined)).toBe(false);
    expect(gitAuthorized(db, "alpha", "Bearer x")).toBe(false);
    expect(gitAuthorized(db, "alpha", basic("u", "not-a-token"))).toBe(false);
    expect(gitAuthorized(db, "alpha", basic("u", newGitToken()))).toBe(false);
  });

  it("revokes an OAuth client's tokens per app or everywhere", () => {
    const db = dbWithApps("alpha", "beta");
    db.insert(oauthClients).values({ clientId: "c1", redirectUris: [], metadata: {} }).run();
    const a = createGitToken(db, "alpha", { kind: "oauth", clientId: "c1" });
    const b = createGitToken(db, "beta", { kind: "oauth", clientId: "c1" });
    const personal = createGitToken(db, "alpha", { kind: "personal", label: "me" });
    expect(revokeGitTokensForClient(db, "c1", "alpha")).toBe(1);
    expect(gitAuthorized(db, "alpha", basic("u", a.token))).toBe(false);
    expect(gitAuthorized(db, "beta", basic("u", b.token))).toBe(true);
    expect(revokeGitTokensForClient(db, "c1")).toBe(1);
    expect(gitAuthorized(db, "beta", basic("u", b.token))).toBe(false);
    expect(gitAuthorized(db, "alpha", basic("u", personal.token))).toBe(true);
  });
});

describe("basicPassword", () => {
  it("extracts the password and tolerates colons in it", () => {
    expect(basicPassword(basic("u", "p:a:ss"))).toBe("p:a:ss");
    expect(basicPassword("basic " + Buffer.from(":tok").toString("base64"))).toBe("tok");
    expect(basicPassword("Basic !!!")).toBeNull();
    expect(basicPassword(undefined)).toBeNull();
  });
});
