# Installing App Toolchest

App Toolchest runs as two systemd **user** units on a Linux machine: the manager (a Node.js service) and a host Caddy that routes `*.localhost` names to the manager and to your apps. Apps themselves run in rootless Podman containers. Nothing runs as root.

## What you need

- Linux with systemd and a normal login session (the installer uses `systemctl --user`).
- **Node.js 26** or newer, and **pnpm**.
- **Podman 4.9** or newer, working rootless for your user. `podman info` should print `rootless: true`.
- **git**, **curl** and **tar**.
- The shared libraries that headless Chromium needs for preview screenshots. Desktop installs usually have them already; servers and minimal installs usually don't.
- About 2 GB of disk for the template images, plus whatever your apps use.

To see what's missing before you start, run the same check the installer runs:

```bash
scripts/check-deps.sh
```

It lists every problem at once, each with the command that fixes it on your distribution.

### Supported distributions

The full integration test suite passes on each of these, and `scripts/check-deps.sh` knows their package names:

| Distribution | Podman |
| --- | --- |
| Debian 13 | 5.4 |
| Ubuntu 24.04, 26.04 | 4.9, 5.7 |
| Fedora 43 | 5.8 |
| Rocky Linux 9, 10 | 5.8, 6.1 |

Debian 12 and Ubuntu 22.04 ship Podman releases that are too old. Other distributions work if they meet the versions above; `scripts/check-deps.sh` just can't give you the exact package names.

