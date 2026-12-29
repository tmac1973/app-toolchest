import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { createApp } from "../http/server.js";
import { makeDeps } from "../testing/stack.test-helper.js";
import { openDb, serverId } from "./index.js";
import { apps } from "./schema.js";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "tc-db-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("gives every app of an older database an id of its own", () => {
  const migrations = join(dir, "migrations");
  cpSync(fileURLToPath(new URL("../../drizzle", import.meta.url)), migrations, { recursive: true });
  const journal = join(migrations, "meta", "_journal.json");
  const all = JSON.parse(readFileSync(journal, "utf8")) as { entries: { tag: string }[] };
  writeFileSync(journal, JSON.stringify({ ...all, entries: all.entries.slice(0, 2) }));
  const file = join(dir, "manager.db");
  const old = new Database(file);
  migrate(drizzle(old), { migrationsFolder: migrations });
  const insert = old.prepare(
    "insert into apps (name, status, template, template_version, preview_port, live_port, agent_port, agent_token_hash, agent_token_enc, pb_superuser_email, pb_superuser_password_enc) values (?, 'running', 'static', '1.0.0', ?, ?, ?, '', '', '', '')",
  );
  ["one", "two", "six"].forEach((name, i) => insert.run(name, i * 3 + 1, i * 3 + 2, i * 3 + 3));
  old.close();

  const db = openDb(file);
  const ids = db.select({ id: apps.appId }).from(apps).all().map((r) => r.id);
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
  db.$client.close();
});

it("keeps the server's id over a restart and a move to network mode", async () => {
  const file = join(dir, "manager.db");
  const first = openDb(file);
  const id = serverId(first);
  first.$client.close();
  const db = openDb(file);
  for (const env of [{}, { TC_NETWORK_HOST: "box.lan" }]) {
    const deps = { ...makeDeps({ TC_DATA_DIR: dir }), db, config: loadConfig({ env: { TC_DATA_DIR: dir, ...env }, configFile: "/nonexistent.toml" }) };
    expect(await (await createApp(deps).request("/api/info")).json()).toMatchObject({ server_id: id, tls: "TC_NETWORK_HOST" in env ? "private" : "none" });
  }
  expect(serverId(openDb(":memory:"))).not.toBe(id);
  db.$client.close();
});
