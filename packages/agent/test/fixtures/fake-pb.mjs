#!/usr/bin/env node
// Fake `pocketbase` for agent tests. Supports `superuser upsert` and `serve`.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const dir = opt("--dir");

if (args[0] === "superuser" && args[1] === "upsert") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".fake-superuser"), `${args[2]}\n`);
  process.exit(0);
}

if (args[0] !== "serve") {
  console.error(`fake-pb: unsupported args ${args.join(" ")}`);
  process.exit(2);
}

const migrationsDir = opt("--migrationsDir");
const [host, port] = opt("--http").split(":");
const backupsDir = join(dir, "backups");
mkdirSync(backupsDir, { recursive: true });
appendFileSync(join(dir, ".fake-pb-starts"), "start\n");

const migrations = existsSync(migrationsDir) ? readdirSync(migrationsDir).filter((f) => f.endsWith(".js")).sort() : [];
for (const m of migrations) {
  if (readFileSync(join(migrationsDir, m), "utf8").includes("BROKEN")) {
    console.error(`fake-pb: migration ${m} failed`);
    process.exit(1);
  }
}
// Like a real migration, these change data before the server is up. SLOW ones take a minute.
const code = migrations.map((m) => readFileSync(join(migrationsDir, m), "utf8")).join("\n");
if (code.includes("CHANGE")) writeFileSync(join(dir, "records"), "changed");
if (code.includes("DAMAGE")) {
  writeFileSync(join(dir, "records"), "damaged");
  console.error("fake-pb: boom");
  process.exit(1);
}
if (code.includes("SLOW")) await new Promise((r) => setTimeout(r, 60_000));
console.log(`fake-pb: applied ${migrations.length} migration(s)`);

const TOKEN = "fake-token";
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s ? JSON.parse(s) : {}));
  });

let server;
const started = () => console.log(`2026/01/01 00:00:00 Server started at http://${host}:${port}`);
const handler = async (req, res) => {
  const url = new URL(req.url, "http://pb");
  if (url.pathname === "/api/health") return json(res, 200, { code: 200, message: "API is healthy." });
  if (url.pathname === "/api/collections/_superusers/auth-with-password" && req.method === "POST") {
    const body = await readBody(req);
    const expected = existsSync(join(dir, ".fake-superuser")) && readFileSync(join(dir, ".fake-superuser"), "utf8").trim();
    if (body.identity !== expected) return json(res, 400, { message: "Failed to authenticate." });
    return json(res, 200, { token: TOKEN });
  }
  if (req.headers.authorization !== TOKEN) return json(res, 401, { message: "unauthorized" });

  if (url.pathname === "/api/collections") {
    return json(res, 200, { items: migrations.map((m) => ({ name: m.replace(/^\d+_|\.js$/g, "") })) });
  }
  const rec = /^\/api\/collections\/([^/]+)\/records$/.exec(url.pathname);
  if (rec) {
    return json(res, 200, { page: Number(url.searchParams.get("page")), filter: url.searchParams.get("filter"), sort: url.searchParams.get("sort"), items: [{ collection: rec[1] }] });
  }
  if (url.pathname === "/api/backups" && req.method === "GET") {
    return json(res, 200, readdirSync(backupsDir).map((key) => ({ key, size: 1, modified: "2026-01-01 00:00:00.000Z" })));
  }
  if (url.pathname === "/api/backups" && req.method === "POST") {
    const { name } = await readBody(req);
    writeFileSync(join(backupsDir, name), "zip");
    return json(res, 204);
  }
  const restore = /^\/api\/backups\/([^/]+)\/restore$/.exec(url.pathname);
  if (restore && req.method === "POST") {
    if (!existsSync(join(backupsDir, restore[1]))) return json(res, 400, { message: "missing backup" });
    appendFileSync(join(dir, ".fake-pb-restores"), `${restore[1]}\n`);
    json(res, 204);
    // Like the real one: a damaged backup is accepted, but nothing is restored.
    if (readFileSync(join(backupsDir, restore[1]), "utf8") !== "zip") return;
    // Simulate PocketBase restarting itself: go away briefly, then come back.
    setTimeout(() => {
      server.close();
      server.closeAllConnections();
      setTimeout(() => (server = createServer(handler).listen(Number(port), host, started)), 300);
    }, 50);
    return;
  }
  json(res, 404, { message: "not found" });
};

server = createServer(handler).listen(Number(port), host, started);
process.on("SIGTERM", () => process.exit(0));
