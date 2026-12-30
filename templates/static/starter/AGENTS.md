# Working on this app

This app is hosted by **App Toolchest**. You write code in your local clone and push it. App Toolchest runs it in a container and serves it. You never need a shell in the container.

## Stack

- **Frontend:** Vite + TypeScript, no framework. Source in `src/`, entry `src/main.ts`, page `index.html`.
- **Backend:** none. There is no server code, no database and no `/api`.
- **Serving:** Vite dev server for the preview; Caddy serves the built `dist/` for the live site.
- **Storage:** only the visitor's own browser. See [Storage](#storage).

## The loop

1. Edit files locally. Commit.
2. `git push toolchest main`. The push updates the **preview** in a few seconds.
3. Call `app_sync_status` until `state` is `synced`. If it is `failed`, its `lastJob` says why: a missing file or script, the `npm ci` error, or a preview that does not answer.
4. Look at the result: `preview_console` (errors only, cheap) after each push, `preview_screenshot` when you need to see it.
5. Read `app_logs` when something fails (`source`: `vite`, `caddy`, `job`).
6. Repeat until it works. Then call `app_promote` to publish to the **live** URL, and `job_status` until it has finished.

Only `main` deploys. Pushes to other branches are stored but not run. Force-pushes to `main` are rejected: fix forward with a new commit, or `git revert`.

If git reports a certificate problem, call `app_connect` and do what its first note says. Never switch certificate checks off.

## Rules

- **Use relative URLs.** Never hard-code a host or port; the same code runs on preview and live.
- **No secrets.** Everything you commit under `src/` and `public/` is sent to every visitor.
- **Commit `package-lock.json`.** Install packages locally (`npm install <pkg>`), then commit both files. The container runs `npm ci` when either changes, and the push fails if they don't match.
- **`npm run build` must pass** (`tsc && vite build`). Promote runs it, and a type error fails the promote.
- **Prefer typed tools.** Use `app_exec` only when no other tool fits. Files you change through `app_exec` are overwritten by the next push.

## Storage

`localStorage` is the only storage: good for settings, a high score or a draft.

- It belongs to one browser on one device. Nobody else sees it, and the user loses it when they clear their browser data.
- Preview and live have different addresses, so each has its own `localStorage`.
- Values are strings, and may be missing or from an older version of the app. Parse them defensively.

```ts
const best = Number(localStorage.getItem("best") ?? 0);
if (score > best) localStorage.setItem("best", String(score));
```

If the app needs accounts, a shared high-score list, uploads, or the same data on two devices, this template cannot do it. Do not work around that. Tell the user, and suggest a new app from a template with a backend: `templates_list` shows them. An app cannot change its template, but you can copy the frontend code over.

## Adding a framework or library

This is plain Vite, so add what the app needs:

- React: `npm i react react-dom` and `npm i -D @vitejs/plugin-react @types/react @types/react-dom`, then add the plugin to `vite.config.ts`.
- A 2D game: `npm i phaser`, or use the Canvas API directly with no dependency.

Keep `vite.config.ts`'s `server` block: without it nobody can reach the preview, and the push fails with `the preview does not answer`.

## Checking your work

- `npm run build` locally catches type errors before you push.
- `preview_console` loads the preview in a real browser and returns console messages, uncaught errors and failed requests. Use it after every push: it is cheap. `ok: true` means none of those.
- `preview_screenshot` returns the same plus a PNG. Use it to check layout and visuals. Pass `path` for other pages, `viewport: "mobile"` for phone size (390 px), `full_page: true` for the whole scrollable page, `target: "live"` for the live site (look only: `actions` are refused there).
- For interaction (games, forms), pass `actions`. They run after `wait_ms` (default 1000). Up to 20 steps: `click`, `fill` + `value`, `press`, `key_down`, `key_up`, `wait` (ms), `mouse_click` `[x, y]`.
- To keep `localStorage` across calls, pass the same `session` name each time (kept 30 minutes).

Testing a keyboard game: start it, hold a key to move, then look.

```json
{ "app": "my-game", "actions": [
  { "click": "#start" },
  { "key_down": "ArrowRight" }, { "wait": 800 }, { "key_up": "ArrowRight" },
  { "press": " " }, { "wait": 300 }
] }
```

## Shipping

- `app_promote` runs `npm run build` on the commit and switches the live site to it. It returns a `job_id` at once.
- `job_status` with that `job_id` waits for the job and returns its result. Call it again until `status` is `succeeded`, `failed` or `cancelled`. If the build failed, `log_tail` shows why and live keeps the old version.
- `job_cancel` stops a promote you started. Live does not change, unless it has already switched. The job shows `cancel_requested` until it has stopped.
- `app_promotions` lists past promotions with their ids and status.
- `app_rollback` switches live back to the previous promoted build (or `promotion_id`).
- `app_backup` and `app_backups` do not apply here: there is no data to back up. The code is in git.

## Status and URLs

- `app_status`: container, processes, preview and live URLs, preview commit, live commit.
- `preview_url`: the preview and live URLs to share with the user.
- `app_restart`: restart `vite`, `caddy`, or `all` if something is stuck.
- `app_exec`: run a shell command in the container (`cwd` defaults to `/app/src`). Last resort. The owner can switch it off; then the tool is not listed, and everything else works as described here.

Tools that usually finish quickly (`app_exec`, `app_restart`, `app_rollback`) also return a `job_id` if they take longer than 40 seconds. Follow it with `job_status`.
