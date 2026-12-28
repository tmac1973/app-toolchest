# Phase 07 — Static Template

**Depends on:** 05, 06 · **Enables:** a light option for games and tools; the second template in the haruspex dialog

## Goal
`static` hosts a Vite + TypeScript app with no backend and no stored data.

## Files touched
- `templates/static/template.json`, `image/Containerfile`, `image/Caddyfile`, `starter/*` (new).
- `packages/agent/src/backends/none.ts` (new).
- `packages/manager/src/http/routes/apps.tsx`, `ui/pages/apps.tsx` — template choice on the create form.
- `packages/manager/src/caddy-pin.test.ts`, `docs-sync.test.ts` — check every template.
- `packages/manager/src/templates/static.podman.test.ts` (new).
- `docs/templates/static.md` (new), `docs/.vitepress/config.mts`, `docs/getting-started.md`.

## Steps
1. Manifest: backend `none`, processes `vite` and `caddy`, no data mount, 512 MB memory, one CPU, version 1.0.0.
2. Image: the same Node and Caddy versions as `web-pocketbase`, with no PocketBase.
3. Caddyfile: the health route, single-page fallback to `index.html`, and the existing "Not promoted yet" page.
4. The `none` driver has no processes, is always ready, reports an empty backup list and reports the `split-data` feature, because there is no live data that a push could change.
5. Starter: Vite, TypeScript, `src/main.ts`, `index.html` and an `AGENTS.md` for this stack. It names `localStorage` as the only storage and tells the agent to suggest another template when data must be shared.
6. The create form lists templates with title and description, with `web-pocketbase` selected by default. The app page hides data and backup sections for this backend.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- Podman: create, push, screenshot, promote and roll back a static app. Check that no PocketBase process exists and that `app_status` has `split_data: true`.
- Unit: for a client whose only app is static and that may not create apps, the tool list has no `pb_*` tool.
- Unit: the Caddy pin test covers both Containerfiles.

## Commit
`feat(templates): add a static template with no backend`

## Rollback
Delete static apps first, then revert. The registry cannot load an app whose template is missing.
