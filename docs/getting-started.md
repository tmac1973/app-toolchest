# Getting started

This page takes you from nothing to a first app built by your coding agent. It assumes a Linux machine where you can run rootless Podman.

## Where it runs

| On your own computer | On a machine for your network |
| --- | --- |
| Only you use it, at `http://localhost:8080`. | Everyone on your network can use it, at an address like `https://toolchest.home.arpa:8443`. |
| Nothing to prepare. Your coding agent runs on the same computer. | You trust a certificate, and either add a DNS entry or give each app a port. Coding agents connect from any computer. |
| Follow this page. | Follow [Running it for your network](./network), then come back for [step 3](#_3-connect-your-coding-agent), with your address instead of `localhost`. |

You can switch from the first to the second later, and keep your apps.

## 1. Install

The installer asks who App Toolchest is for. For this page, press Enter: only this computer.

Install the prerequisites (Node.js 26, pnpm, Podman, git, and a few libraries for headless Chromium). The installer downloads Caddy itself. [Installing](./install#what-you-need) has the commands for Debian, Ubuntu, Fedora and Rocky Linux, and `scripts/check-deps.sh` tells you what's still missing. Then:

```bash
git clone https://github.com/tmac1973/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh
```

The script builds everything, builds the template images and starts two systemd user units. See [Installing](./install) for the details and the options.

## 2. Create the admin account

Open <http://localhost:8080/setup> and pick a username and password. This is the only account. It owns every app and approves every agent connection.

## 3. Connect your coding agent

For Claude Code:

```bash
claude mcp add -s user --transport http toolchest http://localhost:8080/mcp
```

Start `claude`, run `/mcp`, choose **toolchest** and then **Authenticate**. Your browser opens a consent page. Tick **Create apps** and approve. Other MCP clients work the same way: see [Connecting a coding harness](./connect-harness).

## 4. Ask for an app

In a new, empty directory:

> Create an app called `blockfall` with App Toolchest and build a small playable falling-blocks browser game with keyboard controls and a score. Check it with screenshots, then promote it to live.

The agent picks a [template](./templates/static#when-to-choose-it) (you can name one), creates the app, clones it next to you, and works through the loop that the app's `AGENTS.md` describes. When it's done:

| URL | What |
| --- | --- |
| `http://blockfall-preview.localhost:8080` | the preview, updated on every push |
| `http://blockfall.localhost:8080` | the live site, updated on promote |
| `http://localhost:8080/apps/blockfall` | the app's page in the manager |

## 5. Look around the manager

The app's page in the manager shows the git history, promotions, backups (if the app has data) and live logs. From there you can promote or roll back by hand, restore a backup, create a personal git token to clone the app yourself, or open a terminal in the container if you really need one.

To see what an agent did to an app:

```bash
pnpm check-audit blockfall
```

## Next

- [Configuration](./configuration): ports, data directory, network mode.
- The templates [web-pocketbase](./templates/web-pocketbase), [static](./templates/static) and [node-sqlite](./templates/node-sqlite): what's in an app and how it runs.
- [Bringing an existing project](./import-a-project): push code you already have, with its history.
- [Exporting an app](./export): run a finished app on another machine, without App Toolchest.
- [MCP tools](./reference/mcp-tools): every tool the agent can call.
