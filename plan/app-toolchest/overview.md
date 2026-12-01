# App Toolchest — Project Overview

## Problem
AI coding harnesses (Claude Code and similar) can write a web app quickly, but the work around the code is still manual. Someone has to create a runtime, install a backend, configure a web server, wire up a database, run a preview, deploy, and look at logs when something breaks. Hosted AI builders (Lovable, Bolt, Replit Agent) solve this, but they lock the user into their own AI and their own hosting. Self-hosted PaaS tools (Coolify, Dokploy, CapRover) host apps well, but they are not designed for an agent to drive.

The person affected is a developer who already uses a desktop coding harness and wants to say "build me a game" or "build me a small app with logins" and get a running, hosted web app. They do not want to manage containers, web servers or databases by hand.

## Goals
- An open-source, self-hosted manager service that provisions app containers from **opinionated templates**.
- An **MCP server** (with OAuth) that lets the user's own harness create apps and drive the runtime of each app: build, preview, logs, database, backups, promote-to-live and rollback.
- A **git-centric edit model**. Each app's git repo lives on the host. The harness edits a local clone with its own native file tools and pushes. A push rebuilds the preview.
- A **headless browser** in the manager. The agent can screenshot the preview and read its console errors and failed requests.
- A **preview/live split** inside each app container. Preview is the Vite dev server on the latest push. Live is a built bundle of a promoted commit.
- **One MVP template**: Vite + TypeScript (no framework), PocketBase, Caddy and git, plus an agent guide (AGENTS.md, also exposed as an MCP resource).
- **Podman (rootless) first**, with the container runtime behind an interface so a Docker backend can be added later.
- The user never has to open a terminal inside a container. A web terminal exists only as an escape hatch.

## Non-goals
- Multi-user accounts, teams or per-user permissions.
- Multi-tenant hosting, public sign-up, quotas, billing, or strong sandboxing (gVisor/Firecracker).
- A Docker backend in the MVP. The runtime interface allows it, but the MVP does not implement or test it.
- Public-domain mode with automatic Let's Encrypt TLS as a tested MVP feature. It may exist as config, but the MVP is tested on local/LAN only.
- More than one template, or framework starter variants (React, Phaser, etc.). The agent adds frameworks with npm.
- Non-web apps (native, mobile, CLI, long-running workers that are not part of the web app).
- Built-in AI. The manager never calls an LLM. The user's harness is the only AI.
- Hosting git on an external forge (GitHub, Gitea). The host is the only git remote.
- Multi-host or clustered deployment.

## Users & primary flow
**User:** one owner who self-hosts the manager on their own machine or LAN server and uses a desktop coding harness with MCP support.

**Primary flow:**
1. The owner installs and starts the manager. First-run setup creates the single admin account.
2. The owner adds the manager's MCP URL to the harness. The harness starts OAuth. The owner logs into the manager and approves the connection on a consent screen. The screen lets them grant access to specific apps, or allow the harness to create new apps.
3. In the harness, the owner asks for an app. The agent calls `apps_create`. The manager provisions a container from the template, creates the git repo with the starter code, and starts preview.
4. The agent calls `app_connect`. It receives the git URL and a scoped push token, then clones the repo locally.
5. The agent edits code locally with its native tools, commits and pushes. The push triggers a preview rebuild/reload in the container.
6. The agent checks its work with `preview_screenshot`, `preview_console`, `app_logs` and `pb_*` tools. It fixes issues and pushes again.
7. For database changes, the agent writes PocketBase migration files in the repo and pushes. The manager applies them.
8. When the app is good, the agent (or owner) calls `app_promote`. The manager backs up PocketBase data, builds the promoted commit, and serves it as live.
9. If live breaks, `app_rollback` returns live to an earlier promoted commit, and the owner can restore a data backup from the UI.
10. The owner uses the manager UI to see apps, status, preview/live URLs, logs and backups, and to open the escape-hatch terminal if needed.

