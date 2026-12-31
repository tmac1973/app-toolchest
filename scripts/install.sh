#!/usr/bin/env bash
# Install App Toolchest from this checkout as two systemd user units:
# the manager and its host Caddy. Run it as the user who will own the apps,
# not as root. Re-running it updates an existing install in place.
#
#   scripts/install.sh [--interactive | --localhost | --network HOST]
#                      [--ports | --subdomains] [--name NAME] [--config FILE]
#                      [--caddy PATH] [--no-linger]
#
# A first install from a terminal, without any of the network options, asks who
# App Toolchest is for and at which address.
#
#   --interactive   Ask those questions, also on an install there is already.
#   --localhost     Serve this computer only, and ask nothing. Takes network
#                   mode out of the config file.
#   --network HOST  Serve other devices on the network too, over HTTPS, as
#                   HOST (e.g. toolchest.home.arpa). HOST and every name
#                   under it must resolve to this machine. Written to the
#                   config file as networkHost, so it is needed only once.
#                   Also agrees to converting a config file with lanHost.
#                   With --ports, HOST may also be an IP address or a .local
#                   name, and `auto` picks one that works without any DNS setup.
#   --ports         Serve each app on two ports of HOST instead of under names
#                   of its own, so no wildcard DNS entry is needed. Written to
#                   the config file as appAddresses, so it is needed only once.
#   --subdomains    Go back to names for apps.
#   --name NAME     Unit name prefix (default app-toolchest). Lets a second,
#                   test install run beside the main one.
#   --config FILE   Config file (default ~/.config/app-toolchest/config.toml).
#                   Its dataDir, ports and host names decide where things go.
#   --caddy PATH    Run this Caddy binary (2.7 or newer) instead of
#                   downloading the version pinned in deploy/caddy.pin.
#   --no-linger     Do not run `loginctl enable-linger` (units then stop
#                   when you log out and do not start at boot).
set -euo pipefail

NAME=app-toolchest
CONFIG_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/app-toolchest/config.toml"
LINGER=1
CADDY_BIN=
NETWORK_HOST=
APP_ADDRESSES=
INTERACTIVE=0
LOCALHOST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --network) NETWORK_HOST="${2:?--network needs a host name}"; shift 2 ;;
    --ports) APP_ADDRESSES=port; shift ;;
    --subdomains) APP_ADDRESSES=subdomain; shift ;;
    --interactive) INTERACTIVE=1; shift ;;
    --localhost) LOCALHOST=1; shift ;;
    --name) NAME="$2"; shift 2 ;;
    --config) CONFIG_FILE="$2"; shift 2 ;;
    --caddy) CADDY_BIN="$(realpath -m "$2")"; shift 2 ;;
    --no-linger) LINGER=0; shift ;;
    -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$NAME" in *[!a-z0-9-]*|"") echo "--name may only use a-z, 0-9 and -" >&2; exit 2 ;; esac
if [ "$LOCALHOST" = 1 ] && [ -n "$NETWORK_HOST$APP_ADDRESSES" ]; then
  echo "--localhost serves this computer only: leave out --network, --ports and --subdomains." >&2; exit 2
fi
if [ "$INTERACTIVE" = 1 ]; then
  [ "$LOCALHOST" = 0 ] && [ -z "$NETWORK_HOST$APP_ADDRESSES" ] ||
    { echo "--interactive asks for the address: leave out --localhost, --network, --ports and --subdomains." >&2; exit 2; }
  [ -t 0 ] || { echo "--interactive needs a terminal to ask on." >&2; exit 2; }
fi
[ "$LOCALHOST" = 0 ] || APP_ADDRESSES=localhost

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="$(realpath -m "$CONFIG_FILE")"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
export TC_CONFIG="$CONFIG_FILE"

# A first install, with someone there to answer. An update never stops to ask.
if [ "$LOCALHOST" = 0 ] && [ -z "$NETWORK_HOST$APP_ADDRESSES" ] && [ -t 0 ] &&
  [ ! -e "$CONFIG_FILE" ] && [ ! -e "$UNIT_DIR/$NAME.service" ]; then
  INTERACTIVE=1
fi

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
# Not through pnpm, which may print lines of its own (it does on GitHub Actions).
helper() { (cd "$INSTALL_DIR/packages/manager" && node_modules/.bin/tsx --conditions=source scripts/install-helper.ts "$@"); }

