# Phase 05 — Convert `lanHost`, Guide and CI

**Depends on:** 02, 03, 04 · **Enables:** phase 06 of the haruspex plan

## Goal
Network mode replaces plain HTTP network access. Existing installs move over by running the installer, the docs present both ways to run App Toolchest from the first page, and CI installs in network mode.

## Files touched
- `packages/manager/src/config.ts`, `addresses.ts`, `routing/caddy.ts`: remove `lanHost` and `appDomain`.
- `scripts/install.sh`, `scripts/uninstall.sh`, `install-helper.ts`: conversion.
- `scripts/install-smoke.sh`, `.github/workflows/ci.yml`: a network run.
- `docs/network.md` (new, replaces `docs/lan-access.md`), `docs/{index,getting-started,install,upgrading,configuration,connect-harness,trust-model,development}.md`, `README.md`, `docs/.vitepress/config.mts`.
- `CLAUDE.md`: the documentation table's page name.

## Steps
1. The conversion runs before anything calls `loadConfig()`, which would reject the old keys, and it works on the text of the config file so that comments stay. When the config has `lanHost`, the installer keeps a copy of the file, replaces the key with `networkHost`, and removes `appDomain` and a `publicUrl` that points at `localhost` or at the `lanHost` name. A `publicUrl` that points anywhere else means the owner already runs a proxy: the installer stops, changes nothing, and shows the `tls = "proxy"` settings to use. It says what changes: HTTPS, the new port and firewall rule, the certificate to trust, and signing in again. In a terminal it asks before it converts; without one it needs `--network HOST` and otherwise stops, having changed nothing.
2. Without `lanHost`, `appDomain = "localhost"` is removed without a question, because it is the default. Any other `appDomain` stops the installer with the same explanation. `TC_LAN_HOST` and `TC_APP_DOMAIN` in the environment or a unit override stop it too, and it names what to change, since it doesn't own them. `TC_PUBLIC_URL` and `publicUrl` stay valid in `localhost` mode and stop it only together with `lanHost` or `networkHost`. `uninstall.sh` reads the data directory without validating the other keys, so it still works with an old config.
3. If `lanHost` is an address or another name that `networkHost` refuses, the installer stops and explains what kind of name is needed. The running install is left alone.
4. The manager refuses to start with `lanHost` or `appDomain` and names the installer as the fix.
5. `docs/network.md` goes from choosing a name to a first app opened on a second device: DNS with a wildcard (dnsmasq, OpenWrt with a DHCP reservation, Pi-hole), the firewall, the three certificate sources, trusting the certificate on each system, port 443, and what everyone on the network can see. `lan-access` stays as a short page that links to it, so old links work.
6. `index.md`, `getting-started.md` and the README offer "on your own computer" and "on a machine for your network" side by side, before the install command.
7. The smoke test takes `--network HOST`. CI runs both variants in the `install` job, resolving the test name through `/etc/hosts`, and checks the manager and `/ca.crt`.
8. With the owner's go-ahead at that time, convert the install on `toolbox`. Back up its data directory first, then check its apps, a push from another computer and a phone.

## Build gate
`pnpm gate && pnpm docs:build`, and the `install` job passes on the pull request.

## Test plan
- Unit: conversion of a config with only `lanHost`, with other keys and comments, with a custom `publicUrl`, with an address, with `appDomain` as the default and as something else, and with each `TC_*` variable. Everything else in the file is unchanged.
- Uninstalling with an unconverted config works.
- Podman: an install with `lanHost` and an app with data, converted; the app, its history and its data are there.
- CI: both install variants.
- Manual: follow `docs/network.md` word for word on `toolbox`.

## Commit
`feat!: replace plain HTTP network access with HTTPS network mode`

## Rollback
Restore the saved config file and the data backup, check out the previous version, and run its installer, as `docs/upgrading.md` describes.
