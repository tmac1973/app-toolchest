# The web-pocketbase template

Every app is created from a template: a container image plus a starter repository. `web-pocketbase` 2.2.1 is the default, for apps with accounts or data. For games and tools that store nothing on the server, there is the lighter [`static`](./static) template, and [`node-sqlite`](./node-sqlite) is for apps that need server code of their own. You can also [write your own](./authoring).

New apps get the newest version. An existing app keeps the one it was created with until you [upgrade it](#upgrading-an-app).

## The stack

| Part | What | Version |
| --- | --- | --- |
| Frontend | Vite + TypeScript, no framework | Vite 8, TypeScript 7 |
| Backend | PocketBase: auth, database, files, realtime | 0.40.6 |
| Live server | Caddy, serving the promoted build and proxying `/api` to PocketBase | 2.11.9 |
| Runtime | Node.js on Debian bookworm | 26 |

Inside the container, a small agent supervises the Vite dev server, two PocketBases (one for preview, one for live) and Caddy, and runs jobs for the manager (sync, build, activate, backup, restore).

## The starter repository

```text
AGENTS.md          how to work on this app, for coding agents
index.html         the page
src/main.ts        entry point
src/pb.ts          the PocketBase JS SDK, pointed at /api
src/style.css
pb_migrations/     PocketBase JS migrations, one file per schema change
pb_hooks/          optional PocketBase server hooks
public/            static files copied as-is
vite.config.ts     keep its server block: the preview depends on it
package.json       dev: vite, build: tsc && vite build
```

[`AGENTS.md`](https://github.com/tmac1973/app-toolchest/blob/main/templates/web-pocketbase/starter/AGENTS.md) is the agent's manual. It covers the push loop, the rules below, migration examples, how to check work with screenshots and sessions, and shipping. MCP clients can also read it as the resource `toolchest://templates/web-pocketbase/AGENTS.md`.

## Preview and live

| | Preview | Live |
| --- | --- | --- |
| URL | `http://<app>-preview.localhost:8080` | `http://<app>.localhost:8080` |
| Served by | the Vite dev server, from the working tree | Caddy, from a built `dist/` |
| Updated by | every push to `main` | `app_promote` |
| Migrations and hooks | those last pushed | those of the promoted commit |
| Data | its own PocketBase | its own PocketBase |

Preview and live have separate data. Accounts and records made on one don't exist on the other, and a pushed migration or hook runs on preview data only. Before the first promote, the live URL answers `503 Not promoted yet`, and the live PocketBase has only its built-in collections.

To try something on realistic data, use **Copy live data to preview** on the app's page. It replaces everything on preview with the current live data, accounts and files included, and then applies any migrations that are only on preview.

## What happens on a push

1. The manager checks the commit out into the container's `/app/src`. The agent makes sure the required files and scripts are there.
2. If `package-lock.json` or the packages in `package.json` changed, the agent runs `npm ci`. A lockfile that doesn't match `package.json` fails the sync, and `app_sync_status` shows npm's error.
3. If `pb_migrations/` or `pb_hooks/` changed, the preview's PocketBase restarts and applies new migrations to the preview data.
4. Vite picks up the rest with hot reload. If the preview doesn't answer on its port within 30 seconds, the sync fails.

Only `main` deploys. Force-pushes to `main` are refused.

## What happens on a promote

1. The live data is backed up.
2. `npm run build` runs on the commit in a separate directory. A type error or build error stops here, and live stays as it was.
3. The live PocketBase stops, its data is copied, and it starts again with the new commit's migrations and hooks. The live site's API is down for this moment.
4. Once PocketBase is healthy, the new site is switched in. The newest five builds are kept, so `app_rollback` can switch back without rebuilding.

If PocketBase doesn't start in step 3, usually because of a failing migration, live goes back to the old site, code and data, and the job shows PocketBase's error. The same happens if the container dies halfway.

A promote can be cancelled until the switch, with the same way back. If the build takes longer than ten minutes, it is stopped and live stays as it was.

Rollback switches the site, migrations and hooks back to an earlier commit. It doesn't restore data, and it doesn't undo migrations: the older code runs on the newer schema. To remove a field safely, promote code that no longer uses it first, and remove the field in a later promote. To bring data back, restore a backup from the app's page in the manager. Backups and restores are about live data only.

## Rules the agent follows

- Call PocketBase with relative URLs (`/api/...`). The same code runs on preview and live.
- Change the schema only with migrations, never in the PocketBase admin UI.
- Never edit a migration that has been promoted, because live won't run it again.
- Commit `package-lock.json` together with `package.json`.
- Keep `npm run build` passing.
- Prefer typed tools over `app_exec`.

## Upgrading an app

When a newer template version is available, the app list shows an **update** badge and the app's page has an **Upgrade** button. Only you can start an upgrade; agents have no tool for it.

An upgrade gives the app a new container. The repository, data, live build, URLs, connections and git tokens stay as they are. This is what happens:

1. The new image is built if this machine doesn't have it yet, which can take a few minutes. The app keeps running meanwhile.
2. The data is backed up, if the app is running.
3. The app stops, and its files are copied. You need enough free disk space for that copy, although file systems such as Btrfs and XFS share the blocks.
4. The new container starts and is checked. A stopped app is started for the check and then stopped again.

If anything goes wrong, or you cancel, the old container and the files from step 3 come back. **Data written while the new container was being checked is lost in that case.** The same goes for an App Toolchest restart in the middle of an upgrade: it is undone at the next start, unless it had already succeeded.

Pushes that arrive during an upgrade are applied when it ends. The files in the repository don't change, so an app keeps the `AGENTS.md` and starter code it was created with.

### From 1.x to 2.0.0

In 1.x, preview and live shared one database. An upgrade to 2.0.0 gives both a copy of it: the existing data stays where it is and becomes the live data, and preview starts with the same records, accounts and files. From then on they go separate ways.

Live also stops running whatever was pushed last. It gets the migrations and hooks of the commit that is live, and so does every earlier build you can still roll back to.

The upgraded app keeps its old `AGENTS.md`, which still describes shared data. Ask your agent to update it from the [current version](https://github.com/tmac1973/app-toolchest/blob/main/templates/web-pocketbase/starter/AGENTS.md).

## Template versions

| Version | Changes |
| --- | --- |
| 2.2.1 | A push that changes the packages in `package.json` but not `package-lock.json` now fails with npm's error. Before, the preview took it and the promote failed. |
| 2.2.0 | Pushes are checked first: one that lacks a required file or script fails with a list of what is missing, and so does one whose preview can't be reached. `package-lock.json` is now required on preview too, as it always was for a promote. New apps can start [empty](../import-a-project). |
| 2.1.0 | The container's agent shares more of its code with the other templates. Nothing changes for your app, so there is no need to upgrade from 2.0.0. |
| 2.0.0 | Preview and live have separate PocketBases and data. A promote applies migrations to live data and puts it back if they fail. Logs and restarts know the processes `pocketbase-preview` and `pocketbase-live`; `pocketbase` means both. |
| 1.2.0 | The container's agent reports when the whole app is ready, and the live site answers `/_toolchest/health`. Your app's own pages can't use that path. |
| 1.1.0 | The container's agent can cancel jobs and build a release without putting it live. It accepts at most 20 waiting jobs. A restore only counts as done once PocketBase has restarted on the restored data, so a damaged backup is reported as a failure. |
| 1.0.0 | First release. |

## Resources

Each container gets 1 GB of memory and one CPU.
