# Phase 10 — Export a Standalone Bundle

**Depends on:** 06, 07, 08 · **Enables:** running a finished app without App Toolchest

## Goal
The owner downloads one archive that runs the live version of an app on any machine with Podman or Docker.

## Files touched
- `packages/manager/src/apps/export.ts` (new) — the export job.
- `packages/manager/src/runtime/types.ts`, `runtime/podman/podman-runtime.ts` — `saveImage(ref, file)`.
- `packages/manager/src/db/schema.ts` — job type `export`; no SQL migration.
- `packages/manager/src/http/routes/exports.ts` (new), `routes/apps.tsx`, `ui/pages/app-detail.tsx`.
- `templates/*/export/Containerfile`, `compose.yaml`, `README.md` (new).
- `packages/manager/src/apps/export.podman.test.ts` (new), `docs/export.md` (new), `docs/.vitepress/config.mts`.

## Steps
1. "Export" on the app page is enabled when the app has a live commit. It has one checkbox, "Include live data", off by default. Export is in the web UI only.
2. The job checks out the live commit into a temporary build context and adds the template's `export/Containerfile`. Building happens in a Node stage; the final image contains only what runs:
   - `static`: Caddy and `dist/`.
   - `web-pocketbase`: PocketBase with `dist/` as its public directory, migrations and hooks, and `--automigrate=false`.
   - `node-sqlite`: Node, `server/`, `migrations/`, production dependencies, and `dist/` as `PUBLIC_DIR`.
   Each image runs as a non-root user, listens on 8080 and keeps data in the volume `/data`.
3. Start the image with an empty data volume on a free loopback port and require 200 from `/`, and from `/api/health` where there is a backend, within 60 seconds. Remove the container and volume. A failure ends the job with the container log.
4. Save the image as a docker-archive. Pack `<app>-<short sha>.tar.gz` with `image.tar`, `compose.yaml`, `README.md` and `export.json` (app, commit, template, architecture, date).
5. With data included, take a fresh live backup and unpack it as `data/`, which `compose.yaml` then mounts. For PocketBase, delete App Toolchest's own superuser from that copy with `pocketbase superuser delete`, and leave out `backups/`. In the copy, also clear the SMTP and S3 passwords in PocketBase's settings and generate new auth token secrets, so exported sessions and reset links are invalid.
6. The README covers loading the image, starting it, changing the port, creating a PocketBase superuser, backing up `/data`, putting HTTPS in front, and the CPU architecture. When data is included, the README and the export form warn that the bundle holds user records and password hashes, and for `node-sqlite` any secret the app itself stored.
7. Before finishing, scan the unpacked bundle, including image layers, for the app's agent token, git token prefix and superuser password. A match fails the job.
8. Store the archive in `<dataDir>/exports/<app>/` with mode 0600, keep only the newest one per app, and remove it with the app. The download route needs the owner's session and streams the file.
9. Always remove the temporary image and directories, also after failure or cancellation.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Podman, for each template: export, remove the local image, load it from the bundle, start it with only the bundle's files, and load the page.
- Podman: export PocketBase with data; a normal user can sign in, and App Toolchest's superuser does not exist.
- Podman: an image that fails its start check produces no archive.
- Unit: the secret scan finds a planted token inside a compressed layer.
- Manual: run a `blockfall` bundle with Docker on another machine.

## Commit
`feat: export an app as a standalone image and Compose bundle`

## Rollback
Revert the commit and delete `<dataDir>/exports`. Bundles that were already downloaded are independent.
