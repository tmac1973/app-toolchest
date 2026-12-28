# Templates, Export and Haruspex Support — Project Overview

This is the App Toolchest half of a two-repo project. The haruspex half is `plan/app-toolchest-deploy/` in the haruspex repo.

## Problem

App Toolchest works well for one kind of project: a new Vite + PocketBase app, created empty and built by an agent with a patient MCP client. It does not suit much else yet. Creating and promoting an app hold one HTTP request open for up to 150 seconds and 10 minutes, so a client with a shorter limit (haruspex stops at 60 seconds) loses the result. A project that already has git history cannot be pushed. Every app gets PocketBase whether it needs a backend or not, and there is no way to take a finished app somewhere else.

Two weaknesses also affect the apps already running. Preview and live share one PocketBase database, so a pushed migration changes live data before anyone promotes it. And an existing app keeps the image it was created with, so fixes to the in-container agent never reach it.

## Goals

- Create and promote run as jobs. The tool returns at once with a job id, and the client polls for progress and the result.
- Jobs can be cancelled. A promote that times out is stopped, never goes live afterwards, and is recorded as failed.
- The job queue has a limit, and interrupted creates leave no orphaned files.
- An existing app can be moved to a newer template image without losing its code, data, URLs or grants.
- Preview and live have separate data. Promote backs up live data and then applies the migrations to it. The owner can copy live data to preview.
- A template declares its own processes, health check, data and backup method, and nothing outside the template assumes PocketBase.
- Two new templates: `static` (Vite only, no backend) and `node-sqlite` (Vite plus a small Node server using the built-in `node:sqlite`).
- `apps_create` accepts a template, and a client can list the templates.
- An app can be created with no starter commit, so a project with its own history can be pushed to it.
- An app can be exported as a bundle: a production image, a `compose.yaml` and a README.
- A docs page explains the trust model, and a setting turns off `app_exec` and the web terminal.
- CI tests a fresh install and uninstall, and the docs have an upgrade guide.

## Non-goals

- Running a project from its own Containerfile.
- Pushing exported images to a registry, or storing registry credentials.
- User accounts, roles or a second admin.
- HTTPS or public internet hosting for App Toolchest itself. LAN use stays plain HTTP.
- systemd unit hardening, and refreshing the old acceptance records.
- Moving data between templates, for example from PocketBase to SQLite.
- Converting an existing app to a different template.

## Users & primary flow

The user is the owner of one App Toolchest server, on their own computer or on their LAN. A coding agent does most of the work through MCP and git.

1. The client lists the templates and creates an app with one of them, with a starter project or empty.
2. The create call returns a job id. The client polls it until the app is ready.
3. The client connects the project folder to the app's git remote. For an empty app, the agent reads the template's rules and adapts the project before the first push.
4. Each push updates the preview, which uses its own data.
5. A promote starts a job. It backs up live data, builds the commit, applies migrations to live data, and switches the live site.
6. When the owner wants to run the app elsewhere, they export a bundle and start it with Compose.

## Constraints

- The stack stays as it is: pnpm workspace, TypeScript, Node.js 26, Hono, SQLite, rootless Podman, host Caddy.
- MCP is stateless Streamable HTTP. Jobs must be readable from a later, separate request.
- No single tool call may need more than about 45 seconds, which leaves a margin under the 60-second limit in haruspex.
- Existing apps on the owner's machine (`blockfall`, `notes`, `hello`) must survive every step. The data in `notes` is real.
- Exports must contain no secrets: no agent token, no git token, no PocketBase superuser password. Data is left out unless the owner asks for it.
- Running separate preview and live backends adds a process per app. An app measured about 40–50 MB of memory in use before the split, against a 1 GB limit.
- Haruspex needs only the job work to begin. That work ships first, and the later features must not break a haruspex release built against it.
- Docs, the generated tool reference and each template's `AGENTS.md` change in the same commit as the behaviour. `pnpm gate` passes before each commit, and each phase is its own pull request.

## Success criteria

- A client with a 60-second HTTP limit can create an app and promote it, and sees the real result of both.
- A promote cancelled or timed out during the build leaves the live site and its data unchanged, and the promotion list shows it as failed.
- A pushed migration that deletes a field changes preview data only. Live data changes at promote, after a backup exists.
- `notes` is upgraded to the new image and the split data layout with every existing record intact on the live site.
- A static app runs with no PocketBase process, and a client that can only use static apps is offered no PocketBase tools.
- A `node-sqlite` app keeps its live data across a push, a promote and a container restart, and its backup can be restored.
- A project with existing git history is pushed to a new app without a force push.
- An exported bundle of each template starts on a machine that has Podman or Docker and no App Toolchest, and serves the app. A search of the bundle finds none of the app's secrets.
- With exec turned off, `app_exec` and the web terminal both refuse, and the other tools still work.
- CI installs App Toolchest on a clean machine, reaches the first-run setup page, and uninstalls it.

## Decisions

- **Plan split** → Two linked plans, one in each repo. This one defines the MCP contract.
- **Order** → Haruspex first: jobs, then the haruspex dialog with the current template, then container upgrades and split data, then new templates, import and export.
- **Preview and live data** → Separate, with an action that copies live data to preview.
- **Importing an existing project** → An empty app with no starter commit. The coding agent adapts the project to the template's rules.
- **Export format** → A production image plus a Compose bundle. Data is optional and off by default.
- **Server location** → One server per haruspex install, local or on the LAN.
- **Agent autonomy** → Preview work is free; promote and rollback ask the user. Haruspex enforces this.
- **Remaining review findings** → Include the trust-model page, the exec/terminal setting, the install smoke test and the upgrade guide. Leave out systemd hardening and the acceptance records.
