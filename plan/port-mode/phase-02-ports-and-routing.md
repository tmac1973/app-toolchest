# Phase 02 — Ports, Routing and the Cookie Filter

**Depends on:** 01 · **Enables:** 03, 05

## Goal
In port mode each app is served on its own two HTTPS ports, behind the cookie filter.

## Files touched
- `packages/manager/src/db/schema.ts`, a new migration in `drizzle/`
- `packages/manager/src/apps/{ports,service,public-port,reconcile}.ts`
- `packages/manager/src/routing/{caddy,caddyfile}.ts`, `caddy.test.ts`, `route-gap.podman.test.ts`
- `deploy/systemd/app-toolchest-caddy.service`
- `packages/manager/src/port-mode.podman.test.ts` (new)

## Steps
1. Add nullable, unique `public_preview_port` and `public_live_port`, and a table of retired ports. A new browser origin must not inherit the storage and service workers of a deleted app, so hand out ports never used before, and reuse the longest-retired only when the range is used up.
2. Allocate under the existing `ports` lock. A port is free only if it can be bound on all interfaces. Apps made before port mode get theirs at the next start of the manager. Ports are kept when the mode is switched back.
3. In port mode `CaddyAdmin` manages one server per port, `tc-app-<port>`, instead of routes in `main`. Each has a TLS policy, automatic HTTPS off, and protocols h1 and h2.
4. Each server runs, in order: a `headers` handler that removes our `Set-Cookie` headers with `deferred: true`; then `reverse_proxy`, which removes our cookies from the request and sets the client IP header. Keep the cookie names in one constant, shared with `http/middleware/session.ts`.
5. `syncAll` removes `tc-app-*` servers that no app has, and `tc-*` routes left over from the other mode (and the reverse).
6. A port taken by another program makes Caddy refuse the change. Put that app in `error` with a message naming the port. Never let one app's port stop the others.
7. **Caddy restart.** With `--resume`, one busy port in the autosaved config would keep all of Caddy from starting. Check this first. If so, run without `--resume` in port mode, and have the manager notice a Caddy that lost its app servers and sync again.
8. `PublicPort` takes the port per app, so each container gets its own `TC_PUBLIC_PORT`. Templates and adapted projects already read it, so their `vite.config.ts` doesn't change.

## Build gate
`pnpm gate`

## Test plan
- Unit: allocation, retirement, exhaustion, and the generated server JSON.
- Podman: create, promote, stop, start and delete two apps. Live reload connects to the preview's own port.
- Podman, the filter: an upstream records headers. No sign-in cookie arrives by page load, fetch, WebSocket or two `Cookie` lines. No response, including a 101, can set or clear one. Apps' own cookies still work.
- Podman: a busy port affects only its app, also across a Caddy restart and a reboot-like start.
- Podman: subdomain → port → subdomain keeps data, and leaves no listener or route behind.

## Commit
`feat(manager): serve each app on its own ports, without sign-in cookies`

## Rollback
Set `appAddresses = "subdomain"` and run the installer again, then revert. The new columns are nullable and can stay.
