/**
 * Runs with Node in a container of the app's template image, without network,
 * on the unpacked backup in /to. Makes PocketBase's data fit to give away:
 * without App Toolchest's own account, stored passwords for other services and
 * request logs, and with new keys, so that no session or reset link from
 * before works in the copy.
 */
export const CLEAN_POCKETBASE = `
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const { superuser } = JSON.parse(readFileSync(0, "utf8"));
for (const f of readdirSync("/to")) {
  if (f.startsWith("auxiliary.db") || f.startsWith(".tc-") || f === "backups") rmSync("/to/" + f, { recursive: true });
}
const db = new DatabaseSync("/to/data.db");
// Deleted text would otherwise stay in the file's free pages.
db.exec("PRAGMA secure_delete = ON; BEGIN");
const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((t) => t.name));
const account = db.prepare("SELECT id FROM _superusers WHERE email = ?").get(superuser);
if (account) {
  for (const t of ["_externalAuths", "_mfas", "_otps", "_authOrigins"]) {
    if (tables.has(t)) db.prepare("DELETE FROM " + t + " WHERE recordRef = ?").run(account.id);
  }
  db.prepare("DELETE FROM _superusers WHERE id = ?").run(account.id);
}
const text = (v) => (typeof v === "string" ? v : Buffer.from(v).toString("utf8"));
const blank = (v) => {
  if (!v || typeof v !== "object") return;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "string" && ["password", "secret", "accessKey", "clientSecret"].includes(k)) v[k] = "";
    else blank(x);
  }
};
const settings = db.prepare("SELECT value FROM _params WHERE id = 'settings'").get();
if (settings) {
  const value = JSON.parse(text(settings.value));
  blank(value);
  db.prepare("UPDATE _params SET value = ? WHERE id = 'settings'").run(JSON.stringify(value));
}
const key = () => {
  let s = "";
  while (s.length < 50) s += randomBytes(64).toString("base64").replace(/[^A-Za-z0-9]/g, "");
  return s.slice(0, 50);
};
for (const c of db.prepare("SELECT id, options FROM _collections WHERE type = 'auth'").all()) {
  const options = JSON.parse(text(c.options));
  blank(options.oauth2);
  for (const v of Object.values(options)) if (v && typeof v === "object" && typeof v.secret === "string") v.secret = key();
  db.prepare("UPDATE _collections SET options = ? WHERE id = ?").run(JSON.stringify(options), c.id);
}
db.exec("COMMIT; VACUUM; PRAGMA journal_mode = DELETE");
db.close();
`;