No distribution ships Node.js 26 yet, so on all of them you install it from [NodeSource](https://github.com/nodesource/distributions) or [nodejs.org](https://nodejs.org/en/download). Node.js 26 no longer bundles corepack, so install pnpm with npm.

### Debian and Ubuntu

```bash
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo bash -
sudo apt install nodejs git curl podman uidmap slirp4netns passt
sudo npm install -g pnpm
```

Then the libraries for headless Chromium:

```bash
sudo apt install libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \
  libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 \
  libxkbcommon0 libgbm1 libexpat1 libasound2t64 fonts-liberation
```

### Fedora, Rocky Linux and other RHEL-family systems

```bash
curl -fsSL https://rpm.nodesource.com/setup_26.x | sudo bash -
sudo dnf install nodejs git curl podman
sudo npm install -g pnpm
```

Then the libraries for headless Chromium:

```bash
sudo dnf install nspr nss nss-util atk at-spi2-atk at-spi2-core dbus-libs libX11 libxcb \
  libXcomposite libXdamage libXext libXfixes libXrandr libxkbcommon mesa-libgbm expat \
  alsa-lib liberation-sans-fonts
```

SELinux can stay in enforcing mode. App Toolchest has Podman label each app's folders in the data directory, so that containers can use those and nothing else of yours.

### Caddy

You don't need to install Caddy. The installer downloads the release pinned in [`deploy/caddy.pin`](https://github.com/tmac1973/app-toolchest/blob/main/deploy/caddy.pin) from Caddy's GitHub releases, checks its SHA-512, and puts it in `<dataDir>/bin/caddy`. That way every install runs the exact Caddy that CI tests, whatever your distribution ships.

To use a Caddy you installed yourself instead, pass its path: `scripts/install.sh --caddy /usr/bin/caddy`. It has to be 2.7 or newer, or 2.8 if you run App Toolchest [behind a proxy](./network#behind-your-own-proxy); the Caddy in Debian's and Ubuntu's own repositories (2.6) is too old.

If a distribution package already runs a system-wide Caddy (`caddy.service`), turn it off with `sudo systemctl disable --now caddy`. Its admin API takes port 2019, which App Toolchest's Caddy needs. `scripts/check-deps.sh` warns you about this.

The first install downloads Caddy and a headless Chromium (for preview screenshots) and builds the template image, which takes a few minutes.

## Install

This is the install for one computer. For a machine that other devices use, see [Running it for your network](./network).

```bash
git clone https://github.com/tmac1973/app-toolchest.git ~/app-toolchest
cd ~/app-toolchest
scripts/install.sh
```

The script checks the prerequisites (and stops with a list of fixes if anything is missing), checks that headless Chromium starts, turns on the Podman API socket, builds everything, downloads Caddy, builds the template images, and installs and starts two units:

| Unit | What it runs |
| --- | --- |
| `app-toolchest-caddy.service` | `<dataDir>/bin/caddy run --config <dataDir>/Caddyfile --resume` |
| `app-toolchest.service` | the manager, through `<dataDir>/bin/toolchest-manager` |

It also runs `loginctl enable-linger $USER`, so the units keep running after you log out and start again at boot. If your system doesn't let you do that, the script prints the `sudo` command to run once. Pass `--no-linger` to skip it.

On a first install from a terminal, the script asks who App Toolchest is for, and for a network how apps are told apart and at which address. Press Enter at the first question for this computer only. `--localhost` installs that without asking, and `--interactive` asks again later, with your current settings as the defaults.

When it finishes, open <http://localhost:8080/setup> and create the admin account. That's the only account; there is no sign-up.

The install directory is the checkout you ran the script from, so don't delete it. To update, back up the data directory, pull, and run `scripts/install.sh` again. [Upgrading](./upgrading) has the steps, and says how to go back.

## Configuration

Defaults work for a single machine. To use App Toolchest from other devices as well, install it with a host name:

```bash
scripts/install.sh --network toolchest.home.arpa
```

If you can't add the wildcard DNS entry that this needs, serve each app on a port instead. No DNS setup is needed:

```bash
scripts/install.sh --ports --network auto
```

[Running it for your network](./network) compares the two and explains how devices come to trust the server. If you have a certificate or a reverse proxy already, it shows how to use those instead.

To change ports or the data directory, write `~/.config/app-toolchest/config.toml` and run the installer again. [Configuration](./configuration) lists every setting.

Without a host name, Caddy listens on `127.0.0.1` only. Nothing is reachable from other machines.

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

`scripts/install-smoke.sh --name tc-test --config /tmp/tc-test.toml` installs, checks and uninstalls such an install in one go. With `--network HOST` it does that in network mode; leave `publicUrl` out of the file then, and make `HOST` and `check.HOST` resolve to the machine. CI runs the script both ways on a clean machine.

## Uninstall

```bash
scripts/uninstall.sh            # remove the units, keep all data
scripts/uninstall.sh --purge    # also delete app containers and the data directory
```

Without `--purge`, running `scripts/install.sh` again picks everything up where it was. `--purge` can't be undone: it deletes every app's code, database and backups. The template images stay either way; `podman images 'localhost/toolchest/*'` lists them, one per template version, and `podman rmi` removes them.

## Troubleshooting

- **`Podman must work rootless`**: run `podman info` and fix what it reports first. On most distributions that means installing `slirp4netns` or `passt`, and having entries for your user in `/etc/subuid` and `/etc/subgid`.
- **`Chromium is missing shared libraries`**: install the packages the message lists (the same lists are above), then run `scripts/check-deps.sh --browser` to check again.
- **The manager won't start**: `journalctl --user -u app-toolchest -n 50`. A port in use is the usual cause; change `listen`, `caddyPort` or `caddyAdmin`.
- **`… is a setting App Toolchest no longer has`** in the manager's log: the code was updated without running `scripts/install.sh`, which converts the config file. [Upgrading](./upgrading#network-access-moves-to-https) has the details.
- **Apps answer "No app here"**: the manager re-adds routes when it starts, so `systemctl --user restart app-toolchest` fixes routes lost some other way.
- **Changed `caddyPort`, `httpsPort` or `networkHost`**: run the installer again. It rewrites the Caddyfile and clears Caddy's autosaved config so the change takes effect.
