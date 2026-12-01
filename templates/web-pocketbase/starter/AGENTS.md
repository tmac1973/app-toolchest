# Working on this app

This app is hosted by **App Toolchest**. You write code in your local clone and push it. App Toolchest runs it in a container and serves it. You never need a shell in the container.

## Stack

- **Frontend:** Vite + TypeScript, no framework. Source in `src/`, entry `src/main.ts`, page `index.html`.
- **Backend:** PocketBase (auth, database, files, realtime). Use the JS SDK through `src/pb.ts`.
- **Schema:** PocketBase JS migrations in `pb_migrations/`. Optional server hooks in `pb_hooks/`.
- **Serving:** Vite dev server for the preview; Caddy serves the built `dist/` for the live site.

## The loop

1. Edit files locally. Commit.
2. `git push toolchest main`. The push updates the **preview** in a few seconds.
3. Call `app_sync_status` to confirm the push was applied. It shows `npm ci` and PocketBase errors.
4. Check the result with `preview_screenshot` (what it looks like) or `preview_console` (errors only, cheaper).
5. Read `app_logs` when something fails (`source`: `vite`, `pocketbase`, `job`).
6. Repeat until it works. Then call `app_promote` to publish to the **live** URL.

Only `main` deploys. Pushes to other branches are stored but not run. Force-pushes to `main` are rejected: fix forward with a new commit, or `git revert`.

## Rules

- **Use relative URLs.** Call PocketBase as `/api/...` (the SDK in `src/pb.ts` already does). Never hard-code a host or port; the same code runs on preview and live.
- **Change the schema only with migrations.** Never create or edit collections in the PocketBase admin UI: those changes are not in git and are lost on rollback.
- **Commit `package-lock.json`.** Install packages locally (`npm install <pkg>`), then commit both files. The container runs `npm ci` when the lockfile changes.
- **`npm run build` must pass** (`tsc && vite build`). Promote runs it, and a type error fails the promote.
- **Prefer typed tools.** Use `app_exec` only when no other tool fits. Files you change through `app_exec` are overwritten by the next push.

## PocketBase migrations

One file per change: `pb_migrations/<unix_timestamp>_<description>.js`, e.g. `1767225600_create_notes.js`. PocketBase applies new files when it restarts, and a push that adds or changes a migration restarts it. Check with `pb_migrations` and `pb_collections`. Ask `pb_migration_example` for more patterns (`add_field`, `auth_rules`).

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

Keep `vite.config.ts`'s `server` block: the preview depends on it.

## Checking your work

- `preview_screenshot` loads the preview in a real browser and returns an image plus console errors and failed requests. Pass `path` for other pages, `viewport: "mobile"` for phone size.
- For interaction (games, forms), pass `actions`, e.g. `[{ "click": "#start" }, { "press": "ArrowLeft" }, { "wait": 500 }]`.
- To stay logged in across calls, pass the same `session` name each time.
- `pb_records` reads data (read-only) to confirm writes landed.

## Shipping

- `app_promote` backs up PocketBase data, runs `npm run build` on the commit, and switches the live site to it. If the build fails, live keeps the old version.
- `app_rollback` switches live back to the previous promoted build. It does not change data.
- `app_backup` takes a manual data backup. Restores are done by the owner in the App Toolchest UI.

## Status and URLs

- `app_status`: container, processes, preview commit, live commit.
- `preview_url`: the preview and live URLs to share with the user.
- `app_restart`: restart `vite`, `pocketbase`, `caddy`, or `all` if something is stuck.
