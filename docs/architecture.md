# Architecture

App Toolchest has four moving parts: a manager, a host Caddy, one container per app, and a small agent inside each container. Your coding harness talks only to the manager, over MCP and git.

```
 ┌──────────────── host (your machine, rootless) ─────────────────────────────────┐
 │                                                                                │
 │  coding harness ──MCP (OAuth)──┐        browser ──────────────┐                │
 │  local git clone ──git push────┤                              │                │
 │                                ▼                              ▼                │
 │                    ┌────────────────────┐        ┌──────────────────────────┐  │
 │                    │ host Caddy :8080   │──────▶ │ manager 127.0.0.1:7700   │  │
 │                    │ localhost → manager│        │  web UI (htmx)           │  │
 │                    │ app.localhost      │        │  MCP server + OAuth 2.1  │  │
 │                    │ app-preview.localhost       │  git smart HTTP server   │  │
 │                    └─────────┬──────────┘        │  SQLite (state, audit)   │  │
 │                              │                   │  headless Chromium       │  │
 │                              │                   └──────┬────────┬──────────┘  │
 │               preview/live ports                Podman API     agent API       │
 │                              ▼                          ▼        ▼             │
 │   ┌─────────────── app container (tc-app-<name>) ─────────────────────────┐    │
 │   │ tini → agent :7070 (control API, logs, jobs)                          │    │
 │   │        ├─ Vite dev server :5173  ── preview (from /app/src)           │    │
 │   │        ├─ PocketBase :8090 ── preview data, code from /app/src        │    │
 │   │        ├─ PocketBase :8091 ── live data, code of the live release     │    │
 │   │        └─ Caddy :8080 ── live (static build in /app/live + /api → PB) │    │
 │   └───────────────────────────────────────────────────────────────────────┘    │
 └────────────────────────────────────────────────────────────────────────────────┘
```

## Manager

`packages/manager`. A single Node.js process that owns all state:

- **Web UI.** Server-rendered pages with htmx: create, start, stop and delete apps; promote and roll back; backups and restore; git tokens; MCP connections and their grants; live logs; and a web terminal as a last resort.
- **MCP server.** Stateless Streamable HTTP at `/mcp`, guarded by OAuth 2.1 (PKCE, dynamic client registration). Each connection has grants: "create apps" and a list of apps. Tools that take an app check the grant first. Every tool call is written to the audit log.
- **Git server.** Smart HTTP at `/git/<app>.git`, with per-app tokens. A push to `main` triggers a sync of the preview. A repository starts with the template's starter code, or [empty](./import-a-project) for an existing project.
- **Jobs.** Create, promote, rollback, backup, restore, export, process restarts and `app_exec` run as jobs with a row in SQLite, so a client can start one and poll it from later requests. Promote, rollback, backup, restore and export take turns per app, and at most five may wait. After a restart, unfinished jobs are marked failed, an interrupted promote is recorded as whatever the app really serves, and a half-created app is removed.
- **Releases.** Promote backs up the app's data if it has any, builds the commit (`npm run build`) in a separate directory, and only switches live if the build passes and the live backend starts with the new code. The newest five builds are kept for rollback.
- **Headless browser.** Playwright Chromium for `preview_screenshot` and `preview_console`. Pages may only navigate within the app's own preview and live hosts.
- **SQLite.** Apps, ports, tokens, OAuth clients and grants, promotions, backups, jobs and the audit log, through Drizzle.
- **Upgrades.** An app moves to a newer template version only when the owner asks for it in the web UI. The upgrade job stops the container, copies the app's files, renames the old container to `tc-old-<app>` and creates a new one with the same ports, directories and secrets. Once the new one is healthy, its version is stored and the old container and the copy are removed. Any failure before that point puts both back.
- **Exports.** An [export](./export) builds the live commit in a container of the app's template image, puts the result into a small image from the template's `export/` directory, starts that once to check it, and packs it with a Compose file and a README. The app's own container isn't involved, apart from the backup when data is included. Bundles are in `<dataDir>/exports/<app>/`, one per app.
- **Reconcile.** On start, interrupted upgrades are finished if the new version was already stored and undone otherwise. Then containers that should run are started and Caddy's routes are re-synced, so a reboot or a Caddy restart heals itself. Last, running apps whose container was made for another public port get a new one with the same image and settings. The old container waits as `tc-moved-<app>` until the new one is healthy. If the manager stops in between, the next start puts it back and tries again.

The manager talks to Podman through its REST API socket (`$XDG_RUNTIME_DIR/podman/podman.sock`) and to Caddy through its admin API.

Every address the manager hands out or answers on, from an app's URL to the OAuth issuer, comes from `addressesOf()` in `src/addresses.ts`. A unit test fails if other code builds one from the config.

## Host Caddy

One Caddy for the whole host, started from a generated Caddyfile and changed at runtime through the admin API. It routes `localhost` to the manager and `<app>.localhost` / `<app>-preview.localhost` to each app's live and preview ports. By default it listens on loopback only.