step "Checking prerequisites"
"$INSTALL_DIR/scripts/check-deps.sh" || exit 1
if [ -n "$CADDY_BIN" ]; then
  [ -x "$CADDY_BIN" ] || fail "--caddy $CADDY_BIN is not an executable file."
  CADDY_VERSION_FOUND="$("$CADDY_BIN" version | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n1)"
  [ "$(printf '%s\n2.7\n' "$CADDY_VERSION_FOUND" | sort -V | head -n1)" = 2.7 ] ||
    fail "--caddy: Caddy 2.7 or newer is required (found ${CADDY_VERSION_FOUND:-an unknown version})."
  echo "caddy $CADDY_VERSION_FOUND from $CADDY_BIN"
fi
NODE_BIN="$(command -v node)"

step "Enabling the Podman API socket"
systemctl --user enable --now podman.socket

step "Installing dependencies"
cd "$INSTALL_DIR"
pnpm install --frozen-lockfile

step "Reading config from $CONFIG_FILE"
# What a unit override or environment.d sets for the manager, which this shell doesn't see.
TC_UNIT_ENVIRONMENT="$(systemctl --user show "$NAME.service" -p Environment --value 2>/dev/null || true) $(systemctl --user show-environment 2>/dev/null || true)"
export TC_UNIT_ENVIRONMENT
# Whether the host was picked here rather than by the owner, who then still has to agree to a conversion.
CHOSEN=0
if [ "$INTERACTIVE" = 1 ]; then
  step "Choosing how App Toolchest is reached"
  ANSWER="$(helper wizard)" || fail "Nothing was changed."
  read -r APP_ADDRESSES NETWORK_HOST <<<"$ANSWER"
  CHOSEN=1
fi
if [ "$NETWORK_HOST" = auto ]; then
  CHOSEN=1
  # What was chosen and why goes to the terminal; only the name comes back.
  NETWORK_HOST="$(helper choose-host "$APP_ADDRESSES")" || fail "Nothing was changed."
  CURRENT_HOST="$(helper config 2>/dev/null | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8") || "{}").networkHost ?? "")' || true)"
  if [ -n "$CURRENT_HOST" ] && [ "$CURRENT_HOST" != "$NETWORK_HOST" ]; then
    printf '\n%s no longer leads here. Changing to %s signs everyone out, and git remotes need the new address.\n' "$CURRENT_HOST" "$NETWORK_HOST"
    [ -t 0 ] || fail "Nothing was changed. To go ahead, run this again with --network $NETWORK_HOST."
    read -r -p "Go ahead? [y/N] " answer
    case "$answer" in [yY]|[yY][eE][sS]) ;; *) fail "Nothing was changed." ;; esac
  fi
fi
CONVERSION="$(helper conversion "$NETWORK_HOST" "$APP_ADDRESSES")" || fail "Nothing was changed."
if [ -n "$CONVERSION" ]; then
  printf '%s\n\n' "$CONVERSION"
  if [ -z "$NETWORK_HOST" ] || [ "$CHOSEN" = 1 ]; then
    [ -t 0 ] || fail "Nothing was changed. To go ahead, run this again with --network HOST."
    read -r -p "Go ahead? [y/N] " answer
    case "$answer" in [yY]|[yY][eE][sS]) ;; *) fail "Nothing was changed." ;; esac
  fi
fi
CONFIG_JSON="$(helper check "$NETWORK_HOST" "$APP_ADDRESSES")" || fail "Nothing was changed."
cfg() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]] ?? ""))' "$CONFIG_JSON" "$1"; }
DATA_DIR="$(cfg dataDir)"
PUBLIC_URL="$(cfg publicUrl)"
# Keeping sign-in cookies from apps relies on how Caddy rewrites headers, which is tested on current releases.
if [ -n "$CADDY_BIN" ] && [ "$(cfg appAddresses)" = port ]; then
  [ "$(printf '%s\n2.11\n' "$CADDY_VERSION_FOUND" | sort -V | head -n1)" = 2.11 ] ||
    fail "A port for each app needs Caddy 2.11 or newer (--caddy has $CADDY_VERSION_FOUND). Leave --caddy out to use the pinned one."
fi
HOST="$(cfg networkHost)"
CADDY_PORTS=("$(cfg caddyPort)")
TLS="$(cfg tls)"
[ -z "$HOST" ] || [ "$TLS" = proxy ] || CADDY_PORTS=("$(cfg httpsPort)" "${CADDY_PORTS[@]}")
# With a port per app, the ports apps get, as START-END.
APP_PORTS=
if [ "$(cfg appAddresses)" = port ]; then
  APP_PORTS="$(node -e 'const r = JSON.parse(process.argv[1]).appPortRange; process.stdout.write(`${r.start}-${r.end}`)' "$CONFIG_JSON")"
