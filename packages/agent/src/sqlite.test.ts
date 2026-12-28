import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent } from "./agent.js";
import { queryDatabase } from "./backends/sqlite-query.js";
import { entryOutside, loadSqliteConfig, SqliteDriver } from "./backends/sqlite.js";
import { freePort, makeEnv, SHA_A, SHA_B, waitFor, type TestEnv } from "./env.test-helper.js";

const DB_TS = fileURLToPath(new URL("../../../templates/node-sqlite/starter/server/db.ts", import.meta.url));

/** The app contract without npm packages, on the starter's real db.ts. Answers with its notes and what it can see. */
const SERVER = `
import { createServer } from "node:http";
import { db } from "./db.ts";
createServer((req, res) => {
  if (req.url === "/api/add") db.exec("INSERT INTO notes (title) VALUES ('added')");
  const notes = db.prepare("SELECT title FROM notes ORDER BY id").all().map((n) => n.title);
  res.end(JSON.stringify({ notes, mode: process.env.NODE_ENV, secrets: Object.keys(process.env).filter((k) => k.startsWith("TC_")) }));
}).listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`;
const INIT = "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT);";

describe("backend sqlite", { timeout: 30_000 }, () => {
  let env: TestEnv;
  let agent: Agent;
  let ports: { preview: number; live: number };
  let data: { preview: string; live: string };
  const live = (...p: string[]) => join(env.config.liveDir, ...p);
  const wait = (job: { id: string }) => agent.jobs.wait(job.id);

  const makeAgent = () => {
    const o = loadSqliteConfig({
      TC_DATA: data.live,
      TC_DATA_PREVIEW: data.preview,
      TC_SERVER_PREVIEW_PORT: String(ports.preview),
      TC_SERVER_LIVE_PORT: String(ports.live),
      TC_NODE_BIN: process.execPath,
      TC_SERVER_READY_TIMEOUT_MS: "5000",
    });
    return new Agent(env.config, env.logs, new SqliteDriver(env.config, o, env.logs), env.template);
  };
  const write = (dir: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
  };
  const app = (dir: string, migrations: Record<string, string> = {}) => {
    write(dir, { "server/index.ts": SERVER, "migrations/0001_init.sql": INIT });
    for (const [name, sql] of Object.entries(migrations)) write(dir, { [`migrations/${name}`]: sql });
    cpSync(DB_TS, join(dir, "server", "db.ts"));
  };
  /** Build the commit from src plus these migrations and put it live. */
  const promote = (sha: string, migrations: Record<string, string> = {}) => {
    const dir = join(env.config.buildDir, sha);
    cpSync(env.config.srcDir, dir, { recursive: true });
    app(dir, migrations);
    return wait(agent.enqueueBuild(sha));
  };
  const ask = async (side: "preview" | "live", path = "/api") =>
    (await (await fetch(`http://127.0.0.1:${ports[side]}${path}`)).json()) as { notes: string[]; mode: string; secrets: string[] };
  const notes = async (side: "preview" | "live") => (await ask(side)).notes;
  const expectLiveOn = async (sha: string, expected: string[]) => {
    expect(await agent.status()).toMatchObject({ liveCommit: sha, ready: true });
    expect(await notes("live")).toEqual(expected);
    for (const left of [".activating", "data-rollback"]) expect(existsSync(live(left)), left).toBe(false);
    expect(readdirSync(data.live)).not.toContain(".incoming");
  };

  beforeEach(async () => {
    env = await makeEnv();
    ports = { preview: await freePort(), live: await freePort() };
    data = { preview: join(env.root, "data_preview"), live: join(env.root, "data") };
    app(env.config.srcDir);
    agent = makeAgent();
    await agent.boot();
    await agent.jobs.idle();
  });
  afterEach(async () => {
    await agent.shutdown();
    await env.cleanup();
  });

  it("runs only preview before the first promote", async () => {
    await waitFor(async () => (await agent.status()).ready === true);
    const status = await agent.status();
    expect(status.processes.find((p) => p.name === "server-live")).toMatchObject({ state: "stopped", wanted: false });
    expect(await ask("preview")).toEqual({ notes: [], mode: "development", secrets: [] });
    await agent.restart("all");
    expect((await agent.status()).processes.find((p) => p.name === "server-live")).toMatchObject({ wanted: false });
    await expect(agent.backend.query!({ target: "live", sql: "select 1" })).rejects.toThrow(/no live database yet/);
    expect(await agent.backend.query!({ target: "preview", sql: "select name from _migrations" })).toMatchObject({ rows: [{ name: "0001_init.sql" }] });
  });

  it("is ready without code, and a restart starts nothing", async () => {
    await agent.shutdown();
    rmSync(env.config.srcDir, { recursive: true });
    mkdirSync(env.config.srcDir);
    agent = makeAgent();
    await agent.boot();
    await waitFor(async () => (await agent.status()).ready === true);
    await agent.restart("all");
    expect((await agent.status()).processes.filter((p) => p.wanted).map((p) => p.name)).toEqual(["caddy"]);
  });

  it("a sync restarts the server only if its code changed, and fails when it does not start", async () => {
    write(env.config.srcDir, { "src/main.ts": "console.log('new frontend')" });
    expect((await wait(agent.enqueueSync(SHA_A))).result).toMatchObject({ serverRestarted: false });
    write(env.config.srcDir, { "migrations/0002_more.sql": "INSERT INTO notes (title) VALUES ('from migration');" });
    expect((await wait(agent.enqueueSync(SHA_A))).result).toMatchObject({ serverRestarted: true });
    expect(await notes("preview")).toEqual(["from migration"]);

    write(env.config.srcDir, { "migrations/0003_bad.sql": "DELETE FROM notes; INSERT INTO nowhere VALUES (1);" });
    const failed = await wait(agent.enqueueSync(SHA_B));
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed.logTail.join("\n")).toContain("migrations/0003_bad.sql failed: no such table: nowhere");
    // The fix may replace the file, because nothing of it was applied.
    write(env.config.srcDir, { "migrations/0003_bad.sql": "INSERT INTO notes (title) VALUES ('fixed');" });
    expect((await wait(agent.enqueueSync(SHA_B))).status).toBe("succeeded");
    expect(await notes("preview")).toEqual(["from migration", "fixed"]);
  });

  it("promotes with its own data, and a failing migration changes nothing", async () => {
    expect(await promote(SHA_A)).toMatchObject({ status: "succeeded", error: null });
    expect(env.npmCalls()).toContain(`ci .tmp-${SHA_A}`);
    await ask("live", "/api/add");
    expect(await ask("live")).toEqual({ notes: ["added"], mode: "production", secrets: [] });
    expect(await notes("preview")).toEqual([]);

    const bad = await promote(SHA_B, { "0002_ok.sql": "DELETE FROM notes;", "0003_bad.sql": "SELEKT;" });
    expect(bad.status).toBe("failed");
    expect(bad.logTail.join("\n")).toContain("migrations/0003_bad.sql failed");
    await expectLiveOn(SHA_A, ["added"]);
  });

  it("goes back after a crash in the middle of a promote", async () => {
    await promote(SHA_A);
    await ask("live", "/api/add");
    await agent.shutdown();
    // What a promote to B leaves if it dies after its migration deleted the rows.
    cpSync(data.live, live("data-rollback"), { recursive: true });
    writeFileSync(live(".activating"), JSON.stringify({ from: SHA_A, to: SHA_B }));
    const db = new DatabaseSync(join(data.live, "app.db"));
    db.exec("DELETE FROM notes");
    db.close();
    agent = makeAgent();
    await agent.boot();
    await agent.jobs.idle();
    await waitFor(async () => (await agent.status()).ready === true);
    await expectLiveOn(SHA_A, ["added"]);
  });

  it("backs up and restores the database and other files", async () => {
    await promote(SHA_A);
    await ask("live", "/api/add");
    write(data.live, { "uploads/a photo.txt": "photo" });
    const { result } = await wait(agent.enqueueBackup("manual"));
    const name = result!.name as string;
    expect(name).toMatch(/^manual-.*\.tar\.gz$/);
    expect((await agent.backend.listBackups()).map((b) => b.key)).toEqual([name]);
    const listing = execFileSync("tar", ["-tzf", join(data.live, "backups", name)], { encoding: "utf8" }).trim().split("\n");
    expect(listing.sort()).toEqual(["./", "./app.db", "./uploads/", "./uploads/a photo.txt"]);

    await agent.backend.query!({ target: "live", sql: "select 1" });
    await ask("live", "/api/add");
    rmSync(join(data.live, "uploads"), { recursive: true });
    write(data.live, { "later.txt": "x" });
    expect(await wait(agent.enqueueRestore(name))).toMatchObject({ status: "succeeded", error: null });
    await expectLiveOn(SHA_A, ["added"]);
    expect(readFileSync(join(data.live, "uploads", "a photo.txt"), "utf8")).toBe("photo");
    expect(readdirSync(data.live)).not.toContain("later.txt");
    expect((await agent.backend.listBackups()).map((b) => b.key)).toEqual([name]);
  });

  it("refuses a backup that is missing, damaged, unsafe or does not start, and keeps the data", async () => {
    await promote(SHA_A);
    await ask("live", "/api/add");
    const backups = join(data.live, "backups");
    mkdirSync(backups, { recursive: true });
    const outside = join(env.root, "outside");
    write(env.root, { outside: "x", "broken/app.db": "this is not a database, but long enough to be read as one".repeat(20) });
    execFileSync("tar", ["-czPf", join(backups, "absolute.tar.gz"), outside]);
    execFileSync("tar", ["-czPf", join(backups, "parent.tar.gz"), "../outside"], { cwd: env.config.srcDir });
    execFileSync("tar", ["-czf", join(backups, "broken.tar.gz"), "-C", join(env.root, "broken"), "."]);
    writeFileSync(join(backups, "damaged.tar.gz"), "not an archive");
    for (const [name, error] of [
      ["absolute.tar.gz", /outside the data directory/],
      ["parent.tar.gz", /outside the data directory/],
      ["damaged.tar.gz", /damaged/],
      ["missing.tar.gz", /no backup named/],
      ["broken.tar.gz", /did not become healthy/],
    ] as const) {
      const job = await wait(agent.enqueueRestore(name));
      expect(job.status, name).toBe("failed");
      expect(job.error, name).toMatch(error);
      await expectLiveOn(SHA_A, ["added"]);
    }
  });

  it("copies live data to preview", async () => {
    await promote(SHA_A);
    await ask("live", "/api/add");
    write(data.live, { "uploads/a.txt": "photo" });
    write(data.preview, { "old.txt": "x" });
    expect(await wait(agent.enqueueCopyData())).toMatchObject({ status: "succeeded", error: null });
    expect(await notes("preview")).toEqual(["added"]);
    expect(readdirSync(data.preview).filter((n) => !n.startsWith("app.db"))).toEqual(["uploads"]);
    await ask("preview", "/api/add");
    expect(await notes("live")).toEqual(["added"]);
  });

  it("refuses to start after an applied migration changed", async () => {
    const file = join(env.config.srcDir, "migrations", "0001_init.sql");
    writeFileSync(file, `${INIT} -- edited`);
    const job = await wait(agent.enqueueSync(SHA_A));
    expect(job.logTail.join("\n")).toContain("was changed after it was applied");
    // Older code without a file that was applied is a rollback, and works.
    writeFileSync(file, INIT);
    write(env.config.srcDir, { "migrations/0002_x.sql": "SELECT 1;" });
    expect((await wait(agent.enqueueSync(SHA_A))).status).toBe("succeeded");
    renameSync(join(env.config.srcDir, "migrations", "0002_x.sql"), join(env.root, "0002_x.sql"));
    expect((await wait(agent.enqueueSync(SHA_A))).status).toBe("succeeded");
  });

  it("rebuilding a table in a migration keeps the rows that refer to it, and a dangling row is refused", async () => {
    write(env.config.srcDir, {
      "migrations/0002_tags.sql": `INSERT INTO notes VALUES (1, 'kept');
        CREATE TABLE tags (note INTEGER REFERENCES notes ON DELETE CASCADE); INSERT INTO tags VALUES (1);`,
      "migrations/0003_rebuild.sql": `CREATE TABLE n2 (id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO n2 SELECT * FROM notes;
        DROP TABLE notes; ALTER TABLE n2 RENAME TO notes;`,
    });
    expect(await wait(agent.enqueueSync(SHA_A))).toMatchObject({ status: "succeeded" });
    expect(await agent.backend.query!({ target: "preview", sql: "select count(*) as n from tags" })).toMatchObject({ rows: [{ n: 1 }] });
    write(env.config.srcDir, { "migrations/0004_dangling.sql": "DELETE FROM notes;" });
    expect((await wait(agent.enqueueSync(SHA_A))).logTail.join("\n")).toContain("1 row(s) of tags referring to nothing");
  });
});

