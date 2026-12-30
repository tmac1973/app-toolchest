import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = "v1";

export type SecretKey = Buffer;

/**
 * Load `<dataDir>/secret.key`, creating it (mode 0600) on first start.
 * The key encrypts secrets the manager must read back later.
 */
export function loadOrCreateSecretKey(dataDir: string): SecretKey {
  const path = join(dataDir, "secret.key");
  try {
    const key = readFileSync(path);
    if (key.length !== KEY_BYTES) throw new Error(`${path} must be exactly ${KEY_BYTES} bytes`);
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const key = randomBytes(KEY_BYTES);
  // `wx` fails if another process created the file in the meantime.
  writeFileSync(path, key, { mode: 0o600, flag: "wx" });
  return key;
}

/** Encrypt with AES-256-GCM. Output: `v1.<iv>.<tag>.<ciphertext>`, base64url parts. */
export function seal(key: SecretKey, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ct].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(".");
}

/** Decrypt a value from `seal`. Throws if it was tampered with or uses another key. */
export function open(key: SecretKey, sealed: string): string {
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("Malformed sealed value");
  const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("Malformed sealed value");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64url")), decipher.final()]).toString("utf8");
}

/** A random token as base64url (default 32 bytes of entropy). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** A random id that nobody can guess: 32 hex digits, like the ones a migration makes with `hex(randomblob(16))`. */
export function randomId(): string {
  return randomBytes(16).toString("hex");
}

/**
 * A random password that is safe as a command-line argument. A base64url one
 * starts with "-" once in 64 times, and `pocketbase superuser upsert` takes
 * that for an option.
 */
export function randomPassword(): string {
  return randomBytes(18).toString("hex");
}

/** SHA-256 hex digest, for storing bearer tokens and session ids. */
export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
