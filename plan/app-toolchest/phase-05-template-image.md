# Phase 05 — `web-pocketbase` template image and starter repo

**Depends on:** 01, 02, 03, 04 · **Enables:** 06 (provision apps from it), 07 (seed repo), 09 (AGENTS.md as MCP resource)

## Goal
The single MVP template: a container image (Node 26, PocketBase, Caddy, git, tini, the bundled agent) plus a starter repo (Vite + TypeScript, PocketBase JS SDK, `pb_migrations/`, `AGENTS.md`). A `template.json` manifest tells the manager how to use it. After this phase, the image builds through the phase 03 runtime and a container from it serves the starter page on its preview port and its PocketBase health endpoint.

## Files touched
- `templates/web-pocketbase/template.json` — `{ "id": "web-pocketbase", "version": "1.0.0", "image": "localhost/toolchest/web-pocketbase:1.0.0", "ports": { "preview": 5173, "live": 8080, "agent": 7070 }, "mounts": { "src": "/app/src", "pb_data": "/app/pb_data", "live": "/app/live", "build": "/app/build" }, "resources": { "memoryMb": 1024, "cpus": 1 } }`.
- `templates/web-pocketbase/image/Containerfile` — `FROM docker.io/library/node:26-bookworm-slim`; install `git`, `tini`, `ca-certificates`, `unzip`; install `curl`; a `RUN` step downloads PocketBase `0.40.6` (`https://github.com/pocketbase/pocketbase/releases/download/v0.40.6/pocketbase_0.40.6_linux_${TARGETARCH}.zip`) and verifies it with `sha256sum -c` against a value chosen in a `case "$TARGETARCH"` block (amd64 `0e1f609158ed945f809f8a02ae012aa0427129c66ebb63c1aee76f2c0309373f`, arm64 `d22c66ceb67ca92b7d767f36d826e848a276bcfa3c197ead20bf87c42208984f`, anything else fails the build), then unzips to `/usr/local/bin`; copy the `caddy` binary from a `docker.io/library/caddy:2.11.9` stage; `COPY agent.mjs /opt/toolchest/agent.mjs`; `COPY Caddyfile /etc/caddy/Caddyfile`; `ENTRYPOINT ["tini","--","node","/opt/toolchest/agent.mjs"]`.
- `templates/web-pocketbase/image/Caddyfile` — listens `:8080`; `handle /api/* { reverse_proxy 127.0.0.1:8090 }`, `handle /_/* { reverse_proxy 127.0.0.1:8090 }`, otherwise `root * /app/live/current`, `try_files {path} /index.html`, `file_server`; when `/app/live/current` is missing, respond 503 "Not promoted yet".
- `templates/web-pocketbase/starter/` — the starter repo contents:
  - `package.json` (`vite`, `typescript`, `pocketbase` SDK; scripts `dev`, `build`, `typecheck`), `package-lock.json` (committed, generated once).
  - `vite.config.ts` — `server: { host: true, port: 5173, allowedHosts: true, hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) }, proxy: { "/api": "http://127.0.0.1:8090", "/_": "http://127.0.0.1:8090" } }`.
  - `tsconfig.json`, `index.html`, `src/main.ts`, `src/pb.ts` (`new PocketBase("/")`), `src/style.css`, `public/.gitkeep`.
  - `pb_migrations/.gitkeep`, `pb_hooks/.gitkeep`.
  - `AGENTS.md` — the agent guide: stack summary; "edit locally, commit, push to `toolchest` remote; push updates preview"; how to check work (`preview_screenshot`, `preview_console`, `app_logs`); PocketBase rules (schema only via JS migration files in `pb_migrations/` named `<unix_ts>_<desc>.js`, with a minimal example creating a collection with owner-only rules; never change schema in the admin UI); "use `/api` relative URLs, never hard-code hosts"; how to add a framework (`npm i react` etc.); "when it is ready, call `app_promote`"; "use `exec` only when no typed tool fits".
  - `.gitignore` — `node_modules`, `dist`.
- `packages/manager/src/templates/registry.ts` — loads `templates/*/template.json` at start, exposes `getTemplate(id)`, `ensureImage(runtime, template)` (copies `packages/agent/dist/agent.mjs` into the image context, then `runtime.buildImage` if `imageExists` is false).
- `packages/manager/src/templates/registry.podman.test.ts` — integration test.
- `packages/manager/scripts/build-template.ts` — CLI wrapper: loads config and registry, calls `ensureImage` for the template id given as argv.
- `packages/manager/package.json` — add `tsx` as a dev dependency.

## Steps
1. Write the Containerfile with pinned versions and checksums; multi-arch via `TARGETARCH`.
2. Write the in-container Caddyfile (live) as above.
3. Create the starter: `npm create vite@latest` (vanilla-ts) output trimmed to the files above, add the `pocketbase` SDK, generate and commit `package-lock.json`.
4. Write `AGENTS.md`. Keep it under 150 lines so it fits comfortably in agent context.
5. Implement the template registry and `ensureImage`.
6. Image tag includes the template version, so a template update builds a new image and existing apps keep theirs until recreated.

## Build gate
- `pnpm gate`
- `pnpm --filter @toolchest/manager exec tsx scripts/build-template.ts web-pocketbase` (thin script calling `ensureImage`) succeeds.

## Test plan
- Podman integration: `ensureImage` builds the image; create a container with the starter copied into a temp `src` dir, empty `pb_data`/`live`/`build` dirs, a test agent token and superuser creds; then:
  - `GET http://127.0.0.1:<preview>/` returns the starter HTML (after the agent's first `sync` runs `npm ci`; test waits up to 120 s).
  - `GET http://127.0.0.1:<live>/api/health` returns 200 (PocketBase through container Caddy).
  - `GET http://127.0.0.1:<live>/` returns 503 "Not promoted yet".
  - Agent `GET http://127.0.0.1:<agent>/status` with the test token (agent port 7070 published to a loopback port) shows all three processes `running`.
- Manual: read `AGENTS.md` once as if you were the agent; check it is clear and under 150 lines. (The check that its tool names match the real tools is in phase 13.)

## Commit
`feat(templates): web-pocketbase image, starter repo and agent guide`

## Rollback
Revert the commit and `podman rmi localhost/toolchest/web-pocketbase:1.0.0`.
