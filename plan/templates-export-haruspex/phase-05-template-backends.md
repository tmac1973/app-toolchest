# Phase 05 — Templates Declare Their Backend

**Depends on:** 04 · **Enables:** split data (06), static (07), node-sqlite (08)

## Goal
Nothing outside a template and its backend driver assumes PocketBase. Behaviour for existing apps does not change.

## Files touched
- `packages/shared/src/agent-api.ts` — process names as validated strings, `wanted` per process, `ready`, generic backup names.
- `packages/shared/src/template.ts` (new) — the manifest schema, shared by manager and agent.
- `packages/agent/src/backends/types.ts`, `backends/pocketbase.ts` (new) — driver interface and PocketBase driver.
- `packages/agent/src/agent.ts`, `config.ts`, `server.ts`, `migrations.ts` — use the driver.
- `packages/manager/src/templates/registry.ts`, `apps/service.ts`, `apps/paths.ts`, `apps/backups.ts`, `apps/releases.ts`, `mcp/server.ts`, `mcp/tools/{apps,runtime,pocketbase}.ts`, `mcp/tool-docs.ts`, `ui/pages/app-detail.tsx`.
- `templates/web-pocketbase/template.json`, `image/Caddyfile`, `image/Containerfile` — version 1.2.0.
- `docs/templates/authoring.md` (new), `docs/.vitepress/config.mts`, `docs/architecture.md`.

## Steps
1. Extend the manifest with `backend: "pocketbase" | "sqlite" | "none"`, `processes: string[]` and `stack` (one sentence for MCP texts). Make `mounts` a record from a fixed set of names: `src`, `live`, `build` are required, and `pb_data` is optional.
2. `ensureImage` copies `template.json` to `/opt/toolchest/template.json` in the image. The agent reads it to choose its driver, so image and agent always agree.
3. Define `BackendDriver`: `processes()`, `boot()`, `afterSync(ctx)`, `ready()`, `backup(ctx, reason)`, `listBackups()`, `restore(ctx, name)`, `shutdown()`. Move the PocketBase code out of `agent.ts` into its driver. Vite, Caddy, install and build stay in `Agent`.
4. Each process status gets `wanted`. The agent's `ready` is true when every wanted process runs and the driver is ready.
5. Every template's Caddyfile answers `/_toolchest/health` with 200. `waitHealthy` requires `ready`, no current job, the preview port and this route. For agents without `ready` it keeps the present checks.
6. Pass `TC_PB_*` variables only for the `pocketbase` backend. Other apps store an empty string in the superuser columns. Do not make the columns nullable: SQLite would rebuild `apps`, and dropping the old table deletes every grant, git token, backup record and promotion through its foreign keys.
7. For backend `none`, promote skips the backup step, and `app_backup` returns "This app has no data to back up."
8. MCP: `templates_list` and `app_status` return `backend`. `pb_*` tools return a clear error for apps on another backend. Because the server is built per request from the caller's grants, register them only when a granted app uses PocketBase or the client may create apps. Process and log-source arguments accept any name and are checked against the processes that the app's running agent reports, because older apps have other names than the current template. `pocketbase` is always accepted for a PocketBase app; where preview and live are separate it means both. Rewrite the server instructions without assuming one stack.
9. Write `docs/templates/authoring.md`. Run `pnpm docs:gen`; the generator uses a context with every tool registered.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- All existing PocketBase tests pass with no change to what they assert about behaviour.
- Unit: manifest validation; `wanted` and `ready`; `pb_records` on a non-PocketBase fixture.
- Podman: a 1.0.0 app and a 1.2.0 app work side by side under the new manager; the 1.0.0 app upgrades.
- `git grep -il pocketbase packages/manager/src packages/agent/src` lists only the driver, the `pb_*` tools, superuser handling and tests.

## Commit
`refactor: let templates declare their backend instead of assuming PocketBase`

## Rollback
Revert the commit while no app on another backend exists. Apps upgraded to 1.2.0 still satisfy the older manager, because `/api/health` and the process names are unchanged.
