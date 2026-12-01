import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./password.js";

describe("password hashing", () => {
  it("round-trips with argon2id", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(h, "correct horse battery staple")).toBe(true);
    expect(await verifyPassword(h, "wrong password!!")).toBe(false);
  });

  it("treats a malformed hash as a failed check", async () => {
    expect(await verifyPassword("not-a-hash", "whatever")).toBe(false);
  });
});
