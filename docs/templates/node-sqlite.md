# The node-sqlite template

`node-sqlite` 1.1.1 is for apps that need server code of their own: a custom API, calculations that belong on the server, calls to other services, or plain SQL. The frontend is the same Vite + TypeScript as in the other templates. Behind it runs a small [Hono](https://hono.dev) server on Node.js, with a SQLite database through Node's built-in `node:sqlite`.

There are no built-in accounts, no file API and no realtime. If your app is mostly users and their records, [`web-pocketbase`](./web-pocketbase) gives you all of that without writing it. If it stores nothing on the server, use [`static`](./static).

## The stack

| Part | What | Version |
| --- | --- | --- |
| Frontend | Vite + TypeScript, no framework | Vite 8, TypeScript 7 |
| Server | Hono on Node.js, run directly from TypeScript | Node 26 |
| Database | SQLite through `node:sqlite` | the one in Node 26 |
| Live server | Caddy, serving the promoted build and proxying `/api` to the Node server | 2.11.9 |

## The starter repository

```text
AGENTS.md          how to work on this app, for coding agents
index.html         the page
src/main.ts        the frontend's entry point
server/index.ts    the server: every route under /api
server/db.ts       opens the database and applies migrations
migrations/        numbered .sql files, one per schema change
public/            static files copied as-is
vite.config.ts     keep its server block: the preview depends on it
```

[`AGENTS.md`](https://github.com/tmac1973/app-toolchest/blob/main/templates/node-sqlite/starter/AGENTS.md) is the agent's manual. MCP clients can also read it as the resource `toolchest://templates/node-sqlite/AGENTS.md`.

## The server

You can replace everything in `server/`, as long as it keeps to this contract:

- `node server/index.ts` starts it, without a build step. Node strips the types, so enums, namespaces and parameter properties don't work; `npm run build` rejects them.
- It listens on the port in `PORT`, on `127.0.0.1` unless `HOST` is set.
- When `PUBLIC_DIR` is set, it also serves the built site from that directory, with `index.html` for unknown paths. App Toolchest never sets it, but an [exported app](../export) has no Caddy and relies on it.
- It answers `GET /api/health` with status 200, but only once migrations have run.
- It keeps everything it stores in the directory `DATA_DIR`, and the database in `DATA_DIR/app.db`.
- It exits on SIGTERM.
- It imports only from `server/` and from npm packages. Live gets `server/`, `migrations/`, `package.json` and the lockfile, and nothing else.

Packages that have to be compiled don't work, because the image has no compiler.

Anyone who can open the app can call its API. If it needs a login, that is code you or your agent have to write.

## Preview and live

| | Preview | Live |
| --- | --- | --- |
| URL | `http://<app>-preview.localhost:8080` | `http://<app>.localhost:8080` |
| Frontend | the Vite dev server | the built `dist/`, served by Caddy |
| Server and migrations | those last pushed | those of the promoted commit |
| Data | its own directory | its own directory |

The live server doesn't run before the first promote. Until then the live URL answers `503 Not promoted yet`.

**A push** installs packages if the lockfile or the packages in `package.json` changed, and fails when the two don't match. If `server/`, `migrations/` or the packages changed, the preview's server restarts. When it doesn't start, the sync fails and `app_sync_status` shows the server's own error.

**A promote** works as it does [with PocketBase](./web-pocketbase#what-happens-on-a-promote): the live data is backed up, the commit is built, and the live server starts on the new code and applies its migrations. If that fails, live goes back to the old site, server and data. The build also installs the server's packages without development dependencies.

**A rollback** switches the site and the server back. It doesn't restore data or undo migrations.

**Copy live data to preview** on the app's page replaces the preview's data directory with the current live one.

## Migrations

Files in `migrations/` are plain SQL, named `0001_init.sql`, `0002_add_notes.sql` and so on. The server applies new ones in order when it starts, each in its own transaction, and records them in the table `_migrations`.

An applied file must not change. The server compares a stored hash and refuses to start if one did, because a database that already has the old version would never get the change. Add a new file instead.

Foreign keys are enforced while the app runs. During migrations they are off, so that rebuilding a table doesn't delete the rows that refer to it. Each migration is checked before it commits, and fails if it leaves a reference to a row that doesn't exist.

## Looking at the data

Agents have the read-only tool [`db_query`](../reference/mcp-tools#db-query). It runs one SQL statement on the preview database, or on live. It refuses writes, returns at most 100 rows and stops after five seconds.

## Backups

A backup is a `.tar.gz` with a consistent copy of the database and everything else in the live data directory. One is taken before every promote, and you can take one at any time. You find them on the app's page, and as files in `apps/<app>/data/backups` in the data directory. The name `backups` in `DATA_DIR` is therefore reserved.

To restore, choose a backup on the app's page. If the server doesn't start on the restored data, the data from before comes back.

## Upgrades

New versions of the template reach existing apps only when you [upgrade them](./web-pocketbase#upgrading-an-app).

| Version | Changes |
| --- | --- |
| 1.1.1 | A push that changes the packages in `package.json` but not `package-lock.json` now fails with npm's error. Before, the preview took it and the promote failed. |
| 1.1.0 | Pushes are checked first: one that lacks a required file or script fails with a list of what is missing, and so does one whose preview can't be reached. `package-lock.json` is now required on preview too, as it always was for a promote. New apps can start [empty](../import-a-project). |
| 1.0.0 | First release. |

## Resources

Each container gets 1 GB of memory and one CPU. Preview and live share them.
