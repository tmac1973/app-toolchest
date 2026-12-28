import { execFile } from "node:child_process";
import type { DbQueryResponse } from "@toolchest/shared/agent-api";
import { HttpError } from "../http-error.js";

const TIMEOUT_MS = 5000;

/**
 * Runs in its own process, so that a slow query can be killed and cannot hold
 * up the agent. The file is opened read-only, but that alone still allows
 * ATTACH (preview could read live) and temporary tables; the authorizer only
 * lets reads through.
 */
const SCRIPT = `
import { readFileSync } from "node:fs";
import { constants as c, DatabaseSync } from "node:sqlite";
const MAX_ROWS = 100, MAX_CELL = 2000, MAX_TOTAL = 40000;
const PRAGMAS = new Set(["table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_key_list", "foreign_key_check", "integrity_check", "quick_check"]);
const READS = new Set([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
const cell = (v) => {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (v instanceof Uint8Array) return "<blob, " + v.length + " bytes>";
  if (typeof v === "string" && v.length > MAX_CELL) return v.slice(0, MAX_CELL) + "… (" + v.length + " characters)";
  return v;
};
try {
  const { file, sql } = JSON.parse(readFileSync(0, "utf8"));
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  db.setAuthorizer((action, name) =>
    READS.has(action) || (action === c.SQLITE_PRAGMA && PRAGMAS.has(name)) ? c.SQLITE_OK : c.SQLITE_DENY);
  const statement = db.prepare(sql);
  // prepare() compiles the first statement and ignores the rest.
  if (!/^(\\s|;|--[^\\n]*(\\n|$)|\\/\\*[^]*?\\*\\/)*$/.test(sql.slice(statement.sourceSQL.length))) {
    throw new Error("only one statement is allowed");
  }
  statement.setReadBigInts(true);
  const rows = [];
  let truncated = false, total = 0;
  for (const raw of statement.iterate()) {
    const row = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, cell(v)]));
    total += JSON.stringify(row).length;
    if (rows.length === MAX_ROWS || (rows.length > 0 && total > MAX_TOTAL)) { truncated = true; break; }
    rows.push(row);
  }
  process.stdout.write(JSON.stringify({ columns: statement.columns().map((x) => x.name), rows, truncated }));
} catch (err) {
  const denied = /not authorized|readonly database|prohibited/.test(err.message);
  process.stdout.write(JSON.stringify({ error: denied ? err.message + " (db_query can only read this database)" : err.message }));
}
`;

/** Run one read-only statement on a SQLite file. */
export function queryDatabase(file: string, sql: string): Promise<DbQueryResponse> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["--max-old-space-size=128", "--input-type=module", "-e", SCRIPT],
      { env: {}, timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (child.signalCode === "SIGKILL") return reject(new HttpError(400, `the query took longer than ${TIMEOUT_MS / 1000} seconds and was stopped`));
        if (err) return reject(new HttpError(500, `the query process failed: ${stderr.trim().slice(-500) || err.message}`));
        const result = JSON.parse(stdout) as DbQueryResponse | { error: string };
        if ("error" in result) reject(new HttpError(400, `SQLite: ${result.error}`));
        else resolve(result);
      },
    );
    child.stdin?.on("error", () => {}); // It ended early; the callback says why.
    child.stdin?.end(JSON.stringify({ file, sql }));
  });
}
