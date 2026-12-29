# Phase 01 — One Source for Every Address

**Depends on:** nothing · **Enables:** network mode (02), certificate sources (03), remote clients (04)

## Goal
Every address App Toolchest hands out comes from one module. Today `AppService.urls()`, `CaddyAdmin.hosts()`, `mcpResourceUrl()`, the git URL in `app_connect` and on the app page, the web terminal's allowed origins and the containers' `TC_PUBLIC_PORT` are each built from different settings, and app links ignore everything but `appDomain` and `caddyPort`. Behaviour doesn't change in this phase.

## Files touched
- `packages/manager/src/addresses.ts`, `addresses.test.ts` (new): `addressesOf(config)`.
- `packages/manager/src/apps/service.ts`: `urls()` and `TC_PUBLIC_PORT` use it.
- `packages/manager/src/routing/caddy.ts`: `hosts()` uses it.
- `packages/manager/src/oauth/mount.ts`, `mcp/tools/apps.ts`, `http/routes/apps.tsx`, `http/routes/connections.tsx`, `http/routes/terminal-ws.ts`, `http/middleware/session.ts`, `index.ts`: use it instead of `config.publicUrl`.
- `docs/architecture.md`: name the module.

## Steps
1. `addressesOf(config)` returns `base` (scheme, host and port of the manager), `app(name)` with the live and preview URLs, `git(name)`, `mcp`, `origins` (allowed for the web terminal), `appHosts(name)` for routing, and `browserPort` (what containers get as `TC_PUBLIC_PORT`).
2. For today's settings it returns exactly what the code returns now, including the extra `lanHost` origin and app hosts.
3. Omit a port that is the scheme's default.
4. Replace every use of `publicUrl`, `appDomain`, `lanHost` and `caddyPort` outside `config.ts`, `addresses.ts` and `renderHostCaddyfile()`. A unit test reads the sources and fails when another file uses one of them.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Unit: a table of configs (default, other port, port 80, `lanHost`) against the exact strings the current code produces. Write the expected values from the code before changing it.
- The existing Podman, OAuth and MCP tests pass without edits.

## Commit
`refactor(manager): build every address in one place`

## Rollback
Revert the commit. Nothing is stored.