In [network mode](./network) it listens on every interface and serves `<host>`, `<app>.<host>` and `<app>-preview.<host>` over HTTPS. With `tls = "files"` it serves the owner's certificate, which the manager has it reload when the files change. With `tls = "proxy"` it speaks plain HTTP to the owner's proxy, and every route, app routes included, matches only requests from `trustedProxies`. In every mode Caddy tells the manager who sent a request in `X-Toolchest-Client-IP`, replacing anything the client put there. By default, its internal issuer signs two certificates, one for the host and one for `*.<host>`, and app routes use the second, so creating an app needs no new certificate. The HTTP port only redirects and serves the authority's certificate. The headless browser resolves these names to loopback itself and accepts certificates by the key of the authority's current intermediate, which it reads from a verified handshake before each use.

With `appAddresses = "port"` there is one certificate, for the host, and apps have no routes. Each gets two Caddy servers of its own, one per public port, which take the sign-in cookies out of requests and answers. Caddy doesn't save that configuration: it would fail to start from it while another program held one of the ports. Instead the manager checks every few seconds that the servers are there and puts them back.

## App containers

Built from a [template](./templates/authoring), which declares its backend, processes and directories. Nothing else in the manager assumes a particular stack, except the `pb_*` and `db_query` tools and the PocketBase superuser it creates for apps on that backend. There are three templates. All have Vite + TypeScript on the front and Caddy for the live site; `web-pocketbase` adds PocketBase for auth and data, `node-sqlite` a Node server of the app's own with SQLite, and `static` has no backend. Each container gets three host ports on `127.0.0.1` (preview, live, agent) from the configured range, and bind mounts for the directories the template declares (source, live build, build cache and, with a backend, its data for preview and for live) under `<dataDir>/apps/<name>/`.

## Agent

`packages/agent`, bundled into the image as one file. It supervises Vite, Caddy and the backend's processes, keeps a ring buffer of their logs, and runs jobs (sync, build, activate, backup, restore) one at a time. Up to 20 more can wait, and a job can be cancelled until the moment it switches the live release. The agent is part of the image, so an app keeps the agent it was created with; `features` in its status tells the manager what that agent supports. The manager calls it on its loopback port with a per-app token. The agent never talks to the outside.

What differs between backends sits in a driver (`packages/agent/src/backends/`): which processes to run, what to do after a sync, how to go live, and how to back up and restore. The agent picks it from the `template.json` in the image. Its status says `ready` once every process that should run is running and the driver can serve requests. The manager calls an app healthy when the agent is ready with no job in progress, the preview answers, and so does `/_toolchest/health` on the live port. Images from before 1.2.0 have neither, so for them it checks each process and PocketBase's own health route.

### Going live

Each release has two parts under `/app/live`: the static site in `releases/<sha>`, and the backend's code (for PocketBase, migrations and hooks; for a Node server, its code, migrations and installed packages) in `backend/<sha>`, where Caddy can't serve it. `current` points at the live site, and the live backend always runs the code that belongs to it.

A promote has to change three things together: site, backend code and data. The agent does it in one job (`backends/live-swap.ts`):

1. Stop the live backend and copy its data to `data-rollback`.
2. Write the marker `.activating` with the old and the new commit.
3. Start the backend with the new code, which applies migrations, and wait until it is healthy.
4. Move `current`, then remove the marker and the copy.

If anything fails or is cancelled before the marker is gone, the agent restores the copy, moves `current` back and starts the old code. If the container dies, the agent finds the marker when it boots and does the same. Until then its status reports the old commit as live. A rollback only swaps the code, so it needs neither marker nor copy. A restore on `node-sqlite` uses the same sequence with the backup's data. Without a backend, going live is just moving `current`.

## The edit loop

1. The harness calls `app_connect` and clones the app's repo with an app-scoped token.
2. It edits locally and pushes to `main`.
3. The manager's post-receive step tells the agent to sync: check out the commit into `/app/src`, run `npm ci` if the lockfile or the packages in `package.json` changed, and restart the preview's PocketBase if migrations or hooks changed (PocketBase applies new migrations as it starts). Vite hot-reloads the rest.
4. The harness polls `app_sync_status`, then looks with `preview_screenshot` and `preview_console`.
5. `app_promote` starts a job that builds and publishes to the live URL; the harness polls `job_status`.

## Packages

| Path | What |
| --- | --- |
| `packages/shared` | Zod schemas for the agent API and `template.json`, app name rules |
| `packages/manager` | the manager |
| `packages/agent` | the in-container agent |
| `templates/<id>` | each template's manifest, image (`image/`) and starter repo (`starter/`, including `AGENTS.md`) |
| `deploy/` | the host Caddyfile and systemd unit templates |
| `scripts/` | install and uninstall |
| `acceptance/` | the MVP acceptance runs and `check-audit.ts` |
