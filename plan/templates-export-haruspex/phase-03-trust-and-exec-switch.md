# Phase 03 — Trust Model and Exec Switch

**Depends on:** 02 · **Enables:** nothing further; it is a standalone safety improvement

## Goal
The owner can read what App Toolchest protects and what it does not, and can switch off shell access to app containers.

## Files touched
- `packages/manager/src/config.ts` — `allowExec`; loopback check for `caddyAdmin`.
- `packages/manager/src/mcp/server.ts`, `mcp/tools/exec.ts` — leave out the tool when off.
- `packages/manager/src/http/routes/terminal-ws.ts`, `ui/pages/app-detail.tsx`, `ui/pages/terminal.tsx` — refuse and hide the terminal.
- `docs/trust-model.md` (new), `docs/.vitepress/config.mts`, `docs/configuration.md`, `docs/lan-access.md`.

## Steps
1. Add `allowExec` (`TC_ALLOW_EXEC`, default `true`). Parse `true`, `false`, `1` and `0` explicitly, because environment values are strings.
2. When it is false, do not register `app_exec`, drop its sentence from the server instructions, answer the terminal WebSocket with 403 and hide the Terminal link. Also refuse in `AppService.exec` and `openTerminal`, so no route can bypass the switch.
3. Reject a `caddyAdmin` URL whose host is not `localhost`, `127.0.0.0/8` or `[::1]`, with an error that explains why.
4. Write `docs/trust-model.md` for readers, covering: one owner account; what a granted MCP client can do, including that it runs code of its choice through `git push` even with exec off; container isolation and its limits; plain HTTP on a LAN; where secrets and backups are stored; and how to revoke a client.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- Unit: config parsing, including `TC_ALLOW_EXEC=0`; non-loopback Caddy URLs are refused.
- Unit: with exec off, `app_exec` is absent from the tool list and the terminal upgrade gets 403.
- Podman: with exec off, push, sync, screenshot and promote still work.

## Commit
`feat(manager): add a switch for exec and the terminal, and document the trust model`

## Rollback
Revert the commit. A config file that contains `allowExec` must have that line removed, because unknown keys are errors.
