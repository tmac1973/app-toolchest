# Phase 02 — Network Mode With Its Own Certificate Authority

**Depends on:** 01 · **Enables:** other certificate sources (03), remote clients (04), converting old settings (05)

## Goal
With one host name in the config, App Toolchest serves the manager, git, MCP and every app over HTTPS on the network. Its certificate comes from an authority that Caddy keeps in the data directory.

## Files touched
- `packages/manager/src/config.ts`, `config.test.ts`: `networkHost` (`TC_NETWORK_HOST`) and `httpsPort` (`TC_HTTPS_PORT`, 8443).
- `packages/manager/src/addresses.ts`: network addresses.
- `packages/manager/src/routing/{caddyfile,caddy}.ts`, `caddy.test.ts`: the network Caddyfile.
- `packages/manager/src/http/routes/certificate.tsx`, `ui/pages/certificate.tsx` (new): the certificate page.
- `packages/manager/src/apps/service.ts`, `packages/manager/src/runtime/`: recreate containers with an outdated `TC_PUBLIC_PORT`.
- `packages/manager/src/http/server.tsx`, `http/middleware/session.ts`: headers and cookies.
- `packages/manager/src/browser/pool.ts`, `mcp/tools/preview.ts`: screenshots.
- `scripts/install.sh`, `packages/manager/scripts/install-helper.ts`: `--network HOST`.
- `packages/manager/src/network.podman.test.ts` (new).
- `docs/{configuration,install,lan-access,trust-model,architecture}.md`.

## Steps
1. `networkHost` is a DNS name. Reject an address, a name without a dot, anything under `localhost`, and names under `.local`, which mDNS can't resolve as a wildcard. Reject `networkHost` together with `lanHost`. When `networkHost` is set, `publicUrl` and `appDomain` are derived, and setting either one is an error that says so.
2. Addresses become `https://<host>:<httpsPort>`, `https://<app>.<host>:<httpsPort>` and `https://<app>-preview.<host>:<httpsPort>`, without the port when it is 443.
3. The network Caddyfile listens on all interfaces. It names the authority "App Toolchest <host>", sets `skip_install_trust`, and issues one certificate for `<host>` and `*.<host>` with Caddy's internal issuer. Use `auto_https disable_redirects`; `off` and `disable_certs` would stop the wildcard from being issued too. Caddy then uses a wildcard it already manages for an app route added through the admin API. The Podman test proves that no app gets a certificate of its own.
4. The HTTP port (`caddyPort`) serves two things: `/ca.crt`, the authority's public certificate, and a redirect to the same path on the HTTPS address for `<host>`, its subdomains and `localhost`. It never proxies to the manager or to an app, so a request that claims `Host: localhost` from the network gets a redirect.
5. The authority's private key stays in `<dataDir>/caddy/data`, readable by the owner only. Caddy renews the short-lived certificates itself.
6. `/certificate` in the manager shows the SHA-256 fingerprint, a download link and short instructions for Linux, macOS, Windows, iOS, Android and Firefox. It needs no login, because people need it before they trust the server.
7. On start, the manager compares each container's `TC_PUBLIC_PORT` with `browserPort`. It recreates a container that differs from its own inspected image, mounts, ports, limits and environment, changing only that variable. `createContainer` isn't enough, because it takes the template's current image. The old container stays under a name of its own, `tc-moved-<app>`, until the new one is healthy, and comes back if it isn't. An app could be called `<app>-before-network`, so a suffix would not be safe. The name also differs from the one upgrades use, because `UpgradeService.recover` would delete that container as a leftover. If the manager stops halfway, the next start finds the renamed container and finishes or undoes the change. Stopped apps stay stopped. Vite's client picks `wss` by itself on an HTTPS page, so no app's `vite.config.ts` changes.
8. Turn off the `Strict-Transport-Security` header that Hono's `secureHeaders` sends. Browsers would apply it to every port and subdomain of the host. That would break `/ca.crt` over HTTP, and lock people out of another program on the same name that has its own certificate, such as `haruspex-server`.
9. In network mode the session and form cookies are named `__Host-tc_session` and `__Host-tc_csrf`, with `Secure` and `Path=/`. App sites share the manager's parent domain, and without the prefix one of them could plant a cookie over the manager's.
10. The headless browser resolves `<host>` and its subdomains to `127.0.0.1` through Chromium's resolver rules, so screenshots don't depend on the machine's DNS. It accepts only the public key of the current intermediate certificate, not every certificate, because a page may load fonts and scripts from other sites. The intermediate is what Caddy sends; the root isn't sent, so its key would match nothing. Caddy replaces the intermediate about once a week, so before each screenshot the manager makes a local TLS connection, checks it against the root, takes the key from the chain it receives, and starts the browser again when it has changed. The file on disk isn't enough, because a site certificate can keep its old chain for a while.
11. `install.sh --network HOST` writes `networkHost` to the config file, checks that `HOST` and `check.HOST` resolve to an address of this machine, and warns without stopping when they don't. It ends by printing the address, the fingerprint, the `/ca.crt` address and the firewall command for the HTTPS and HTTP ports.
12. For port 443 the installer checks `net.ipv4.ip_unprivileged_port_start` and, if it is too high, stops before it changes anything and prints the `sudo sysctl` command and the file that makes it permanent.
13. With OAuth's issuer changed, old tokens no longer match. The installer says that agents have to sign in again and that git remotes have to be connected again.

## Build gate
`pnpm gate && pnpm docs:build`

## Test plan
- Unit: accepted and rejected host names, derived addresses with 8443 and 443, and the Caddyfile text for both modes. The default config still renders `deploy/Caddyfile.host`.
- Podman: a manager and Caddy with `networkHost`, resolved in the test without DNS. The manager, a preview and a live site answer over HTTPS with only the authority trusted. A second app gets no certificate of its own. HTTP and `Host: localhost` on the network interface only redirect. Live reload connects over `wss`.
- Podman: an app made in `localhost` mode keeps its code and data after the switch, and its container has the new port.
- Podman: a container that fails after recreation is replaced by the old one. An app on an older template image keeps that image.
- Podman: the manager is killed at each step of a recreation, and the next start leaves one working container.
- Podman: screenshots still work after the intermediate is replaced.
- Podman: `preview_screenshot` works, and a page that loads a script from a site with a bad certificate doesn't get it.
- No answer in either mode has a `Strict-Transport-Security` header. A cookie that an app sets for `<host>` doesn't disturb the manager's login.
- Restart Caddy: the authority and its fingerprint are the same.
- Manual: trust the certificate on a computer and a phone, and open a preview on both.

## Commit
`feat(manager): serve the network over HTTPS with a built-in certificate authority`

## Rollback
Remove `networkHost` and run the installer again, which restores `localhost` mode and recreates the containers. Then revert the commit.
