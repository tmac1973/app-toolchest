import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Everything the app stores belongs in here. Preview and live each have their own. */
export const DATA_DIR = process.env.DATA_DIR ?? "data";
const MIGRATIONS = join(import.meta.dirname, "..", "migrations");

mkdirSync(DATA_DIR, { recursive: true });
export const db = new DatabaseSync(join(DATA_DIR, "app.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
migrate();

/**
 * Apply new files from migrations/ in order, each in a transaction. A file
 * that was applied must not change afterwards: this database would not get the
 * change, while a new one would.
 */
function migrate(): void {
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  const applied = new Map(db.prepare("SELECT name, hash FROM _migrations").all().map((r) => [r.name, r.hash]));
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();

  // Off while migrating, so that rebuilding a table does not delete the rows that refer to it. Checked instead.
  db.exec("PRAGMA foreign_keys = OFF");
  for (const name of files) {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name)) throw new Error(`migrations/${name}: name it like 0002_add_notes.sql`);
    const sql = readFileSync(join(MIGRATIONS, name), "utf8");
    const hash = createHash("sha256").update(sql).digest("hex");
    if (applied.has(name)) {
      if (applied.get(name) !== hash) throw new Error(`migrations/${name} was changed after it was applied. Restore it, and put the change in a new file.`);
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      if (!db.isTransaction) throw new Error("it must not contain COMMIT or ROLLBACK");
      const broken = db.prepare("PRAGMA foreign_key_check").all();
      if (broken.length > 0) throw new Error(`it leaves ${broken.length} row(s) of ${String(broken[0]?.table)} referring to nothing`);
      db.prepare("INSERT INTO _migrations (name, hash) VALUES (?, ?)").run(name, hash);
      db.exec("COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw new Error(`migrations/${name} failed: ${(err as Error).message}`, { cause: err });
    }
    console.log(`applied migrations/${name}`);
  }
  db.exec("PRAGMA foreign_keys = ON");
}
