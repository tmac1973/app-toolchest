# Phase 13 — Packaging, install docs and reference-app acceptance runs

**Depends on:** 01–12 · **Enables:** MVP release

## Goal
A clean, documented install on a rootless Podman host, systemd user units for the manager and host Caddy, and the two acceptance runs from the overview: Claude Code builds a browser game and a PocketBase SPA with login through MCP only, promotes both, and nobody uses a container terminal.

## Files touched
- `deploy/systemd/app-toolchest.service` — user unit: `ExecStart=%h/.local/share/app-toolchest/bin/toolchest-manager` (wrapper running `node packages/manager/dist/index.js` from the install dir), `Requires=podman.socket`, `After=podman.socket app-toolchest-caddy.service`, `Restart=on-failure`.
- `deploy/systemd/app-toolchest-caddy.service` — user unit running `caddy run --config <install>/deploy/Caddyfile.host --adapter caddyfile --resume` so runtime routes survive Caddy restarts; manager `syncAll` on start covers the rest.
- `scripts/install.sh` — checks prerequisites (Linux, Node 26, `podman info` rootless, `git`, `caddy` on PATH), runs `systemctl --user enable --now podman.socket`, `pnpm install --frozen-lockfile && pnpm build`, builds the template image, writes the `bin/toolchest-manager` wrapper script (`#!/bin/sh` + `exec node <installDir>/packages/manager/dist/index.js`, mode 0755), copies units to `~/.config/systemd/user/`, `systemctl --user daemon-reload`, enables both units, `loginctl enable-linger $USER` (prints the command if not permitted), prints `http://localhost:8080/setup`.
- `scripts/uninstall.sh` — disables units; leaves `<dataDir>` unless `--purge`.
- `docs/install.md`, `docs/connect-harness.md` (Claude Code command, generic MCP client settings, OAuth steps), `docs/architecture.md` (diagram + components), `docs/lan-access.md` (`lanHost` config, firewall note, statement that LAN mode is HTTP and untested for public internet).
- `acceptance/game.md` and `acceptance/spa.md` — the exact prompts given to Claude Code, the checklist, and the recorded results (tool calls used, any `app_exec` calls with reason, screenshots of live URLs).
- `acceptance/check-audit.ts` — reads `audit_log` for an app and reports: any terminal sessions (must be 0), any `app_exec` calls (listed for review against the "typed tool existed" rule).
- `README.md` — what it is, quick start, link to docs, AGPL-3.0 notice.

## Steps
1. Write units and install/uninstall scripts; test them on the dev machine from a fresh clone into a temp install dir with a temp `dataDir`.
2. Write docs.
3. Acceptance run 1 (game): fresh `dataDir`; connect Claude Code with only the "create apps" grant; prompt: "Create an app called `blockfall` with App Toolchest and build a small playable falling-blocks browser game with keyboard controls and a score. Check it with screenshots, then promote it to live." Record results in `acceptance/game.md`.
4. Acceptance run 2 (SPA): same connection; prompt: "Create an app called `notes` with App Toolchest: a notes SPA where users sign up and log in with PocketBase and can only see their own notes. Use migrations. Verify login and note creation with preview screenshots, then promote it." Record results in `acceptance/spa.md`.
5. Check that every tool name in `templates/web-pocketbase/starter/AGENTS.md` exists in the MCP `tools/list` output, and every tool in that list that the agent should use is mentioned.
6. Run `acceptance/check-audit.ts` for both apps. Any `app_exec` that duplicated a typed tool, or a missing tool the agent needed, becomes a fix in this phase (tool or `AGENTS.md` change) followed by a re-run.
7. Isolation check: create a second connection granted only `notes`; confirm `blockfall` tools and git return Forbidden/401.

## Build gate
- `pnpm gate`
- `bash scripts/install.sh` succeeds on the dev machine with a temp install dir; `systemctl --user status app-toolchest app-toolchest-caddy` both active.

## Test plan
- Both acceptance checklists pass: live URLs serve the promoted apps; game is playable; SPA sign-up/login works and user A cannot see user B's notes; each promote has a backup; `check-audit` reports 0 terminal sessions and no avoidable `exec` calls.
- Reboot test: after reboot (linger enabled) both units start, apps come back, live URLs work.
- Uninstall without `--purge` keeps data; reinstall picks it up.

## Commit
`chore: packaging, install docs and mvp acceptance runs`

## Rollback
Run `scripts/uninstall.sh` and revert the commit. App data in `<dataDir>` is untouched unless `--purge` was used.
