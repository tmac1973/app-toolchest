# Phase 01 — Config and Addresses

**Depends on:** nothing · **Enables:** everything else

## Goal
The config can ask for port mode, and every address follows from it. No behaviour changes for existing configs.

## Files touched
- `packages/manager/src/config.ts`, `config.test.ts`
- `packages/manager/src/addresses.ts`, `addresses.test.ts`
- Every caller of `addressesOf(...).app`, `.appHosts` and `.browserPort`

## Steps
1. Add `appAddresses` and `appPortRange` (see the overview). Reject port mode without `networkHost` or with `tls = "proxy"`.
2. Make the `networkHost` rules depend on the mode. Subdomain mode keeps today's. Port mode also allows IPv4, `.local` and a single label, and still rejects `localhost`, loopback, `0.0.0.0` and IPv6.
3. Reject an `appPortRange` that overlaps `portRange`, `httpsPort`, `caddyPort`, `listen` or the Caddy admin port, or starts below 1024.
4. App addresses now depend on the app's ports, not only its name. Change `app(name)` and `appHosts(name)` to take `{ name, publicPreviewPort, publicLivePort }`; subdomain mode ignores the ports.
5. Replace `browserPort` with a per-app preview port: `httpsPort` in subdomain mode, the app's public preview port in port mode.

## Build gate
`pnpm typecheck && pnpm lint && pnpm test`

## Test plan
- Accepted and rejected hosts in both modes, and each range conflict.
- Addresses in both modes, with and without port 443.
- Every existing address test passes with only the signature changed.

## Commit
`feat(manager): addresses by port for network mode`
