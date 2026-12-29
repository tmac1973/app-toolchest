import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadOrCreateSecretKey, open, randomPassword, randomToken, safeEqual, seal } from "./crypto.js";

describe("secret key and seal/open", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-crypto-"));

  it("creates a 0600 key once and reuses it", () => {
    const a = loadOrCreateSecretKey(dir);
    const b = loadOrCreateSecretKey(dir);
    expect(a.equals(b)).toBe(true);
    expect(a.length).toBe(32);
    expect(statSync(join(dir, "secret.key")).mode & 0o777).toBe(0o600);
  });

  it("round-trips and uses a fresh IV each time", () => {
    const key = loadOrCreateSecretKey(dir);
    const s1 = seal(key, "hunter2-but-longer");
    const s2 = seal(key, "hunter2-but-longer");
    expect(s1).not.toBe(s2);
    expect(open(key, s1)).toBe("hunter2-but-longer");
  });

  it("detects tampering and wrong keys", () => {
    const key = loadOrCreateSecretKey(dir);
    const sealed = seal(key, "secret");
    const parts = sealed.split(".");
    const ct = Buffer.from(parts[3]!, "base64url");
    ct[0] = ct[0]! ^ 1;
    parts[3] = ct.toString("base64url");
    expect(() => open(key, parts.join("."))).toThrow();
    expect(() => open(Buffer.alloc(32, 7), sealed)).toThrow();
    expect(() => open(key, "garbage")).toThrow(/Malformed/);
  });
});

describe("helpers", () => {
  it("randomToken has the requested entropy", () => {
    expect(Buffer.from(randomToken(32), "base64url").length).toBe(32);
  });
  it("randomPassword never looks like a command-line option", () => {
    for (let i = 0; i < 500; i++) expect(randomPassword()).toMatch(/^[0-9a-f]{36}$/);
  });

  it("safeEqual", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});
