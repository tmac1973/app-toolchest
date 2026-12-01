# Phase 12 — Escape-hatch web terminal and live logs UI

**Depends on:** 02, 03, 06 · **Enables:** 13 (documented escape hatch exists)

## Goal
The owner can open a terminal inside any app container and watch its logs live from the manager UI. The goal of the product is that nobody needs these, but they must exist for the cases typed tools do not cover.

## Files touched
- `packages/manager/static/htmx-ext-sse.js` — vendored htmx 2 SSE extension.
- `packages/manager/static/xterm/` — vendored `@xterm/xterm` 5.x and `@xterm/addon-fit` builds.
- `packages/manager/src/ui/pages/terminal.tsx` — full-page xterm.js connected to a WebSocket.
- `packages/manager/src/http/routes/terminal-ws.ts` — WebSocket route `/apps/:app/terminal/ws` (`@hono/node-ws`); requires admin session cookie and an `Origin` equal to `config.publicUrl` or, when `lanHost` is set, `http://<lanHost>:<caddyPort>`; starts `runtime.exec(app, ["bash","-l"], { tty: true, env: { TERM: "xterm-256color" }, cwd: "/app/src" })`; pipes bytes both ways; JSON control frames `{ type: "resize", cols, rows }` call `resizeExec`; closes the exec when the socket closes. Audits session open/close.
- `packages/manager/src/http/routes/logs-sse.ts` — `GET /apps/:app/logs/stream?source=` Server-Sent Events: polls agent `/logs?since=` every second and pushes new lines.
- `packages/manager/src/ui/pages/app-detail.tsx` — "Open terminal" button (new tab) and a "Logs" panel with source filter using htmx SSE extension.
- Tests: `terminal-ws.test.ts` (auth and origin checks with a fake runtime), `terminal.podman.test.ts`.

## Steps
1. Vendor xterm assets and the htmx SSE extension; serve under `/static/`.
2. Implement the WebSocket bridge with auth and origin checks.
3. Implement the SSE logs stream.
4. Add UI.

## Build gate
- `pnpm gate`

## Test plan
- Unit: WebSocket without session → 401; wrong origin → 403.
- Podman integration: connect, send `echo $((6*7))\r`, receive `42`; resize frame accepted; closing the socket ends the exec (no lingering `bash` in `podman top`).
- Manual: open terminal from the UI, run `ls`, watch logs update while pushing a change.

## Commit
`feat(manager): web terminal and live log streaming escape hatch`

## Rollback
Revert the commit. No data or schema changes.