fi
# Caddy does not run as root, so the kernel decides whether it may use a low port.
LOWEST_PORT="$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start 2>/dev/null || echo 1024)"
for port in "${CADDY_PORTS[@]}"; do
  [ "$port" -ge "$LOWEST_PORT" ] || fail "Port $port is reserved for root on this machine. Nothing was changed.
Allow ordinary users to use it, then run this script again:
  echo net.ipv4.ip_unprivileged_port_start=$port | sudo tee /etc/sysctl.d/50-app-toolchest.conf && sudo sysctl --system
The file keeps the setting after a reboot. It holds for every user and every port from $port up."
done
helper write-config "$NETWORK_HOST" "$APP_ADDRESSES"
echo "data dir:   $DATA_DIR"
echo "public URL: $PUBLIC_URL"

step "Checking headless Chromium"
"$INSTALL_DIR/scripts/check-deps.sh" --browser || exit 1

step "Building"
pnpm build

mkdir -p "$DATA_DIR/bin" "$DATA_DIR/caddy/config" "$DATA_DIR/caddy/data"
chmod 700 "$DATA_DIR"

if [ -n "$CADDY_BIN" ]; then
  step "Using Caddy from $CADDY_BIN"
else
  step "Installing Caddy"
  "$INSTALL_DIR/scripts/fetch-caddy.sh" "$DATA_DIR/bin"
  CADDY_BIN="$DATA_DIR/bin/caddy"
fi

