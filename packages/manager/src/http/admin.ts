import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { admin } from "../db/schema.js";

const ADMIN_ID = 1;

export function adminExists(db: Db): boolean {
  return db.select({ id: admin.id }).from(admin).where(eq(admin.id, ADMIN_ID)).get() !== undefined;
}

export function getAdmin(db: Db): { username: string; passwordHash: string } | undefined {
  return db
    .select({ username: admin.username, passwordHash: admin.passwordHash })
    .from(admin)
    .where(eq(admin.id, ADMIN_ID))
    .get();
}

/** Insert the single admin row. Returns false if one already exists (lost a race). */
export function createAdmin(db: Db, username: string, passwordHash: string): boolean {
  const result = db
    .insert(admin)
    .values({ id: ADMIN_ID, username, passwordHash })
    .onConflictDoNothing()
    .run();
  return result.changes === 1;
}