describe("db_query", { timeout: 30_000 }, () => {
  let env: TestEnv;
  let file: string;

  beforeEach(async () => {
    env = await makeEnv();
    file = join(env.root, "q.db");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v)");
    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 150; i++) insert.run(i);
    db.prepare("INSERT INTO t VALUES (1000, ?), (1001, ?), (1002, ?)").run(9007199254740993n, new Uint8Array(5), "x".repeat(3000));
    db.close();
  });
  afterEach(() => env.cleanup());

  it("returns at most 100 rows, and values JSON can hold", async () => {
    const all = await queryDatabase(file, "SELECT * FROM t; -- done");
    expect(all).toMatchObject({ columns: ["id", "v"], truncated: true });
    expect(all.rows).toHaveLength(100);
    const odd = await queryDatabase(file, "SELECT v FROM t WHERE id >= 1000 ORDER BY id");
    expect(odd).toMatchObject({ truncated: false, rows: [{ v: "9007199254740993" }, { v: "<blob, 5 bytes>" }, { v: expect.stringMatching(/^x{2000}… \(3000 characters\)$/) as string }] });
    expect((await queryDatabase(file, "PRAGMA table_info(t)")).rows).toHaveLength(2);
    expect((await queryDatabase(file, "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3) SELECT n FROM c")).rows).toHaveLength(3);
  });

  it.each([
    ["a write", "DELETE FROM t"],
    ["a write in a CTE", "WITH x AS (SELECT 1) INSERT INTO t (v) SELECT * FROM x"],
    ["a table", "CREATE TABLE u (x)"],
    ["a temporary table", "CREATE TEMP TABLE u (x)"],
    ["ATTACH", "ATTACH 'other.db' AS other"],
    ["VACUUM INTO", "VACUUM INTO 'copy.db'"],
    ["a pragma that changes something", "PRAGMA journal_mode = DELETE"],
    ["a second statement", "SELECT 1; SELECT 2"],
    ["a second statement behind a comment", "SELECT 1; /* ; */ DELETE FROM t"],
    ["nothing", "-- just a comment"],
    ["bad SQL", "SELEKT 1"],
  ])("refuses %s", async (_what, sql) => {
    await expect(queryDatabase(file, sql)).rejects.toMatchObject({ status: 400 });
    expect((await queryDatabase(file, "SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 153 }]);
  });

  it("stops a query that runs too long", async () => {
    await expect(queryDatabase(file, "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) FROM c")).rejects.toThrow(/longer than 5 seconds/);
  });
});

it("entryOutside finds names that leave the directory", () => {
  expect(entryOutside(["./", "./a..b", "./x/..y"])).toBeNull();
  for (const bad of ["/etc/passwd", "../x", "./a/../../x", ".."]) expect(entryOutside(["./ok", bad])).toBe(bad);
});
