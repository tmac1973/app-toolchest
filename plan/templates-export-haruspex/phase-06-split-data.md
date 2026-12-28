# Phase 06 — Separate Preview and Live Data

**Depends on:** 04, 05 · **Enables:** the preview/live layout that node-sqlite (08) reuses

## Goal
Preview and live each run their own PocketBase on their own data. A push can only change preview data. A promote applies migrations to live data after a backup, and restores that data if the new version does not start.

## Files touched
- `packages/agent/src/backends/pocketbase.ts`, `backends/types.ts`, `agent.ts`, `config.ts`, `files.ts`.
- `packages/shared/src/agent-api.ts` — `mode` on `ActivateRequest`, `target` on PocketBase reads, job type `copy-data`, feature `split-data`.
- `packages/manager/src/apps/{paths,service,releases,backups,upgrade,agent-client}.ts`.
- `packages/manager/src/db/schema.ts` (job type `copy-data`), `mcp/tools/{apps,pocketbase,runtime}.ts`, `http/routes/apps.tsx`, `ui/pages/app-detail.tsx`.
- `templates/web-pocketbase/` — version 2.0.0, Caddyfile, manifest, starter `AGENTS.md`.
- `docs/templates/web-pocketbase.md`, `docs/architecture.md`, `docs/reference/mcp-tools.md`.

## Steps
1. Layout. The existing host directory `pb_data` stays where it is and becomes the live data. Add `pb_data_preview`, mounted at `/app/pb_data_preview`, for preview.
2. Ports inside the container. Preview PocketBase keeps `127.0.0.1:8090`, because existing apps have that address in `vite.config.ts`. Live PocketBase uses `127.0.0.1:8091`, and the image's Caddyfile proxies to it.
3. Processes become `pocketbase-preview`, `pocketbase-live`, `vite` and `caddy`. Preview uses migrations and hooks from `src/`. Live uses `live/backend/<sha>/pb_migrations` and `pb_hooks`, and runs with `--automigrate=false` so that admin UI edits never write into a release. Before the first promote, live runs with an empty backend directory.
4. A build copies `dist/` to `live/releases/<sha>` as now, and `pb_migrations/` and `pb_hooks/` to `live/backend/<sha>`. The two trees stay separate so that Caddy can never serve hook source. Pruning removes both.
5. `ActivateRequest` gains `mode: "promote" | "rollback"`. Activation for a promote, in one agent job:
   1. Stop live PocketBase and copy its data, without `backups/`, to `live/data-rollback`.
   2. Write the marker `live/.activating` with the old and new commit.
   3. Start live PocketBase with the new backend and wait until it is healthy.
   4. Swap `live/current`, remove the marker and delete the copy.
   If step 3 fails, stop PocketBase, restore the copy, start the old backend, and fail the job with the PocketBase log. A cancel or timeout at any point before the swap takes the same restore path, and the job ends as `cancelled` only when the old backend is healthy again. If the agent boots and finds the marker, it performs the same restore first and also points `live/current` back to the old commit from the marker.
6. Rollback switches the site and backend to the earlier release and restarts live PocketBase. If PocketBase does not become healthy, it returns to the release and backend that were live before, and the job fails. It copies and restores no data and does not undo migrations. The UI and tool text say so.
7. Backups and restores act on live data. The superuser is created in both databases.
8. Add "Copy live data to preview" to the app page, with a confirmation that preview data is replaced. The job takes a live backup through the API, stops preview PocketBase, replaces its data from the archive, starts it so that newer migrations apply, and deletes the archive. It is available in the web UI only.
9. `pb_collections`, `pb_records` and `pb_migrations` take `target: "preview" | "live"`, default `preview`.
10. Upgrade step to 2.0.0, using the registry from phase 04. `up` copies the stopped app's `pb_data`, without `backups/`, to `pb_data_preview`, and writes `live/backend/<sha>` from git for the live commit and each commit that can still be rolled back to. For an app with no live commit it writes nothing. `down` deletes only these additions. The app starts with identical data on both sides. `app_status` returns `split_data`, which means that a push cannot change live data. It is true when the agent reports that feature; the drivers for `none` and `sqlite` always report it. The rest of the contract with haruspex depends on it, because a push to an app without it changes live data.
11. Update the starter `AGENTS.md`: accounts and records made on preview do not exist on live.

## Build gate
`pnpm gate && pnpm docs:gen && pnpm docs:build`

## Test plan
- Podman: push a migration that deletes a field. Live still has the field and its data; after promote it does not, and the backup contains it.
- Podman: promote a migration that throws. Live serves the old site with its old data, and the promotion is failed.
- Podman: kill the container after the marker is written, after PocketBase starts, and after the site swap but before the marker is removed. After each restart, live has the old site, backend and data.
- Podman: cancel a promote after live PocketBase has stopped, and again while the new backend starts. Live returns to the old site, backend and data both times.
- Podman: roll back across a migration. This checks that PocketBase starts when an applied migration file is absent. If it does not start, keep the applied files in the backend directory used for the rollback.
- Podman: copy live to preview, then change a preview record and check that live is untouched.
- Podman: upgrade a 1.x app that has users, records and uploaded files; compare every record on live.
- Manual: upgrade `hello`, then `blockfall`, then `notes`, after copying the `notes` data aside. Record memory use before and after.

## Commit
`feat!: give preview and live their own PocketBase data`

## Rollback
Before any app is upgraded, revert the commit. An upgraded app has real live data in the unchanged `pb_data` directory, so recreating it on 1.2.0 returns it to shared data and loses only preview changes. Keep the 1.2.0 image until all apps are confirmed good.
