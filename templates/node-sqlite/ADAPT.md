# Bringing an existing project to the node-sqlite template

Use this checklist when you push a project that already exists to an app created with `empty: true`. Work through it in the project's own repository and commit the changes there. Then call `app_connect`, follow its notes to add the remote, and push.

## Does it fit?

The project should be a web frontend, with a Node.js server if it needs one, that stores its data in SQLite and files. PostgreSQL, Redis and other separate servers do not run here. Neither do npm packages that must be compiled, because the container has no compiler: `better-sqlite3` becomes the built-in `node:sqlite`.

`templates_list` shows all templates. An app cannot change its template later, so tell the user before you start if another one fits better.

## Before the push

- [ ] **No secrets in the history.** The push sends every commit of the branch, not just the current files. Look for `.env` files, keys and passwords that were ever committed (`git log --all --stat -- '*.env*'`). If you find any, stop and ask the user: they should be replaced, and the history cleaned or left behind.
- [ ] **`.gitignore`** covers `node_modules`, `dist` and `.env*`, and none of them is tracked.
- [ ] **The whole project is in the repository.** Submodules and Git LFS files do not arrive. A shallow clone cannot be pushed: run `git fetch --unshallow` first.
- [ ] **The app is at the root of the repository.** `package.json` in a subdirectory is not found. Move the app up, or split it out of a monorepo.

## Required files

A push fails with a list of what is missing unless the repository has:

- `package.json` with the scripts `dev` and `build`.
- `package-lock.json`. With pnpm, Yarn or Bun, delete the other lockfile and run `npm install`. The container runs `npm ci`.
- `server/index.ts`, which starts the server.

## Vite

- [ ] `npm run dev` starts Vite with this `server` block in `vite.config.ts`. Without it nobody can reach the preview, and the push fails after 30 seconds. Projects on Create React App or webpack have to move to Vite. Frameworks built on Vite work if their build is a static site.

```ts
export default defineConfig({
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: true,
    hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) },
    proxy: { "/api": { target: "http://127.0.0.1:8090", ws: true } },
  },
});
```

- [ ] `npm run build` writes the site to `dist/`, with `index.html` at the top. Server-side rendering does not work: the live site is static files, and unknown paths get `index.html`.
- [ ] Vite's `base` is `/`, the default. The app has its own host name, so remove a base path such as `/my-repo/` from GitHub Pages.
- [ ] URLs are relative to the host: `/api/items`, not `http://localhost:3000/api/items`. The same code runs on preview and live.
- [ ] There are no environment variables to set. Put public settings into the code. `VITE_` variables end up in the page anyway.

## The server

- [ ] Start it from `server/index.ts`. Node runs the file directly, so there is no build step for server code: write import paths with `.ts`, and replace enums, namespaces and parameter properties.
- [ ] Listen on `process.env.PORT`, on `process.env.HOST ?? "127.0.0.1"`.
- [ ] Answer `GET /api/health` with status 200, once migrations have run.
- [ ] Put every route under `/api/`. The frontend gets all other paths. Express, Fastify and others work as well as Hono.
- [ ] When `process.env.PUBLIC_DIR` is set, serve the files in that directory on every path outside `/api/`, with `index.html` for unknown paths. App Toolchest does not set it, but an exported app does, and the owner cannot export the app without it.
- [ ] Exit on SIGTERM.
- [ ] Import only from `server/` and from npm packages. Packages the server needs go into `dependencies`: live is installed without `devDependencies`.

## Data

- [ ] Store everything in the directory `process.env.DATA_DIR`, and the database in `app.db` inside it. Only that directory is kept and backed up.
- [ ] Put the schema into numbered files in `migrations/`, and take over `migrate()` from the starter's `server/db.ts`, shown below. Another migration tool also works if the server runs it at every start, before it listens.
- [ ] Do not commit a database file. Existing records are not imported by the push. Put data that live must start with into a migration. For more, ask the user how they want to move it.

## Afterwards

- [ ] Add an `AGENTS.md` with the part below this checklist, merged with what the project already has. The next agent works from it.
- [ ] Run `npm ci` and `npm run build` in a fresh clone.
- [ ] Commit, then `git push toolchest HEAD:main`. The first push may have any history. After that, force pushes are refused.
- [ ] Call `app_sync_status` until `state` is `synced`. If it is `failed`, fix what `lastJob` says and push another commit.
- [ ] Look at the result with `preview_console` and `preview_screenshot`, then publish it with `app_promote`.

## The starter's server/db.ts

```ts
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
```
