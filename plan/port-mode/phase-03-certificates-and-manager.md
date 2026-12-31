# Phase 03 — Certificates, Screenshots and the Manager

**Depends on:** 02 · **Enables:** 04

## Goal
Certificates, screenshots and the manager's own protections work with an IP address, an mDNS name or a plain name.

## Files touched
- `packages/manager/src/routing/caddyfile.ts`
- `packages/manager/src/tls/{served,files,watch}.ts`
- `packages/manager/src/browser/network.ts`, `browser/url.ts`
- `packages/manager/src/http/middleware/session.ts`, `ui/pages/certificate.tsx`
- `certificate-sources.podman.test.ts`

## Steps
1. The port-mode Caddyfile has one site, `https://<host>:<httpsPort>`, no wildcard, and `default_sni <host>`: clients send no SNI to an IP address. The HTTP port redirects `<host>` and `localhost` and serves `/ca.crt`.
2. `servedCertificate` connects with the host as server name, and none for an IP. It checks the certificate of an app port.
3. With `tls = "files"`, check an IP with `X509Certificate.checkIP` against an IP SAN, and don't ask for a wildcard.
4. Screenshots: for a name, map it to `127.0.0.1` as today. For an IP, add no resolver rule and connect to the address itself, so that Caddy picks the certificate for it. Keep pinning the intermediate's key. `allowedHosts` already compares host and port.
5. Apps are now same-site with the manager, so `SameSite` does not separate them. On unsafe methods, also require `Origin` (when sent) to be the manager's own, outside `/git/`, `/mcp` and the OAuth token and registration endpoints. This covers the pre-login forms, where an app can plant the CSRF cookie.
6. The manager checks once a minute that `<host>` still leads to this machine (a changed IP, a renamed mDNS host) and warns on its home page, where certificate warnings already show.

## Build gate
`pnpm gate`

## Test plan
- Podman, for an IP and for a name: manager, preview and live verify with only the authority trusted; screenshots work, also after the intermediate is replaced; supplied certificate files are accepted and rejected correctly.
- A form posted from an app's origin to `/login` and `/setup` is refused.
- The home page warning appears when the host stops leading here.

## Commit
`feat(manager): certificates and screenshots for port mode`
