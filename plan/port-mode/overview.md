# Port mode — Project Overview

Network mode that needs no DNS changes. This project is mostly App Toolchest, with a small part in haruspex (phase 05).

## Problem

Network mode tells apps apart by host name, so it needs a wildcard DNS record. That is easy on a router you control (OpenWrt, Pi-hole) and impossible on many others. People who can't add one can't use App Toolchest with `haruspex-server` on their LAN.

## Goals

- A second way to address apps in network mode: one host, and a port for each app's live and preview.
- The host can be a name the router already gives the machine, its mDNS name, or its IP address.
- The installer finds which of those work and picks one.
- Wildcard (subdomain) addressing stays, unchanged, and stays the default.
- Apps never receive or set the sign-in cookies of App Toolchest or haruspex-server.
- haruspex, on the desktop or in a container, works with a port-mode App Toolchest.

## Non-goals

- Port mode behind a reverse proxy (`tls = "proxy"`). The owner would have to forward a port range.
- Port mode on `localhost`. `*.localhost` already works there.
- IPv6 addresses as the host. Names that resolve to IPv6 are fine.
- Serving under several host names at once.
- Path-based addressing (`host/app/`).
- Isolating apps from each other. See the limits below.

## Addresses

| What | Subdomain mode | Port mode |
| --- | --- | --- |
| Manager, git, MCP | `https://host:8443` | `https://host:8443` |
| Live site of `shop` | `https://shop.host:8443` | `https://host:9000` |
| Preview of `shop` | `https://shop-preview.host:8443` | `https://host:9001` |

## Config

| Key | Env | Default | Meaning |
| --- | --- | --- | --- |
| `appAddresses` | `TC_APP_ADDRESSES` | `subdomain` | `subdomain` or `port` |
| `appPortRange` | `TC_APP_PORT_RANGE` | `9000-9999` | Public HTTPS ports for apps, port mode only |

`appAddresses = "port"` needs `networkHost`, and `tls` of `internal` or `files`. In port mode `networkHost` may also be an IPv4 address, a `.local` name or a single label.

## Choosing the host

`install.sh --network auto --ports` tries, in this order, and takes the first that leads to this machine:

1. The name in the router's DNS. Ask the DNS server itself, not the system resolver, which answers for its own host name.
2. The mDNS name **Avahi actually publishes**. It can differ from `<hostname>.local` after a name conflict.
3. The IPv4 address of the default route's interface.

It prints what it chose, why, and the others with the command to use each. `--network HOST` overrides it. The choice is written to the config file and never re-detected silently, because changing it signs everyone out.

| Choice | Works for | Breaks when |
| --- | --- | --- |
| Router's DNS name | devices that use the router's DNS | a VPN or "secure DNS" bypasses the router |
| mDNS name | most desktops and phones | the client has no mDNS (many containers, some Android), or a conflict renames the host |
| IP address | everything | the address changes: needs a DHCP reservation |

## Cookies

Browsers don't separate cookies by port. Without protection, an app's backend would receive the sign-in cookies of anyone who opens it, when the app shares a host with the manager or with haruspex-server.

The host Caddy therefore, on every app port:

- removes cookies named `__Host-tc_*`, `__Secure-tc_*`, `tc_session`, `tc_csrf`, `__Host-haruspex_*` and `haruspex_*` from requests,
- removes `Set-Cookie` headers with those names from responses, **deferred**, so that WebSocket upgrade responses are covered.

Both were tested with Caddy 2.11.9 (below). Port routing never ships without this filter.

### Limits, to be documented

- A script in an app can't read or overwrite the `HttpOnly` sign-in cookies, but can plant one under the same name before someone signs in. A visitor could then be in another person's account without noticing.
- After sign-in, a script can shadow a cookie that lacks the `__Host-` prefix with one on a narrower path. Phase 05 adds the prefix to haruspex's cookies.
- A script can fill the host with large cookies until requests are refused.
- Apps share cookies with each other, and each app's preview with its live site. `localStorage` is separate per port.

**Port mode is for people who trust each other's apps.** The docs say so, and recommend subdomain mode wherever a wildcard record is possible.

## What a test established

A throwaway Caddy 2.11.9 on a bare IP and a `.local` name, with Chromium and curl, on one machine:

- HTTPS from the internal authority verifies on several ports, and listeners can be added and removed through the admin API.
- A port already taken is refused (HTTP 500 from `/load`) and the other listeners keep serving.
- The cookie filter holds for navigation, fetch, WebSocket upgrades and requests with two `Cookie` lines. A plain `reverse_proxy` header replacement missed `Set-Cookie` on the 101 response; a `headers` handler with `deferred: true` fixed it.
- The `.local` name used in the test resolved only through the machine's own resolver. Avahi published a different one. This is why phase 04 asks Avahi.

Not yet tested: a second device, Firefox and Safari, Vite live reload from a real container, haruspex in a container.

## Phases

1. [Config and addresses](phase-01-config-and-addresses.md)
2. [Ports, routing and the cookie filter](phase-02-ports-and-routing.md)
3. [Certificates, screenshots and the manager](phase-03-certificates-and-manager.md)
4. [Installer and host detection](phase-04-installer.md)
5. [haruspex](phase-05-haruspex.md)
6. [Docs and two-device verification](phase-06-docs-and-verification.md)

1 → 2 → 3 → 4 → 6. Phase 05 needs 02. Nothing is released before 04, so a half-built mode is never installable.

## Success criteria

- On a network with no DNS changes, a second computer and a phone open the manager, a preview and a live site, and an edit reloads in the preview.
- The same with a router DNS name, an mDNS name and an IP address.
- A `haruspex-server` container, on the same machine and on another, connects and deploys.
- An app that logs every header it receives never logs a sign-in cookie, and can't set one by any response.
- Switching between subdomain and port mode keeps apps, history and data.
- Existing installs behave exactly as before.
