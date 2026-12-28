# Phase 11 — Install Test and Upgrade Guide

**Depends on:** 02, 03, 04, 06, 10 · **Enables:** safe releases for other users

## Goal
CI proves that a clean machine can install, use and uninstall App Toolchest, and the docs explain how to update an installation and its apps.

## Files touched
- `.github/workflows/ci.yml` — new job `install`.
- `scripts/install-smoke.sh` (new).
- `scripts/install.sh`, `scripts/uninstall.sh` — only the faults this test finds.
- `docs/upgrading.md` (new), `docs/.vitepress/config.mts`, `docs/install.md`, `docs/development.md`.

## Steps
1. `install-smoke.sh` runs `scripts/install.sh`, waits for both user units, checks `/api/info` and the setup page through Caddy, restarts the units and checks again, then runs `scripts/uninstall.sh`. It checks that no unit, process or listening port remains and that the data directory is still there.
2. The CI job runs it on the same Ubuntu image as the Podman job, after `loginctl enable-linger` and with a working user session. If no systemd user session is available the job fails; it does not skip.
3. The script refuses to run when App Toolchest units already exist, so nobody runs it on a real installation by accident.
4. Write `docs/upgrading.md`: back up the data directory, pull, install dependencies, build, restart, check, then upgrade each app from its page. Include what the split-data upgrade changes, how the automatic fallback works, and how to return to the previous version.
5. After the first green run on `main`, ask the owner to add the new job to the required checks of the "Protect main" ruleset.

## Build gate
`pnpm gate && pnpm docs:build`, and the new `install` job passes on the pull request.

## Test plan
- The CI job passes. A temporary commit that breaks a unit file makes it fail; remove that commit before merging.
- Manual: follow `docs/upgrading.md` word for word on the maintainer's machine.

## Commit
`ci: test install and uninstall on a clean machine, and add an upgrade guide`

## Rollback
Remove the check from the ruleset if it was made required, then revert the commit.