step "Building the template images (first run takes a few minutes)"
for template in "$INSTALL_DIR"/templates/*/; do
  pnpm --filter @toolchest/manager build-template "$(basename "$template")"
done

step "Writing the Caddyfile and manager wrapper"
NEW_CADDYFILE="$(helper caddyfile)"
# Set only if there was an install before, so a first one says nothing about a change.
OLD_PUBLIC_URL="$(cat "$DATA_DIR/public-url" 2>/dev/null || true)"
if [ -z "$OLD_PUBLIC_URL" ] && [ -f "$DATA_DIR/Caddyfile" ]; then OLD_PUBLIC_URL=unknown; fi
if [ -f "$DATA_DIR/Caddyfile" ] && [ "$(cat "$DATA_DIR/Caddyfile")" != "$NEW_CADDYFILE" ]; then
  # --resume would keep using the old autosaved config; the manager re-adds app routes on start.
  rm -f "${DATA_DIR:?}/caddy/config/caddy/autosave.json"
  echo "Caddyfile changed; cleared Caddy's autosaved config."
fi
printf '%s' "$NEW_CADDYFILE" > "$DATA_DIR/Caddyfile"
cat > "$DATA_DIR/bin/toolchest-manager" <<EOF
#!/bin/sh
# Generated by scripts/install.sh. Starts the App Toolchest manager from $INSTALL_DIR.
exec "$NODE_BIN" "$INSTALL_DIR/packages/manager/dist/index.js" "\$@"
EOF
chmod 0755 "$DATA_DIR/bin/toolchest-manager"

step "Installing systemd user units"
mkdir -p "$UNIT_DIR"
render() {
  sed -e "s|@NAME@|$NAME|g" -e "s|@CONFIG_FILE@|$CONFIG_FILE|g" -e "s|@BIN_DIR@|$DATA_DIR/bin|g" \
    -e "s|@DATA_DIR@|$DATA_DIR|g" -e "s|@CADDY@|$CADDY_BIN|g" "$1" > "$2"
}
render "$INSTALL_DIR/deploy/systemd/app-toolchest-caddy.service" "$UNIT_DIR/$NAME-caddy.service"
render "$INSTALL_DIR/deploy/systemd/app-toolchest.service" "$UNIT_DIR/$NAME.service"
systemctl --user daemon-reload
systemctl --user enable "$NAME-caddy.service" "$NAME.service"
systemctl --user restart "$NAME-caddy.service"
systemctl --user restart "$NAME.service"

if [ "$LINGER" = 1 ]; then
  step "Keeping the units running after logout and starting them at boot"
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = yes ]; then
    echo "Linger is already enabled for $USER."
  elif ! loginctl enable-linger "$USER" 2>/dev/null; then
    echo "Could not enable linger. Run this once, then reboot-proof is on:"
    echo "  sudo loginctl enable-linger $USER"
  fi
fi

step "Waiting for the manager"
LISTEN="$(cfg listen)"
for _ in $(seq 1 60); do
  if curl -fsS "http://$LISTEN/healthz" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://$LISTEN/healthz" >/dev/null 2>&1 ||
  fail "The manager did not start. See: journalctl --user -u $NAME -n 50"
systemctl --user --no-pager --lines=0 status "$NAME-caddy.service" "$NAME.service" | grep -E '^\S|Active:' || true

UNINSTALL="scripts/uninstall.sh"
[ "$NAME" = app-toolchest ] || UNINSTALL="$UNINSTALL --name $NAME"
[ "$CONFIG_FILE" = "$(realpath -m "${XDG_CONFIG_HOME:-$HOME/.config}/app-toolchest/config.toml")" ] ||
  UNINSTALL="$UNINSTALL --config $CONFIG_FILE"
if [ -n "$HOST" ]; then
  step "Checking network mode"
  WARNINGS="$(helper names)"
  if [ -n "$WARNINGS" ] && [ -n "$APP_PORTS" ]; then
    printf '%s\n' "$WARNINGS"
    echo "Other devices can't open App Toolchest until $HOST leads to this machine. Try: scripts/install.sh --network auto"
  elif [ -n "$WARNINGS" ]; then
    printf '%s\n' "$WARNINGS"
    WHERE="this machine"
    [ "$TLS" != proxy ] || WHERE="your proxy"
    echo "Other devices can't open App Toolchest until your DNS sends $HOST and *.$HOST to $WHERE."
    echo "How to do that: https://tmac1973.github.io/app-toolchest/network"
  elif [ -n "$APP_PORTS" ]; then
    echo "$HOST leads to this machine. Apps are on ports $APP_PORTS of it."
  elif [ "$TLS" = proxy ]; then
    echo "$HOST and the names under it resolve."
  else
    echo "$HOST and the names under it lead to this machine."
  fi
  if [ "$TLS" = internal ]; then
    CERTIFICATE="$(helper certificate)" || fail "See: journalctl --user -u $NAME-caddy -n 50"
    cat <<EOF

Every device has to trust this server's certificate once.
  Get it from: $(tail -n1 <<<"$CERTIFICATE")
  How to:      $PUBLIC_URL/certificate
  SHA-256:     $(head -n1 <<<"$CERTIFICATE")
EOF
  fi
  if [ "$TLS" = proxy ]; then
    cat <<EOF

Send $HOST and *.$HOST from your proxy to port ${CADDY_PORTS[0]} on this machine.
  Examples: https://tmac1973.github.io/app-toolchest/network#behind-your-own-proxy
Everyone but the proxy ($(cfg trustedProxies)) gets a 403 there.

If the proxy is on another machine, open the port in the firewall: ${CADDY_PORTS[0]}
EOF
  else
    printf '\nOpen these ports in the firewall, for your own network only: %s\n' "${CADDY_PORTS[*]}"
  fi
  [ -z "$APP_PORTS" ] || echo "and, for the apps: $APP_PORTS"
  if command -v firewall-cmd >/dev/null 2>&1; then
    printf '  sudo firewall-cmd --permanent%s && sudo firewall-cmd --reload\n' \
      "$(printf ' --add-port=%s/tcp' "${CADDY_PORTS[@]}" ${APP_PORTS:+"$APP_PORTS"})"
  elif command -v ufw >/dev/null 2>&1; then
    for port in "${CADDY_PORTS[@]}" ${APP_PORTS:+"${APP_PORTS/-/:}"}; do echo "  sudo ufw allow $port/tcp"; done
  fi
fi
if [ -n "$OLD_PUBLIC_URL" ] && [ "$OLD_PUBLIC_URL" != "$PUBLIC_URL" ] && [ "$HOST$OLD_PUBLIC_URL" != unknown ]; then
  cat <<EOF

The address is now $PUBLIC_URL. Coding agents have to connect and sign in
again, at $PUBLIC_URL/mcp. Existing git clones need the app's new address,
which app_connect and the app's page show.
EOF
fi
printf '%s\n' "$PUBLIC_URL" > "$DATA_DIR/public-url"

cat <<EOF

App Toolchest is running.
  Open $PUBLIC_URL/setup to create the admin account (or log in if it exists).
  Logs:      journalctl --user -u $NAME -f
  Uninstall: $UNINSTALL
EOF
