# Phase 06 — Docs and Two-Device Verification

**Depends on:** 04, 05

## Goal
People can choose a mode and set it up, and it is proven on real devices.

## Files touched
- `docs/{network,configuration,install,getting-started,trust-model,architecture}.md`, `README.md`, `docs/index.md`
- `acceptance/port-mode.md` (new)

## Steps
1. `network.md` starts with the choice: subdomains if you can add a wildcard record, ports if you can't. Then port mode from install to first app, with the three kinds of host and DHCP reservations.
2. `trust-model.md` states the cookie limits from the overview plainly.
3. Remove "needs a DNS entry" wording where it is no longer true.
4. Run the acceptance list below and record the results.

## Acceptance
For a router DNS name, an mDNS name and an IP address:
- A second Linux computer, Windows or macOS, an Android phone and an iPhone: trust the certificate, open the manager, a preview and a live site. Note which names each resolves.
- Chrome, Firefox and Safari.
- An edit reloads in the preview.
- Claude Code on another machine signs in, pushes, takes a screenshot and publishes.
- haruspex desktop and a `haruspex-server` container deploy.
- Reboot the server: everything comes back.

## Build gate
`pnpm gate && pnpm docs:build`

## Commit
`docs: network mode without DNS changes`
