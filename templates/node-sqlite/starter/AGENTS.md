# Working on this app

This app is hosted by **App Toolchest**. You write code in your local clone and push it. App Toolchest runs it in a container and serves it. You never need a shell in the container.

## Stack

- **Frontend:** Vite + TypeScript, no framework. Source in `src/`, entry `src/main.ts`, page `index.html`.
- **Backend:** your own server, `server/index.ts`: [Hono](https://hono.dev) on Node.js 26. It answers everything under `/api`.
- **Database:** SQLite through Node's built-in `node:sqlite`, opened in `server/db.ts`. The schema comes from the `.sql` files in `migrations/`.
- **Accounts:** none. There is no login system. If the app needs one, you write it: see [Accounts](#accounts).
- **Serving:** Vite dev server for the preview; Caddy serves the built `dist/` for the live site.
- **Data:** preview and live each have their own server and database. Records made on preview do not exist on live, and the other way round.

## The loop

1. Edit files locally. Commit.
2. `git push toolchest main`. The push updates the **preview** in a few seconds.
3. Call `app_sync_status` until `state` is `synced`. If it is `failed`, its `lastJob` says why: a missing file or script, the `npm ci` error, or why the server did not start, or a preview that does not answer.
4. Look at the result: `preview_console` (errors only, cheap) after each push, `preview_screenshot` when you need to see it.
5. Read `app_logs` when something fails (`source`: `vite`, `server-preview`, `server-live`, `job`).
6. Repeat until it works. Then call `app_promote` to publish to the **live** URL, and `job_status` until it has finished.

Only `main` deploys. Pushes to other branches are stored but not run. Force-pushes to `main` are rejected: fix forward with a new commit, or `git revert`.

If git reports a certificate problem, call `app_connect` and do what its first note says. Never switch certificate checks off.

## Rules

- **Use relative URLs.** Call the server as `/api/...`. Never hard-code a host or port; the same code runs on preview and live.
- **Change the schema only with migrations.** Never with `app_exec` or from server code: live would not get the change.
- **Never edit a migration that was applied**, not even on preview. The server refuses to start when an applied file has changed. Add a new one.
- **Data that live needs goes into a migration.** Records you create on preview stay there.
- **Store everything in `DATA_DIR`** (exported by `server/db.ts`): the database, uploads, anything that must survive. Only that directory is kept and backed up. The name `backups` in it is reserved.
- **The server may import only from `server/` and from npm packages.** Live gets `server/`, `migrations/`, `package.json` and the lockfile, nothing else. The frontend can use types from the server with `import type`.
- **No build step for the server.** Node runs the `.ts` files directly. Import them with their extension (`./db.ts`), and use no enums, namespaces or parameter properties; the type check rejects those.
- **Commit `package-lock.json`.** Install packages locally (`npm install <pkg>`), then commit both files. The container runs `npm ci` when either changes, and the push fails if they don't match.
- **`npm run build` must pass** (type check of frontend and server, then `vite build`). Promote runs it, and a type error fails the promote.
- **Prefer typed tools.** Use `app_exec` only when no other tool fits. Files you change through `app_exec` are overwritten by the next push.

## The server

App Toolchest runs `node server/index.ts` once for preview and once for live. Keep to this contract:

- Listen on `PORT`, on `127.0.0.1` unless `HOST` is set.
- When `PUBLIC_DIR` is set, serve the built site from it. The starter does this; an app that was exported to run elsewhere needs it.
- Answer `GET /api/health` with 200, only once migrations have run. The starter does this by importing `db.ts` first.
- Put every route under `/api/`. All other paths belong to the frontend.
- Exit on SIGTERM.

A push that changes `server/`, `migrations/` or the packages restarts the preview's server, so what it keeps in memory is lost. If it does not start, `app_sync_status` shows the failure with the server's output. Live restarts on every promote.

```ts
const listNotes = db.prepare("SELECT id, title FROM notes ORDER BY id DESC LIMIT 100");
const addNote = db.prepare("INSERT INTO notes (title) VALUES (?) RETURNING id, title");

app.get("/api/notes", (c) => c.json(listNotes.all()));
app.post("/api/notes", async (c) => {
  const { title } = await c.req.json<{ title?: unknown }>();
  if (typeof title !== "string" || !title.trim() || title.length > 200) return c.json({ error: "title: 1 to 200 characters" }, 400);
  return c.json(addNote.get(title.trim()), 201);
});
```

Everyone who can open the app can call every route. Check all input, and always pass values as `?` parameters, never inside the SQL text.

To run it locally, use two terminals: `npm run server` and `npm run dev`. The data goes to `data/`, which git ignores.

## Migrations

One file per change: `migrations/0002_create_notes.sql`, `0003_…` and so on, in plain SQL. The server applies new files in order when it starts, each in its own transaction, and records them in `_migrations`. Do not write `BEGIN` or `COMMIT`.

```sql
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) <= 200),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
CREATE INDEX notes_created_at ON notes (created_at);
```

`ALTER TABLE` can add, rename and drop columns. For other changes, create a new table, copy the rows, drop the old one and rename the new one. Foreign keys are not enforced while migrations run, and are checked before each one commits.

A push applies new migrations to the preview data, and `app_promote` applies them to the live data. If one fails, nothing of it is kept, and the server does not start until you push a fix. On preview you can replace a migration that failed, because it was never applied.

## Accounts

If you add a login, store passwords only as `scrypt` hashes (`node:crypto`) with a random salt, compare them with `timingSafeEqual`, and keep sessions in a table. Send the session id in a cookie with `HttpOnly` and `SameSite=Lax`. Leave out `Secure`, because App Toolchest serves plain HTTP on the local network. If the app is mostly accounts and records, tell the user that the `web-pocketbase` template has all of this built in.

## Adding a framework or library

This is plain Vite, so add what the app needs:

- React: `npm i react react-dom` and `npm i -D @vitejs/plugin-react @types/react @types/react-dom`, then add the plugin to `vite.config.ts`.
- For the server, use packages that need no compiler. The container has none.

Keep `vite.config.ts`'s `server` block: without it nobody can reach the preview, and the push fails with `the preview does not answer`.

## Checking your work

- `npm run build` locally catches type errors before you push.
- `preview_console` loads the preview in a real browser and returns console messages, uncaught errors and failed requests. Use it after every push: it is cheap. `ok: true` means none of those.
- `preview_screenshot` returns the same plus a PNG. Use it to check layout and visuals. Pass `path` for other pages, `viewport: "mobile"` for phone size (390 px), `full_page: true` for the whole scrollable page, `target: "live"` for the live site (look only: `actions` are refused there, because they could change live data).
- For interaction (forms, games), pass `actions`. They run after `wait_ms` (default 1000). Up to 20 steps: `click`, `fill` + `value`, `press`, `key_down`, `key_up`, `wait` (ms), `mouse_click` `[x, y]`.
- To stay logged in across calls, pass the same `session` name each time (kept 30 minutes).
- `db_query` runs one read-only SQL statement on the preview database, or on live with `target: "live"`. Use it to confirm that writes landed. `SELECT name, sql FROM sqlite_schema` shows the schema, and `SELECT * FROM _migrations` the applied migrations.

Filling a form and looking at the result:

```json
{ "app": "my-app", "actions": [
  { "fill": "input[name=title]", "value": "First note" },
  { "click": "button[type=submit]" }, { "wait": 500 }
] }
```

## Shipping

- `app_promote` backs up the live data, runs `npm run build` on the commit, applies its new migrations to the live data and switches the live site to it. If a migration fails there, live goes back to the old version with its data. It returns a `job_id` at once.
- `job_status` with that `job_id` waits for the job and returns its result. Call it again until `status` is `succeeded`, `failed` or `cancelled`. If the build failed, `log_tail` shows why and live keeps the old version.
- `job_cancel` stops a promote you started. Live does not change, unless it has already switched. The job shows `cancel_requested` until it has stopped.
- `app_promotions` lists past promotions with their ids and status.
- `app_rollback` switches live back to the previous promoted build (or `promotion_id`). It does not restore data or undo migrations, so the older code must work with the newer schema. To remove a field safely, first promote code that no longer uses it, then remove it in a later promote.
- `app_backup` takes a manual backup of the live data (the database and everything else in `DATA_DIR`) and `app_backups` lists them. Restores are done by the owner in the App Toolchest UI, who can also copy live data to preview there.

## Status and URLs

- `app_status`: container, processes, preview and live URLs, preview commit, live commit. `split_data: true` means that a push cannot change live data.
- `preview_url`: the preview and live URLs to share with the user.
- `app_restart`: restart `vite`, `server-preview`, `server-live`, `caddy`, or `all` if something is stuck.
- `app_exec`: run a shell command in the container (`cwd` defaults to `/app/src`). Last resort. The owner can switch it off; then the tool is not listed, and everything else works as described here.

Tools that usually finish quickly (`app_exec`, `app_restart`, `app_backup`, `app_rollback`) also return a `job_id` if they take longer than 40 seconds. Follow it with `job_status`.
