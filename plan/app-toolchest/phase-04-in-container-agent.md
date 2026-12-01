# Phase 04 — In-container agent (process supervisor and control API)

**Depends on:** 01 · **Enables:** 05 (template image runs it), 06–10 (manager drives apps through it)

## Goal
`@toolchest/agent`, a small Node process that runs as the main process in every app container (under `tini`). It supervises PocketBase, the Vite dev server (preview) and the in-container Caddy (live), runs install/build/migrate jobs, keeps log ring buffers, and exposes a token-protected HTTP control API for the manager. This phase is tested with fake child processes, so it does not need the template image.

## Files touched
- `packages/shared/src/agent-api.ts` — zod schemas + TS types for every control API request/response (shared with the manager client in phase 06).
- `packages/agent/src/config.ts` — reads env: `TC_AGENT_TOKEN`, `TC_AGENT_PORT` (default 7070), `TC_SRC_DIR=/app/src`, `TC_LIVE_DIR=/app/live`, `TC_PB_DATA=/app/pb_data`, `TC_PB_SUPERUSER_EMAIL`, `TC_PB_SUPERUSER_PASSWORD`, and command overrides (used only by tests) `TC_CMD_PB`, `TC_CMD_VITE`, `TC_CMD_CADDY`. Default commands: PocketBase `pocketbase serve --dir /app/pb_data --migrationsDir /app/src/pb_migrations --hooksDir /app/src/pb_hooks --http 127.0.0.1:8090`; Vite `npm run dev` in `/app/src`; Caddy `caddy run --config /etc/caddy/Caddyfile --adapter caddyfile`.
- `packages/agent/src/supervisor.ts` — `ManagedProcess` (spawn, restart with backoff 1s→30s, stop with SIGTERM then SIGKILL after 10s, status `starting|running|crashed|stopped`, restart count).
- `packages/agent/src/logs.ts` — per-source ring buffer (5,000 lines each) for sources `pocketbase`, `vite`, `caddy`, `job`, `agent`; each line `{ ts, source, stream, text }`; supports `since` and `tail`.
- `packages/agent/src/jobs.ts` — serial job queue (one job at a time): `sync` (after checkout: run `npm ci` only if `package-lock.json` hash changed since last successful install; restart PocketBase if any file under `pb_migrations/` or `pb_hooks/` changed; Vite picks up source changes itself), `build` (for a commit already checked out to `/app/build/<sha>`: `npm ci` + `npm run build`, then atomically move `dist` to `/app/live/releases/<sha>` and swap `/app/live/current` symlink; with `keep` set (phase 08), it prunes older releases and the job result includes `pruned: string[]` of deleted commit shas), `activate` (swap `current` to an existing release), `backup` (call PocketBase `POST /api/backups` with name `<reason>-<timestamp>.zip`), `restore` (PocketBase `POST /api/backups/{name}/restore`), `migrate-status`.
- `packages/agent/src/pocketbase.ts` — PocketBase admin client: on first boot run `pocketbase superuser upsert $EMAIL $PASSWORD --dir /app/pb_data`; authenticate with `/api/collections/_superusers/auth-with-password`; helpers for collections list, records list, backups list/create/restore. PocketBase runs with the default command above, so it applies pending migrations on every start. After each successful start the agent writes the list of migration files present to `/app/pb_data/.tc-applied.json`; migration status compares that list with the files now in `pb_migrations/`.
- `packages/agent/src/server.ts` — `node:http` server on `0.0.0.0:$TC_AGENT_PORT` (published by the manager to a 127.0.0.1 loopback port only; never on a public interface). Bearer token check (constant-time). Routes:
  - `GET /status` → processes, current job, last finished job (`{ id, type, status, exitCode, logTail }`), last sync commit, live commit.
  - `POST /sync` `{ commit }`, `POST /build` `{ commit }`, `POST /activate` `{ commit }`, `POST /restart` `{ process: "pocketbase"|"vite"|"caddy"|"all" }`.
  - `GET /logs?source=&since=&tail=`.
  - `POST /backup` `{ reason }`, `GET /backups`, `POST /restore` `{ name }`.
  - `GET /pb/collections`, `GET /pb/records?collection=&filter=&sort=&page=&perPage=`, `GET /pb/migrations`.
  - Long jobs return `{ jobId }`; `GET /jobs/:id` returns `{ status, exitCode, logTail }`.
- `packages/agent/src/index.ts` — start supervisor (PocketBase on 127.0.0.1:8090, Vite on 0.0.0.0:5173, Caddy on 0.0.0.0:8080), then server; graceful shutdown on SIGTERM.
- `packages/agent/build.mjs` — esbuild bundle to a single `dist/agent.mjs` (no runtime deps in the image).
- Tests: `supervisor.test.ts`, `logs.test.ts`, `jobs.test.ts`, `server.test.ts` using fake commands (small Node scripts in `packages/agent/test/fixtures/`).

## Steps
1. Boot order: start PocketBase and Caddy; if `/app/src/package.json` exists, run an initial `sync` (runs `npm ci` when `node_modules` is missing or the lockfile hash changed), then start Vite. If `/app/src` is empty, Vite stays `stopped` until the first `sync`.
2. Define the shared API schemas first; the server validates every body with them.
3. Implement supervisor and logs; children run with `cwd` `/app/src`; stdout/stderr go to ring buffers and are also echoed to the agent's own stdout with a `[source]` prefix so `podman logs` shows everything.
4. Implement the job queue. `build` uses a separate directory (`/app/build/<sha>`) that the manager fills (phase 08), so a broken build never touches the running preview or live.
5. Implement the PocketBase helper. Superuser credentials come from env, set by the manager at container creation.
6. Implement migration status: list `pb_migrations/*.js`, compare against `.tc-applied.json`, return `{ applied: string[], pending: string[] }`.
7. Bundle with esbuild; add `pnpm --filter @toolchest/agent build` to the root `build`.

## Build gate
- `pnpm gate`

## Test plan
- Supervisor: a fixture that exits 1 is restarted with backoff; `stop` kills a fixture that ignores SIGTERM after the timeout.
- Logs: ring buffer drops oldest lines at capacity; `since` and `tail` filter correctly.
- Jobs: `sync` runs the install fixture only when the lockfile hash changes; `sync` restarts the PocketBase fixture when a migration file changes; jobs run one at a time; `build` failure leaves `current` symlink unchanged; `activate` swaps it atomically.
- Server: missing/wrong token → 401; invalid body → 400; `/status` shape matches the shared schema.

## Commit
`feat(agent): in-container supervisor, job queue and control API`

## Rollback
Revert the commit. Nothing consumes the agent until phase 05.
