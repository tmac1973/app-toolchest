# Phase 05 — haruspex (in the haruspex repo)

**Depends on:** 02 · **Enables:** 06

## Goal
haruspex works with a port-mode App Toolchest, and its cookies can't be shadowed by an app.

A read of haruspex at `57ea72e63` found no assumption that apps have subdomains: it opens whatever addresses App Toolchest reports. Line numbers are from that commit.

## Files touched
- `src-tauri/crates/haruspex-core/src/http_api/{auth,guests}.rs`
- `src-tauri/crates/haruspex-services/src/owner/server.rs`
- `src-tauri/crates/haruspex-services/src/app_toolchest/detect.rs`
- `src-tauri/crates/haruspex-server/packaging/install-container.sh`
- `docs/app-toolchest-server.md`, `docs/server.md`

## Steps
1. Where cookies are `Secure`, name them `__Host-haruspex_session`, `__Host-haruspex_guest` and `__Host-haruspex_owner`. Read only the new names, so a planted old one is ignored. Everyone signs in once more.
2. `install-container.sh` writes `extra_hosts: '<host>:host-gateway'`, which means nothing for an IP address. Skip it for an IP and test that the container reaches the host's own address.
3. A container has no mDNS. With App Toolchest on the same machine, `extra_hosts` covers a `.local` name; from another machine, document using the IP or the router's name, and say so when a `.local` lookup fails.
4. `detect.rs` answers a non-Toolchest reply from an IP with "Enter its name instead of its IP address". Reword it.
5. Check that the pinned-certificate path (`own_ca`) works with an IP address.
6. Stored app addresses change when the owner switches modes. They are refreshed from status; confirm that happens before they are shown.

## Test plan
- `cargo test -p haruspex-services app_toolchest`
- `scripts/app-toolchest-e2e.mjs` against port mode, with an IP and with a name, on the desktop and in a container.
- A planted `haruspex_session` cookie does not sign anyone in.

## Commit
`fix(server): keep sign-in cookies safe beside apps on the same host`
