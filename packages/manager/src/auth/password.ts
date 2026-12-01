import { hash, verify } from "@node-rs/argon2";

/** Algorithm.Argon2id; the enum is a `const enum`, which `isolatedModules` cannot import. */
const ARGON2ID = 2;

/** OWASP-recommended argon2id parameters (19 MiB, 2 passes). */
const OPTIONS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const MIN_PASSWORD_LENGTH = 12;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    // Malformed hash: treat as a failed login rather than a server error.
    return false;
  }
}
