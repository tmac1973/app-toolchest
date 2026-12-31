---
layout: home

hero:
  name: App Toolchest
  text: Web apps your coding agent can build and ship on its own
  tagline: A self-hosted home for small web apps. Your agent creates them, pushes code, checks the result in a real browser and promotes to a live URL, all through MCP and git.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: Run it for your network
      link: /network
    - theme: alt
      text: MCP tools
      link: /reference/mcp-tools
    - theme: alt
      text: GitHub
      link: https://github.com/tmac1973/app-toolchest

features:
  - title: Your harness, your machine
    details: Runs on your own Linux box with rootless Podman. Claude Code or any MCP client connects over OAuth, and each connection only sees the apps you grant it.
  - title: Push to preview, promote to live
    details: Every push to main updates a preview URL in seconds. Promote backs up the data, builds, and switches live only if the build passes. Rollback is one call.
  - title: The agent can see its work
    details: Headless Chromium screenshots with clicks and key presses, console errors, logs from every process, and the PocketBase schema and records, all as typed tools.
  - title: Opinionated templates
    details: Vite + TypeScript with PocketBase for auth and data, with a Node server and SQLite, or with no backend at all. Caddy serves the live build, and schema changes go through migrations in git.
---

## Two ways to run it

- **[On your own computer](./getting-started).** Everything is at `localhost`, and nobody else can reach it. One command installs it.
- **[On a machine for your network](./network).** A server at home or in the office, with HTTPS. Everyone there can open the apps, and coding agents connect from any computer. Add one DNS entry to give each app a name, or none to give each app a port.

You can start on your own computer and switch later.

## How it works

You install App Toolchest once. From then on you talk to your coding agent, not to containers:

> Create an app called `notes` with App Toolchest: a notes SPA where users sign up and log in with PocketBase and can only see their own notes. Use migrations. Verify login and note creation with preview screenshots, then promote it.

The agent calls `apps_create`, clones the app's repository, writes the code and a migration, and pushes. It waits for `app_sync_status` to report the push as synced, then logs in as two test users with `preview_screenshot` to check that each sees only their own notes. When everything works it calls `app_promote`, waits for the job to finish, and the app is live at `http://notes.localhost:8080`.

Every call is recorded. `pnpm check-audit notes` shows what the agent did, and the web terminal and `app_exec` exist only as escape hatches.

App Toolchest is free software under the GNU AGPL v3.0.