## Constraints
- **Container runtime:** rootless Podman on Linux is the MVP target and the development environment. The runtime sits behind an abstraction for a later Docker backend.
- **Single host, single owner.** Isolation is ordinary rootless-container isolation.
- **Networking:** a host-level Caddy routes `*.localhost` subdomains (and LAN hostnames) to the manager and to each app's preview and live endpoints.
- **MCP access is same-machine in the MVP:** the OAuth issuer is `http://localhost:8080`, and OAuth requires HTTPS for any non-localhost issuer, so the harness runs on the host. LAN access covers the manager UI and app URLs only.
- **MCP transport:** streamable HTTP, with OAuth 2.1 per the MCP authorization spec. One MCP endpoint per manager instance. Tool names use underscores (`app_connect`, `preview_screenshot`). Tools take an app name and are checked against the connection's per-app grants.
- **Git:** smart HTTP served by the manager at `/git/<app>.git`, authenticated with tokens. A push is the only way code enters an app.
- **Template stack:** Vite + TypeScript, PocketBase (schema as `pb_migrations` JS files in git), Caddy inside the container to serve live and proxy PocketBase, Node/npm and git.
- **Data safety:** PocketBase data lives in a per-app volume. It is backed up automatically before every promote and on demand.
- **License:** AGPL-3.0. All parts are open source.
- **Escape hatch:** an `app_exec` MCP tool and a web terminal exist. Typed tools must be the better path for normal work.

## Success criteria
- From a clean install on a rootless Podman host, the owner can install the manager, create the admin account, and connect Claude Code over MCP with OAuth.
- **Reference app 1:** Claude Code, driven only through MCP and its local clone, builds a small playable browser game, checks it with `preview_screenshot` and `preview_console`, and promotes it to live.
- **Reference app 2:** Claude Code builds a PocketBase-backed SPA with user sign-up/login and at least one user-owned collection. The schema is in git migrations. Claude Code promotes it to live.
- In both reference runs, nobody opens a terminal inside the container, and the agent never calls `app_exec` to do something a typed tool already does.
- A push updates preview without manual steps. Promote creates a data backup and serves the promoted build at the live URL. Rollback restores the previous live build.
- A connection granted access to app A cannot read, push to or run tools against app B.
- All code is published under AGPL-3.0.

## Decisions
- **Edit model** → Git-centric: host holds the remote, harness edits a local clone, MCP handles runtime.
- **Agent feedback** → Headless browser in the manager for screenshots and console errors.
- **Container runtime** → Podman first (rootless); Docker in scope later behind the same interface.
- **MVP scope** → One host, Caddy routing, one Vite + PocketBase + Caddy + git template, MCP tools for git/rollback, restart, logs, preview, PocketBase, exec.
- **Audience** → Single self-hoster; no multi-user or multi-tenant.
- **Host & access** → Local + LAN first with `*.localhost` subdomains; public domain + TLS is untested config.
- **Preview/live** → One container per app, two modes: Vite dev server for preview, built static bundle for live, shared PocketBase.
- **MCP scope** → One MCP endpoint with per-app grants chosen at OAuth consent; harness may create apps if granted.
- **Manager auth** → Local admin account created at first run; the same login gates OAuth consent.
- **Git access** → Smart HTTP via the manager with token auth; push triggers preview rebuild.
- **Clone flow** → Agent calls `app_connect` for git URL + scoped token and clones locally.
- **Template frontend** → Vite + TypeScript, no framework.
- **Data safety** → Automatic PocketBase backup before every promote, plus manual backup/restore.
- **DB schema** → PocketBase migrations (`pb_migrations`) in git; `pb_*` tools inspect; a push applies new migrations (PocketBase restarts and runs them).
- **Success test** → Two reference apps (game + PocketBase SPA with login), promoted to live, no container terminal use.
- **License** → AGPL-3.0.
