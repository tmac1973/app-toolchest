# Phase 06 — App lifecycle, host routing and apps UI

**Depends on:** 02, 03, 04, 05 · **Enables:** 07 (git push targets a running app), 08, 09, 10, 11, 12

## Goal
The manager can create, start, stop, restart and delete apps from the template, allocate ports, create per-app host directories, register routes in the host Caddy, and talk to each app's agent. The owner can do all of this from the UI. Preview is reachable at `http://<app>-preview.localhost:8080` and live at `http://<app>.localhost:8080`. The manager itself is reachable at `http://localhost:8080`.

## Files touched
- `deploy/Caddyfile.host` — bootstrap host Caddy config: `admin 127.0.0.1:2019`, `http_port 8080`, `auto_https off`, `servers :8080 { name main }` (so the admin API path is `/config/apps/http/servers/main/routes`), and one site block with address `http://localhost:8080` (host-matched, so it does not catch app hosts) → `reverse_proxy 127.0.0.1:7700`. App routes are added at runtime through the admin API.
- `packages/manager/src/routing/caddy.ts` — admin API client: `upsertAppRoutes(app)` puts two routes with ids `tc-<app>-live` and `tc-<app>-preview` (`host` matchers `<app>.localhost` / `<app>-preview.localhost`, plus `<app>.<lanHost>` variants when `config.lanHost` is set) into the `main` server: each route carries an `@id`; upsert = `DELETE /id/<id>` (404 ignored) then `POST /config/apps/http/servers/main/routes` (append); `removeAppRoutes(app)`; `syncAll(apps)` on manager start (idempotent); when `lanHost` is set, `syncAll` also upserts a route `tc-manager-lan` for host `<lanHost>` → `127.0.0.1:7700` so the manager UI works on the LAN.
- `packages/manager/src/apps/ports.ts` — allocates three free ports (preview, live, agent) from `portRange`, checks DB and a test bind on 127.0.0.1.
- `packages/manager/src/apps/paths.ts` — `<dataDir>/apps/<app>/{src,pb_data,live,build}`.
- `packages/manager/src/apps/agent-client.ts` — typed client for the agent API (schemas from `@toolchest/shared`), over HTTP to the agent's published loopback port with the app's bearer token. Each app gets a third loopback port for the agent; the port is stored in `apps.agent_port` (column created in phase 02).
- `packages/manager/src/apps/service.ts` — `createApp(name, templateId)`, `startApp`, `stopApp`, `restartApp`, `deleteApp`, `getApp`, `listApps`, `waitHealthy(name, timeoutMs)`. Create flow: validate name → reserve ports → make dirs → copy starter into `src` (phase 07 replaces this with a git checkout) → generate agent token and PocketBase superuser creds (`admin@<app>.toolchest.local`, random 24-char password), store sealed → `ensureImage` → `createContainer` with env (`TC_AGENT_TOKEN`, `TC_PB_SUPERUSER_*`, `TC_PUBLIC_PORT=<config.caddyPort>`), binds, ports, limits from `template.json` → start (the agent runs its boot `sync`, which installs dependencies and starts Vite) → `waitHealthy` (agent `/status` all running) → `upsertAppRoutes` → status `running`. Any failure sets status `error` with the message and keeps the dirs for debugging.
- `packages/manager/src/apps/reconcile.ts` — on manager start: for each app, `inspect` container; start it if DB says `running` and it is stopped; resync Caddy routes.
- `packages/manager/src/ui/pages/apps.tsx` — list with status badges, preview/live links; "New app" form (name).
- `packages/manager/src/ui/pages/app-detail.tsx` — status, URLs, start/stop/restart/delete buttons (htmx POSTs), delete requires typing the app name.
- `packages/manager/src/http/routes/apps.ts` — UI form handlers.
- Tests: `ports.test.ts`, `caddy.test.ts` (against a fake admin API server), `service.podman.test.ts`.

## Steps
1. Implement Caddy client and bootstrap file; document starting host Caddy with `caddy run --config deploy/Caddyfile.host --adapter caddyfile` (systemd unit comes in phase 13).
2. Implement ports, paths, agent client.
3. Implement the service with the create flow above, and `deleteApp` = stop → remove container → remove routes → delete `<dataDir>/apps/<app>` → delete DB rows (grants, git tokens, promotions, backups) in one transaction → audit.
4. Implement reconcile and call it from `main()`.
5. Build the UI pages.

## Build gate
- `pnpm gate`

## Test plan
- Unit: port allocator never returns a port in use or already assigned; Caddy client sends the expected JSON and is idempotent.
- Podman integration (the test starts its own Caddy on ports 18080/12019 with a temp config and sets `caddyPort=18080`, `caddyAdmin=http://127.0.0.1:12019`): create app `t1`; `GET http://t1-preview.localhost:18080/` returns starter HTML; `GET http://t1.localhost:18080/api/health` returns 200; stop → preview fails; start → works again; delete → container, dir and routes gone.
- Reconcile: kill the container with `podman stop`, restart the manager, container is running again.
- Manual: create, open, stop and delete an app from the UI.

## Commit
`feat(manager): app lifecycle, host caddy routing and apps UI`

## Rollback
Revert the commit, delete remaining apps' containers (`podman rm -f` by label), their `<dataDir>/apps/*` dirs, and remove `tc-*` routes by restarting host Caddy from the bootstrap file.
