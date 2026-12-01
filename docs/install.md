# Installing App Toolchest

App Toolchest runs as two systemd **user** units on a Linux machine: the manager (a Node.js service) and a host Caddy that routes `*.localhost` names to the manager and to your apps. Apps themselves run in rootless Podman containers. Nothing runs as root.

## What you need

- Linux with systemd and a normal login session (the installer uses `systemctl --user`).
- **Node.js 26** or newer and **pnpm** (`corepack enable pnpm` is the easy way).
- **Podman**, working rootless for your user. `podman info` should print `rootless: true`.
- **Caddy** 2.8 or newer on your `PATH`.
- **git**.
- About 2 GB of disk for the template image, plus whatever your apps use.

The first install downloads a headless Chromium (for preview screenshots) and builds the template image, which takes a few minutes.

## Install

```bash
git clone https://github.com/<you>/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh
```

The script checks the prerequisites, turns on the Podman API socket, builds everything, builds the `web-pocketbase` template image, and installs and starts two units:

| Unit | What it runs |
| --- | --- |
| `app-toolchest-caddy.service` | `caddy run --config <dataDir>/Caddyfile --resume` |
| `app-toolchest.service` | the manager, through `<dataDir>/bin/toolchest-manager` |

It also runs `loginctl enable-linger $USER`, so the units keep running after you log out and start again at boot. If your system doesn't let you do that, the script prints the `sudo` command to run once. Pass `--no-linger` to skip it.

When it finishes, open <http://localhost:8080/setup> and create the admin account. That's the only account; there is no sign-up.

The install directory is the checkout you ran the script from, so don't delete it. To update, pull and run `scripts/install.sh` again. It rebuilds and restarts in place, and your apps and data stay where they are.

## Configuration

Defaults work for a single machine. To change them, create `~/.config/app-toolchest/config.toml` before installing (or re-run the installer after editing it):

```toml
# Where apps, git repos, databases and backups live.
dataDir = "~/.local/share/app-toolchest"
# The manager listens here; Caddy proxies to it.
listen = "127.0.0.1:7700"
# The URL you open in a browser. Also the OAuth issuer for MCP clients.
publicUrl = "http://localhost:8080"
# Caddy's HTTP port and admin API.
caddyPort = 8080
caddyAdmin = "http://127.0.0.1:2019"
# Host ports handed out to app containers (three per app).
portRange = "41000-41999"
# Optional: serve the UI and apps to your LAN as well. See lan-access.md.
# lanHost = "toolchest.lan"
```

Every key can also be set with an environment variable (`TC_DATA_DIR`, `TC_LISTEN`, `TC_PUBLIC_URL`, `TC_CADDY_PORT`, `TC_CADDY_ADMIN`, `TC_PORT_RANGE`, `TC_LAN_HOST`, `TC_PODMAN_SOCKET`), which wins over the file.

Without `lanHost`, Caddy listens on `127.0.0.1` only. Nothing is reachable from other machines.

## Day to day

```bash
systemctl --user status app-toolchest app-toolchest-caddy
journalctl --user -u app-toolchest -f
systemctl --user restart app-toolchest
```

The manager brings every app back to the state it should be in when it starts: stopped containers that should be running are started again, and Caddy's routes are re-synced. So after a reboot, apps come back on their own.

## A second, test install

`--name` and `--config` let a throwaway install run next to the real one, with its own ports and data directory:

```bash
cat > /tmp/tc-test.toml <<'EOF'
dataDir = "/tmp/tc-test/data"
listen = "127.0.0.1:7730"
publicUrl = "http://localhost:8090"
caddyPort = 8090
caddyAdmin = "http://127.0.0.1:2039"
portRange = "44000-44099"
EOF
scripts/install.sh --name tc-test --config /tmp/tc-test.toml --no-linger
```

## Uninstall

```bash
scripts/uninstall.sh            # remove the units, keep all data
scripts/uninstall.sh --purge    # also delete app containers and the data directory
```

Without `--purge`, running `scripts/install.sh` again picks everything up where it was. `--purge` can't be undone: it deletes every app's code, database and backups. The template image stays either way (`podman rmi localhost/toolchest/web-pocketbase:1.0.0` removes it).

## Troubleshooting

- **`podman must work rootless`**: run `podman info` and fix what it reports first. On most distributions that means installing `podman`, `slirp4netns` or `pasta`, and having entries for your user in `/etc/subuid` and `/etc/subgid`.
- **The manager won't start**: `journalctl --user -u app-toolchest -n 50`. A port in use is the usual cause; change `listen`, `caddyPort` or `caddyAdmin`.
- **Apps answer "No app here"**: the manager re-adds routes when it starts, so `systemctl --user restart app-toolchest` fixes routes lost some other way.
- **Changed `caddyPort` or `lanHost`**: run the installer again. It rewrites the Caddyfile and clears Caddy's autosaved config so the change takes effect.
