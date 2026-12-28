import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MigrationsResponse } from "@toolchest/shared/agent-api";
import { readText, writeAtomic } from "../files.js";

const APPLIED_FILE = ".tc-applied.json";

/** Migration files present now (`pb_migrations/*.js`), sorted. */
export async function listMigrationFiles(srcDir: string): Promise<string[]> {
  try {
    return (await readdir(join(srcDir, "pb_migrations"))).filter((f) => f.endsWith(".js")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Record which migration files were present when PocketBase last started
 * successfully. PocketBase applies pending migrations on start, so these
 * are the applied ones.
 */
export async function recordApplied(srcDir: string, pbData: string): Promise<void> {
  const files = await listMigrationFiles(srcDir);
  await writeAtomic(join(pbData, APPLIED_FILE), JSON.stringify(files));
}

export async function migrationStatus(srcDir: string, pbData: string): Promise<MigrationsResponse> {
  const present = await listMigrationFiles(srcDir);
  const raw = await readText(join(pbData, APPLIED_FILE));
  const recorded = new Set(raw ? (JSON.parse(raw) as string[]) : []);
  return {
    applied: present.filter((f) => recorded.has(f)),
    pending: present.filter((f) => !recorded.has(f)),
  };
}
