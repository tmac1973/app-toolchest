# Phase 10 — MCP runtime tools: logs, restart, promote, backups, PocketBase, exec

**Depends on:** 03, 04, 06, 07, 08, 09 · **Enables:** 13 (reference apps need these tools)

## Goal
The agent can run the full build-check-ship loop through typed MCP tools: read logs, restart processes, see push/sync results, inspect PocketBase, promote, roll back and back up. A generic `app_exec` exists as the escape hatch.

## Files touched
- `packages/manager/src/mcp/tools/runtime.ts`:
  - `app_logs { app, source?: "pocketbase"|"vite"|"caddy"|"job"|"agent"|"all", tail?: number (default 200, max 2000), since?: iso }` → agent `/logs`, formatted as `[ts source] text` lines.
  - `app_restart { app, process?: "pocketbase"|"vite"|"caddy"|"all" }` (default `all`).
  - `app_sync_status { app }` → `apps.preview_commit`, plus the agent `/status` current job and last finished job (type, status, exit code, last 50 log lines). Lets the agent confirm a push was applied and see `npm ci` errors.
  - `app_promote { app, ref?: string }` → runs `promote`; returns status, live URL, backup name, or the failure log tail.
  - `app_rollback { app, promotion_id?: number }`.
  - `app_promotions { app, limit?: number }`.
  - `app_backup { app }` → manual backup. (Restore stays UI-only, by design from phase 08.)
  - `app_backups { app }`.
- `packages/manager/src/mcp/tools/pocketbase.ts`:
  - `pb_collections { app }` → name, type, fields (name, type, required, options), API rules.
  - `pb_records { app, collection, filter?, sort?, page?, per_page? (max 100) }` → read-only.
  - `pb_migrations { app }` → applied vs pending migration files.
  - `pb_migration_example { kind: "create_collection"|"add_field"|"auth_rules" }` → returns a correct PocketBase JS migration snippet for the pinned PocketBase version, so the agent writes valid files locally.
- `packages/manager/src/mcp/tools/exec.ts` — `app_exec { app, command: string, cwd?: "/app/src", timeout_sec?: 60 (max 600) }` → `runtime.exec(["sh","-lc",command])`, returns exit code, stdout and stderr each truncated to 20,000 chars. Description text states: "Escape hatch. Prefer app_logs, app_restart, app_promote, pb_* and git push. Files changed here are overwritten by the next push."
- `packages/manager/src/mcp/format.ts` — shared truncation and table formatting.
- Tests: `mcp-runtime.test.ts` (fake agent + fake runtime), `mcp-runtime.podman.test.ts`.

## Steps
1. Implement each tool as a thin layer over existing services (phase 06 agent client, phase 08 releases/backups, phase 03 runtime). No business logic in tool handlers.
2. Give every tool a precise description and zod input schema; tool descriptions mention when to use them (for example `app_sync_status` "after every push").
3. Mark `app_exec`, `app_promote`, `app_rollback` with MCP tool annotations `destructiveHint: true`; read tools with `readOnlyHint: true`.
4. Update `templates/web-pocketbase/starter/AGENTS.md` so its tool names and usage match this phase exactly.

## Build gate
- `pnpm gate`

## Test plan
- Unit: each tool that takes an `app` enforces `requireApp` (`pb_migration_example` takes no app and needs only a valid token); output truncation; `pb_records` caps `per_page`.
- Podman integration via MCP client: push a migration creating `notes` → `app_sync_status` shows sync done → `pb_migrations` shows it applied → `pb_collections` lists `notes`. Push a bad `package.json` dependency → `app_sync_status` shows failed `npm ci` with the error. `app_exec "node -v"` returns `v26.*`. `app_promote` then `app_rollback` round-trip.

## Commit
`feat(manager): mcp runtime, pocketbase, promote and exec tools`

## Rollback
Revert the commit. Phase 09 tools keep working.
