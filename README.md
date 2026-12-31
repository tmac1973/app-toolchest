# App Toolchest

[![CI](https://github.com/tmac1973/app-toolchest/actions/workflows/ci.yml/badge.svg)](https://github.com/tmac1973/app-toolchest/actions/workflows/ci.yml)
[![Docs](https://github.com/tmac1973/app-toolchest/actions/workflows/docs.yml/badge.svg)](https://tmac1973.github.io/app-toolchest/)

App Toolchest is a self-hosted home for small web apps that your AI coding agent builds. You run it on your own Linux machine. Your agent (Claude Code, or any MCP client) creates an app, clones it, pushes code, checks the preview in a real headless browser and promotes it to a live URL, all through MCP tools and plain `git push`. Each app runs in its own rootless Podman container, so you never have to set up or babysit a dev environment.

It comes with three opinionated templates. All use **Vite + TypeScript** on the front and **Caddy** to serve the live build. `web-pocketbase` adds **PocketBase** for auth and data; `node-sqlite` has a small Node server of your own with a SQLite database; `static` has no backend, for games and tools.

## What you get

- **A manager UI** at `http://localhost:8080` to create, start, stop and delete apps, promote and roll back, take and restore backups, and manage who can connect.
- **An MCP server** with OAuth 2.1 and per-app grants. A connection only sees the apps you approve.
- **A git remote per app.** Every push to `main` updates the app's preview at `http://<app>-preview.localhost:8080`. You can also [bring a project you already have](docs/import-a-project.md), with its history.
- **Preview and live.** `app_promote` backs up the data, builds the commit and switches `http://<app>.localhost:8080` only if the build passes. `app_rollback` puts the previous build back.
- **Apps you can take with you.** [Export the live version](docs/export.md) as a container image with a Compose file, and run it on any machine with Docker or Podman.
- **Tools that let the agent see its work:** screenshots and console errors from headless Chromium, logs from every process, PocketBase schema and records.
- **An escape hatch** (a web terminal and `app_exec`) for the rare case the typed tools don't cover. Both are audited, and you can switch them off.

## Quick start

You need Linux with systemd, Node.js 26, pnpm, rootless Podman 4.9+ and git. The installer downloads a pinned Caddy itself. Debian 13, Ubuntu 24.04+, Fedora and Rocky Linux 9+ are tested; [Installing](docs/install.md#what-you-need) has the package commands for each, and `scripts/check-deps.sh` tells you what's missing.

There are two ways to run it:

| On your own computer | On a machine for your network |
| --- | --- |
| Only you use it, at `http://localhost:8080`. Nothing to prepare. | Everyone on your network can use it over HTTPS, and coding agents connect from any computer. Works with or without a DNS entry of your own. |
| Continue here. | See [Running it for your network](docs/network.md). |

```bash
git clone https://github.com/tmac1973/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh
```

Open <http://localhost:8080/setup>, create the admin account, then connect Claude Code:

```bash
claude mcp add -s user --transport http toolchest http://localhost:8080/mcp
```

In Claude Code, run `/mcp`, authenticate **toolchest**, approve the connection in the browser, and ask for an app:

> Create an app called `blockfall` with App Toolchest and build a small falling-blocks browser game with keyboard controls and a score. Check it with screenshots, then promote it to live.

## Docs

The full documentation is at **<https://tmac1973.github.io/app-toolchest/>**. The same pages live in [`docs/`](docs/):

- [Getting started](docs/getting-started.md): from nothing to a first app
- [Installing](docs/install.md): prerequisites, configuration, updates, uninstall
- [Connecting a coding harness](docs/connect-harness.md): Claude Code, other MCP clients, grants, auditing
- [Running it for your network](docs/network.md): names or ports, certificates, and opening apps on other devices over HTTPS
- [Configuration](docs/configuration.md): every setting
- [Trust model](docs/trust-model.md): what a connected agent can do, and what the container does and does not protect
- The templates [web-pocketbase](docs/templates/web-pocketbase.md), [static](docs/templates/static.md) and [node-sqlite](docs/templates/node-sqlite.md): what's in an app
- [MCP tools](docs/reference/mcp-tools.md): every tool, generated from the server
- [Architecture](docs/architecture.md): how the pieces fit together
- [Development](docs/development.md): tests, CI, and how the docs are kept current
- [Acceptance runs](acceptance/): the end-to-end checks the MVP is held to

## Development

```bash
pnpm install
pnpm gate      # typecheck, lint, unit tests, build, Podman integration tests
```

The integration tests need rootless Podman, Caddy 2.7+ (`scripts/fetch-caddy.sh ~/.local/bin` gets the pinned one) and git, and build the template image on first run. See [Development](docs/development.md) for the details, CI, and the rule that docs change together with the code.

## License

App Toolchest is free software, licensed under the [GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network service for others, the AGPL requires you to offer them its source.
