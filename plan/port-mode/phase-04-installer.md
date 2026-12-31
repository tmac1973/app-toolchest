# Phase 04 — Installer and Host Detection

**Depends on:** 03 · **Enables:** 06

## Goal
One command installs or switches to port mode on a network where nobody touches DNS.

## Files touched
- `scripts/install.sh`, `scripts/install-smoke.sh`, `scripts/check-deps.sh`
- `packages/manager/scripts/install-helper.ts`
- `packages/manager/src/host-detect.ts` and its test (new)

## Steps
1. `--ports` writes `appAddresses = "port"`; `--subdomains` switches back.
2. `--network auto` picks the host in the overview's order:
   - **Router DNS:** find the DHCP DNS server and search domains (`resolvectl`, else `/etc/resolv.conf`, skipping the `127.0.0.53` stub). Query `<hostname>.<domain>` there with `node:dns` `Resolver`. Accept it only if it returns one of this machine's LAN addresses.
   - **mDNS:** if Avahi runs, ask it for its published name (`GetHostNameFqdn` over D-Bus). Accept it if `avahi-resolve` gives a LAN address. Never build the name from `hostname`.
   - **IP:** the source address of the default route.
   With `auto` in subdomain mode, stop and explain that a name with a wildcard is needed.
3. Skip addresses of loopback, containers, VPNs and link-local interfaces.
4. Print the choice and the alternatives. For mDNS and IP, print the caveat from the overview. Warn if the published mDNS name has a number suffix: it may change again.
5. Ask before changing an existing address, since it signs everyone out and git remotes need the new one.
6. Print the firewall command for `httpsPort`, `caddyPort` and the app range (`ufw allow 9000:9999/tcp`, `--add-port=9000-9999/tcp`). `uninstall.sh` mentions the rules it can't remove.

## Build gate
`pnpm gate`, then `scripts/install-smoke.sh --network <IP> --ports` on a clean machine.

## Test plan
- Unit, with the DNS, Avahi and interface lookups injected: each step succeeding and failing, the stub resolver, several interfaces, a renamed mDNS host, and no network.
- CI: a third install job in port mode.

## Commit
`feat: install port mode and find a host name that works`
