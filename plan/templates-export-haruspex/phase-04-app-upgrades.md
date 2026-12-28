# Phase 04 — Upgrade an Existing App's Container

**Depends on:** 02 · **Enables:** delivery of 05 and 06 to existing apps

## Goal
The owner moves an app to the current template image with one button. The app returns to its old container if the new one is not healthy.

## Files touched
- `packages/manager/src/apps/upgrade.ts` (new) — the upgrade job and its step registry.
- `packages/manager/src/apps/service.ts` — extract `containerSpec(row, template)` from `provision`.
- `packages/manager/src/apps/reconcile.ts` — finish or undo an interrupted upgrade.
- `packages/manager/src/runtime/types.ts`, `runtime/podman/podman-runtime.ts` — `rename(from, to)`.
- `packages/manager/src/db/schema.ts` — app status `upgrading`, job type `upgrade`. Text enums exist only in TypeScript, so no SQL migration is needed.
- `scripts/uninstall.sh` — also remove `tc-old-*` containers.
- `packages/manager/src/http/routes/apps.tsx`, `ui/pages/app-detail.tsx`, `ui/pages/apps.tsx`.
- `docs/architecture.md`, `docs/templates/web-pocketbase.md`.

## Steps
1. Show "Update available: 1.0.0 → 1.1.0" when `templateVersion` differs from the registry's version for that template. The apps list shows a small badge. Only the owner's web UI can start an upgrade; there is no MCP tool.
2. The upgrade job stores in its job row whether the app was running, holds the app's lock and does the following: build the new image if it is missing; take a manual backup when the app is running; stop the container; copy the app's data directories to `<app root>/upgrade-copy`; rename the container to `tc-old-<name>`; run the data steps registered between the two versions; create and start the new container with the same ports, token and mounts; wait until it is healthy; store the new version; delete the old container and the copy. App containers are always `tc-app-…`, so `tc-old-…` cannot collide with another app. Before touching either container, check its app label.
3. A data step is `{template, to, up(app), down(app)}`. Steps may only add files or directories beside existing data. They never move or delete the live data. Every `down` can safely run twice or with nothing to undo. This phase registers none.
4. On any failure or cancellation: remove the new container, run `down` for every step in reverse, restore the data directories from the copy, rename the old container back, start it if the app was running, and report the error with the log tail.
5. A stopped app is upgraded, checked for health and then stopped again.
6. On start-up, handle an app in `upgrading` as follows, reading from the job row whether it was running. If the new version is already stored, delete the old container and the copy. Otherwise, if `tc-old-<name>` exists, undo with the failure path. Otherwise the original container was never renamed: delete the copy, start the container if the app was running, and reset the status.
7. Pushes that arrive during an upgrade are checked out and deferred, as for a stopped app.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Podman: create an app from a fixture registry at 1.0.0, add data, promote, upgrade to a fixture 1.1.0, and check data, live commit, URLs, grants and git token.
- Podman: upgrade to an image whose agent exits; the old container returns and serves both sites.
- Podman: stop the manager before the rename, after it, and after the new version is stored; restart it each time and check that the app works.
- Podman: the new image changes data and then fails; the original data is back.
- Podman: upgrade `foo` while an app named `foo-old` exists.
- Manual, in this order: `hello`, `blockfall`, `notes`. Copy the `notes` data directory aside first and compare its records afterwards.

## Commit
`feat(manager): upgrade an app to the current template image, with automatic fallback`

## Rollback
Revert the commit. Upgraded apps keep running on their new image. Finish or undo any app in `upgrading` before reverting, because the older code does not know that status.
