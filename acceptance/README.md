# Acceptance runs

The MVP is done when a coding agent can build and ship real apps through App Toolchest's MCP tools alone, without anyone opening a container. Two runs check that:

- [game.md](game.md): a falling-blocks browser game (frontend only, keyboard input).
- [spa.md](spa.md): a notes SPA with PocketBase sign-up, login and per-user data.

## How to run them

1. Install with `scripts/install.sh` (see [docs/install.md](../docs/install.md)) and create the admin account.
2. Connect Claude Code with a **new** connection: on the consent page tick **Create apps** and no existing apps.
3. Start a fresh Claude Code session in an empty directory and paste the prompt from the run's file, word for word. Don't help the agent beyond answering questions it asks.
4. When it says it's done, work through the checklist in the run's file.
5. Run `pnpm check-audit blockfall notes` and paste the output into the results.
6. Fill in the results section: tool calls, any `app_exec` calls with the reason, screenshots of the live URL.

An `app_exec` call that a typed tool could have handled, or a tool the agent clearly needed and didn't have, is a finding. Fix it (a tool or an `AGENTS.md` change) and re-run.

## Isolation

After both runs, check that grants hold:

1. Add a second connection (for example `claude mcp add --transport http toolchest-notes http://localhost:8080/mcp` in another project) and approve it for **notes** only, without **Create apps**.
2. Ask it to call `app_status` for `blockfall`, and `apps_list`. The first must fail; the second must list only `notes`.
3. Ask it for `app_connect` on `notes`, then try `git ls-remote` with that token against `blockfall`'s URL (swap the app name in the URL). It must be refused.

The same checks run automatically in `packages/manager/src/mcp/mcp.podman.test.ts`.

## Reboot

Checked on 2026-12-01 after a full reboot of the dev machine (installed with `scripts/install.sh`, linger enabled). **Pass.**

- `podman.socket`, `app-toolchest-caddy` and `app-toolchest` were active 10 seconds after boot.
- The manager found the `blockfall`, `hello` and `notes` containers exited and started all three (`[manager] restarted apps: blockfall, hello, notes` in `journalctl --user -u app-toolchest -b`).
- Caddy's routes were back: the manager UI, both live sites (`blockfall` serves the game, `notes` answers `/api/health`) and all three previews returned 200. `hello` live returned 503 "Not promoted yet", as before the reboot.
- The `notes` data was intact: 1 user and 1 note, the same as before.
