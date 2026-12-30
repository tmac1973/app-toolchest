# Working on this app

This app is hosted by **App Toolchest**. You write code in your local clone and push it. App Toolchest runs it in a container and serves it. You never need a shell in the container.

## Stack

- **Frontend:** Vite + TypeScript, no framework. Source in `src/`, entry `src/main.ts`, page `index.html`.
- **Backend:** PocketBase (auth, database, files, realtime). Use the JS SDK through `src/pb.ts`.
- **Schema:** PocketBase JS migrations in `pb_migrations/`. Optional server hooks in `pb_hooks/`.
- **Serving:** Vite dev server for the preview; Caddy serves the built `dist/` for the live site.
- **Data:** preview and live each have their own PocketBase and data. Accounts and records made on preview do not exist on live, and the other way round.

## The loop

1. Edit files locally. Commit.
2. `git push toolchest main`. The push updates the **preview** in a few seconds.
3. Call `app_sync_status` until `state` is `synced`. If it is `failed`, its `lastJob` says why: a missing file or script, the `npm ci` or PocketBase error, or a preview that does not answer.
4. Look at the result: `preview_console` (errors only, cheap) after each push, `preview_screenshot` when you need to see it.
5. Read `app_logs` when something fails (`source`: `vite`, `pocketbase`, `job`).
6. Repeat until it works. Then call `app_promote` to publish to the **live** URL, and `job_status` until it has finished.

Only `main` deploys. Pushes to other branches are stored but not run. Force-pushes to `main` are rejected: fix forward with a new commit, or `git revert`.

If git reports a certificate problem, call `app_connect` and do what its first note says. Never switch certificate checks off.

## Rules

- **Use relative URLs.** Call PocketBase as `/api/...` (the SDK in `src/pb.ts` already does). Never hard-code a host or port; the same code runs on preview and live.
- **Change the schema only with migrations.** Never create or edit collections in the PocketBase admin UI: those changes are not in git and never reach live.
- **Never edit a migration that was promoted.** Live has already applied it and will not run it again. Add a new one.
- **Data that live needs goes into a migration.** Records you create on preview stay there.
- **Commit `package-lock.json`.** Install packages locally (`npm install <pkg>`), then commit both files. The container runs `npm ci` when either changes, and the push fails if they don't match.
- **`npm run build` must pass** (`tsc && vite build`). Promote runs it, and a type error fails the promote.
- **Prefer typed tools.** Use `app_exec` only when no other tool fits. Files you change through `app_exec` are overwritten by the next push.

## PocketBase migrations

One file per change: `pb_migrations/<unix_timestamp>_<description>.js`, e.g. `1767225600_create_notes.js`. A push that adds or changes a migration restarts the preview's PocketBase, which applies the new files to the preview data. `app_promote` applies them to the live data. Check with `pb_migrations` and `pb_collections`. Ask `pb_migration_example` for more patterns (`add_field`, `auth_rules`).

A collection that each user can only see and change their own records in:

```js
migrate((app) => {
  const notes = new Collection({
    type: "base",
    name: "notes",
    listRule: "owner = @request.auth.id",
    viewRule: "owner = @request.auth.id",
    createRule: "@request.auth.id != '' && owner = @request.auth.id",
    updateRule: "owner = @request.auth.id",
    deleteRule: "owner = @request.auth.id",
    fields: [
      { type: "text", name: "title", required: true, max: 200 },
      { type: "relation", name: "owner", required: true, maxSelect: 1,
        collectionId: "_pb_users_auth_", cascadeDelete: true },
      { type: "autodate", name: "created", onCreate: true },
      { type: "autodate", name: "updated", onCreate: true, onUpdate: true },
    ],
  });
  app.save(notes);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("notes"));
});
```

The built-in `users` auth collection already exists. Sign users up and in with the SDK:

```ts
await pb.collection("users").create({ email, password, passwordConfirm: password });
await pb.collection("users").authWithPassword(email, password);
const mine = await pb.collection("notes").getFullList(); // rules filter to the user's own
```

