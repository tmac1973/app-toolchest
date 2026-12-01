# Phase 11 — Headless browser preview tools

**Depends on:** 06, 09 · **Enables:** 13 (agent verifies the game and SPA visually)

## Goal
The agent can see what it built. A shared Playwright Chromium in the manager loads an app's preview or live URL and returns a screenshot, console messages, page errors and failed network requests. It can also perform a short scripted interaction, which games and login forms need.

## Files touched
- `packages/manager/src/browser/pool.ts` — lazily launches one Chromium (`playwright` package, `chromium.launch({ headless: true })`) on first use; closes it after 10 minutes idle; each call gets a fresh `BrowserContext` (no shared cookies between apps or calls unless `session` is given, see below); max 2 concurrent contexts, others queue.
- `packages/manager/src/browser/capture.ts` — `capture({ url, viewport, actions, waitMs })`: attach listeners for `console`, `pageerror`, `requestfailed` and responses with status ≥ 400 before navigation; `goto` with `waitUntil: "load"`, then wait `waitMs` (default 1000, max 10000); run actions; screenshot PNG (viewport only by default, `full_page` optional); return `{ png, console[], errors[], failed_requests[], final_url, title }`.
- Action list (validated with zod, max 20 steps): `{ click: selector }`, `{ fill: selector, value }`, `{ press: key }`, `{ wait: ms }` (max 5000), `{ mouse_click: [x, y] }`, `{ key_down: key }`, `{ key_up: key }`. No arbitrary JS evaluation.
- `packages/manager/src/browser/sessions.ts` — optional named sessions: `session: "<name>"` keeps a context's `storageState` in memory per (client, app, name) for 30 minutes, so the agent can log into its SPA once and take later screenshots as that user.
- `packages/manager/src/mcp/tools/preview.ts`:
  - `preview_url { app }` → preview and live URLs.
  - `preview_screenshot { app, target?: "preview"|"live", path?: "/", viewport?: "desktop"|"mobile", full_page?: boolean, wait_ms?, actions?, session? }` → MCP image content (PNG) + text summary of console errors, page errors and failed requests.
  - `preview_console { app, target?, path?, wait_ms?, actions?, session? }` → same capture without the image (cheap check).
- `packages/manager/src/browser/url.ts` — builds URLs only from the app's own hostnames (`<app>-preview.localhost:<config.caddyPort>` / `<app>.localhost:<config.caddyPort>`); `path` must start with `/`; any navigation to another host is blocked by a context route handler (prevents using the tool as a general web browser).
- `packages/manager/package.json` — `postinstall` runs `playwright install chromium`.
- Tests: `url.test.ts`, `capture.test.ts` (against a local static test server serving pages that log, throw and 404), `preview.podman.test.ts`.

## Steps
1. Add `playwright`; implement pool and capture; viewports desktop 1280×800, mobile 390×844 with `isMobile`.
2. Implement URL building and the host allow-list route handler.
3. Implement sessions.
4. Implement the MCP tools with `requireApp`.
5. Update `AGENTS.md` with when to use `preview_screenshot` vs `preview_console`, and an example of keyboard `actions` for testing a game.

## Build gate
- `pnpm gate`

## Test plan
- Capture: page with `console.error` → reported; page that throws → in `errors`; image 404 → in `failed_requests`; `actions` click changes page text visible in the screenshot.
- Allow-list: a page that redirects to `https://example.com` → blocked and reported.
- Podman integration via MCP: `preview_screenshot` on a fresh app returns a PNG of the starter page; mobile viewport returns 390 px wide image; a session logs into a PocketBase-backed page and the second call is still logged in.

## Commit
`feat(manager): headless browser preview screenshot and console tools`

## Rollback
Revert the commit. Remove the Playwright browser cache (`~/.cache/ms-playwright`) if unwanted.
