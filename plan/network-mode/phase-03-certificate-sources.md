# Phase 03 — Your Own Certificate or Proxy

**Depends on:** 02 · **Enables:** the full network guide (05)

## Goal
An owner who has a certificate that devices already trust, or a reverse proxy that holds one, uses that instead of the built-in authority.

## Files touched
- `packages/manager/src/config.ts`: `tls` (`TC_TLS`: `internal`, `files` or `proxy`; default `internal`), `tlsCert` (`TC_TLS_CERT`), `tlsKey` (`TC_TLS_KEY`), `trustedProxies` (`TC_TRUSTED_PROXIES`).
- `packages/manager/src/tls/{files,watch,served}.ts` and test (new): check a certificate and its key.
- `packages/manager/src/routing/caddy.ts`, `addresses.ts`, `http/client-ip.ts`, `oauth/mount.ts`.
- `scripts/install.sh`, `install-helper.ts`.
- `packages/manager/src/certificate-sources.podman.test.ts` (new).
- `docs/{configuration,lan-access,trust-model,install}.md`.

## Steps
1. The new keys need `networkHost`. `files` needs both files, `proxy` needs `trustedProxies`, and any other combination is an error that names the key.
2. `files`: the installer checks that both can be read, that the key belongs to the certificate, that it is valid today, and that it covers `<host>` and `*.<host>`. Each failure names what is missing. Caddy loads the files directly.
3. The manager looks at both files once a minute. When they change, it runs the same check and then sends Caddy's own running config back to `/load` with `Cache-Control: must-revalidate`, which makes it read the files again. This goes through the queue in `CaddyAdmin` that route changes use, so no route added at the same time is lost. Loading the Caddyfile instead would drop the app routes, which exist only in the running config. A bad file leaves the old certificate in use and logs why.
4. The manager's home page warns from 14 days before a supplied certificate expires.
5. `proxy`: Caddy speaks plain HTTP on `caddyPort` and answers only requests that come from `trustedProxies`; everyone else gets 403. The manager puts this condition on every route it generates, apps included. A rule in the Caddyfile alone would come after the app routes, which are inserted first. Public addresses use port 443 unless `httpsPort` is set. There is no `/ca.crt` and no certificate page.
6. In every mode, Caddy passes the client's address to the manager in one header of its own, `X-Toolchest-Client-IP`, and removes any that a client sent. `client-ip.ts` and Express use it only from loopback. The route builder adds it, so app routes and the manager's behave alike. With a proxy, Caddy takes the address from `X-Forwarded-For` only when a trusted proxy sent it. The login limit then counts real clients instead of locking everybody out through the proxy's address.
7. With `files`, the headless browser accepts the supplied certificate by its public key's hash. With `proxy`, it loads the public address through the owner's proxy, with normal checks and no resolver rule.
8. The docs give complete examples for Caddy, nginx and Traefik as the proxy: wildcard host, WebSocket upgrade, no response buffering for MCP and logs, and no body limit for git pushes.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Unit: every combination of the keys; a certificate that is expired, lacks the wildcard, or has the wrong key; client addresses with no proxy, a trusted one, an untrusted one, and a forged header.
- Podman: `files` with a test authority, then replace the files and see the new certificate without a restart and with every app route still there, then a broken file that changes nothing. Apps created during a reload keep their routes.
- Podman: `proxy` with a second Caddy in front, including a git push of 50 MB, a job followed over MCP, and live reload. A direct request to the manager, a live site and a preview each gets 403.
- Ten wrong passwords from one client behind the proxy don't block another.

## Commit
`feat(manager): use your own certificate files or reverse proxy`

## Rollback
Set `tls` back to `internal`, run the installer, and revert the commit.