A bad migration stops PocketBase from starting. `app_sync_status` then shows the failure and `app_logs` with `source: "pocketbase"` shows the error. Fix the file and push again.

## Adding a framework or library

This is plain Vite, so add what the app needs:

- React: `npm i react react-dom` and `npm i -D @vitejs/plugin-react @types/react @types/react-dom`, then add the plugin to `vite.config.ts`.
- A 2D game: `npm i phaser`, or use the Canvas API directly with no dependency.

Keep `vite.config.ts`'s `server` block: without it nobody can reach the preview, and the push fails with `the preview does not answer`.

## Checking your work

- `npm run build` locally catches type errors before you push.
- `preview_console` loads the preview in a real browser and returns console messages, uncaught errors and failed requests. Use it after every push: it is cheap. `ok: true` means none of those.
- `preview_screenshot` returns the same plus a PNG. Use it to check layout and visuals. Pass `path` for other pages, `viewport: "mobile"` for phone size (390 px), `full_page: true` for the whole scrollable page, `target: "live"` for the live site (look only: `actions` are refused there, because they could change live data).
- For interaction (games, forms), pass `actions`. They run after `wait_ms` (default 1000). Up to 20 steps: `click`, `fill` + `value`, `press`, `key_down`, `key_up`, `wait` (ms), `mouse_click` `[x, y]`.
- To stay logged in across calls, pass the same `session` name each time (kept 30 minutes).
- `pb_collections` shows the schema PocketBase really has; `pb_migrations` shows which files were applied.
- The `pb_*` tools read preview. Pass `target: "live"` for the live data.
- `pb_records` reads data (read-only, superuser) to confirm writes landed. `filter` and `sort` use PocketBase syntax.

Testing a keyboard game: start it, hold a key to move, then look.

```json
{ "app": "my-game", "actions": [
  { "click": "#start" },
  { "key_down": "ArrowRight" }, { "wait": 800 }, { "key_up": "ArrowRight" },
  { "press": " " }, { "wait": 300 }
] }
```

Logging in once, then checking a page as that user:

```json
{ "app": "my-app", "path": "/login", "session": "alice", "actions": [
  { "fill": "input[name=email]", "value": "alice@example.com" },
  { "fill": "input[name=password]", "value": "alice-pass-123" },
  { "click": "button[type=submit]" }, { "wait": 1000 }
] }
```

Then `{ "app": "my-app", "path": "/notes", "session": "alice" }` shows the page logged in.

## Shipping

- `app_promote` backs up the live data, runs `npm run build` on the commit, applies its new migrations to the live data and switches the live site to it. If a migration fails there, live goes back to the old version with its data. It returns a `job_id` at once.
- `job_status` with that `job_id` waits for the job and returns its result. Call it again until `status` is `succeeded`, `failed` or `cancelled`. If the build failed, `log_tail` shows why and live keeps the old version.
- `job_cancel` stops a promote you started. Live does not change, unless it has already switched. The job shows `cancel_requested` until it has stopped.
- `app_promotions` lists past promotions with their ids and status.
- `app_rollback` switches live back to the previous promoted build (or `promotion_id`). It does not restore data or undo migrations, so the older code must work with the newer schema. To remove a field safely, first promote code that no longer uses it, then remove it in a later promote.
- `app_backup` takes a manual backup of the live data and `app_backups` lists them. Restores are done by the owner in the App Toolchest UI, who can also copy live data to preview there.

## Status and URLs

- `app_status`: container, processes, preview and live URLs, preview commit, live commit. `split_data: true` means that a push cannot change live data.
- `preview_url`: the preview and live URLs to share with the user.
- `app_restart`: restart `vite`, `pocketbase-preview`, `pocketbase-live`, `caddy`, or `all` if something is stuck.
- `app_exec`: run a shell command in the container (`cwd` defaults to `/app/src`). Last resort. The owner can switch it off; then the tool is not listed, and everything else works as described here.

Tools that usually finish quickly (`app_exec`, `app_restart`, `app_backup`, `app_rollback`) also return a `job_id` if they take longer than 40 seconds. Follow it with `job_status`.
