# Phase 08 — Node + SQLite Template

**Depends on:** 05, 06 · **Enables:** apps with custom server code; full template choice for empty apps and export

## Goal
`node-sqlite` hosts a Vite frontend with a Hono server on Node 26 and a SQLite database through `node:sqlite`. Preview and live have separate servers and databases.

## Files touched
- `templates/node-sqlite/template.json`, `image/*`, `starter/*` (new).
- `packages/agent/src/backends/sqlite.ts`, `backends/live-swap.ts` (new) — the driver, and the stop/copy/start/restore sequence taken out of the PocketBase driver so both use it.
- `packages/shared/src/agent-api.ts`, `packages/shared/src/template.ts` — `.tar.gz` backup names, `data` and `data_preview` mounts, database query schema.
- `packages/manager/src/mcp/tools/sqlite.ts` (new), `apps/paths.ts`, `ui/pages/app-detail.tsx`.
- `packages/manager/src/templates/node-sqlite.podman.test.ts` (new).
- `templates/web-pocketbase/{template.json,image/Containerfile}` — version 2.1.0, because its agent changes.
- `docs/templates/node-sqlite.md` (new), `docs/.vitepress/config.mts`.

## Steps
1. App contract: `server/index.ts` is run directly by Node. It reads `PORT`, `DATA_DIR` and optional `PUBLIC_DIR`; listens on `127.0.0.1` unless `HOST` is set; answers `GET /api/health` with 200 after migrations have run; and exits on SIGTERM.
2. Starter: `server/index.ts` (Hono with `@hono/node-server`), `server/db.ts`, `migrations/0001_init.sql`, a Vite frontend that calls one example endpoint, and `AGENTS.md`. When `PUBLIC_DIR` is set, the server also serves those files with a fallback to `index.html`; the export in phase 10 uses this.
3. `server/db.ts` opens `DATA_DIR/app.db` in WAL mode with foreign keys on. It applies numbered `.sql` files in order, each in a transaction, and records them in `_migrations`. Changing an applied file is an error found by its stored hash.
4. The code must run without a build, so `tsconfig.json` sets `erasableSyntaxOnly`. `npm run build` type-checks both the frontend and the server, then builds `dist/`.
5. Processes: `server-preview` on 8090 runs `node --watch server/index.ts` in `src/`. `server-live` on 8091 runs `node server/index.ts` in `live/backend/<sha>`; it is not wanted until the first promote. Vite and Caddy proxy `/api` to them.
6. A build puts `server/`, `migrations/`, `package.json` and the lockfile in `live/backend/<sha>` and runs `npm ci --omit=dev` there. After a sync that changes `migrations/` or the lockfile, restart `server-preview`.
7. Promote, rollback, failure restore, crash recovery and copying live data to preview follow phase 06 through `live-swap.ts`. The driver reports the `split-data` feature.
8. Backup: copy the database with the online `backup()` function of `node:sqlite`, add other files from the data directory except `backups/`, `app.db`, `app.db-wal` and `app.db-shm`, and store a `.tar.gz` under `backups/`. Restore stops the live server, replaces the data and starts it again. Extraction rejects entries that would land outside the data directory.
9. Add the read-only tool `db_query {app, target, sql}`, default target `preview`. It opens the database read-only in a child process, accepts one statement, returns at most 100 rows, and is killed after 5 seconds.
10. `AGENTS.md` states that there is no login system, that all data belongs in `DATA_DIR`, and that applied migrations must not be edited.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- Podman: create, push a migration, write through preview, promote, write through live, restart the container and read both databases. `app_status` has `split_data: true`.
- Podman: a failing migration on promote restores live. A restored backup returns deleted rows.
- Unit: the `.tar.gz` path check; `db_query` refuses writes, a second statement and `ATTACH`.
- The starter passes `npm run build`.
- All split-data tests of phase 06 pass on `web-pocketbase` 2.1.0.

## Commit
`feat(templates): add a Node and SQLite template`

## Rollback
Delete `node-sqlite` apps after backing them up, then revert. PocketBase apps keep the shared `live-swap.ts` behaviour that phase 06 already tested.
