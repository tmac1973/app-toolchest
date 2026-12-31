#!/usr/bin/env bash
# Test install and uninstall for real: run scripts/install.sh, use the result
# through Caddy, restart it, run scripts/uninstall.sh, and check that nothing
# but the data directory is left. CI runs this on a clean machine.
#
#   scripts/install-smoke.sh [--name NAME --config FILE] [--network HOST [--ports]]
#
#   --network HOST  Install in network mode. HOST and check.HOST have to
#                   resolve to this machine, for example through /etc/hosts.
#   --ports         A port per app. HOST alone has to lead here, and may be an
#                   address of this machine.
#
# It refuses to run where App Toolchest is or was installed. To try it on such
# a machine, give it a name and a config file of its own, with a dataDir that
# does not exist yet and ports that are free (docs/install.md has an example).
set -euo pipefail

NAME=app-toolchest
CONFIG_FILE=
NETWORK_HOST=
PORTS_MODE=
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --config) CONFIG_FILE="$(realpath -m "$2")"; shift 2 ;;
    --network) NETWORK_HOST="${2:?--network needs a host name}"; shift 2 ;;
    --ports) PORTS_MODE=1; shift ;;
    -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNITS=("$NAME-caddy.service" "$NAME.service")

step() { printf '\n### %s\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

# ---- Never touch a real installation ----

for unit in "${UNITS[@]}"; do
  if [ -e "$UNIT_DIR/$unit" ] || systemctl --user cat "$unit" >/dev/null 2>&1; then
    fail "$unit already exists. This test would replace and then remove that installation."
  fi
done
if [ -n "$CONFIG_FILE" ]; then
  DATA_DIR="$(sed -nE 's/^dataDir *= *"([^"]+)".*/\1/p' "$CONFIG_FILE")"
  DATA_DIR="${DATA_DIR/#\~/$HOME}"
  [ -n "$DATA_DIR" ] || fail "$CONFIG_FILE must set dataDir."
else
  DATA_DIR="$HOME/.local/share/app-toolchest"
  [ ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/app-toolchest/config.toml" ] || fail "There is a config file from a real installation."
fi
[ ! -e "$DATA_DIR" ] || fail "$DATA_DIR already exists. It may hold real apps."

options=(--name "$NAME")
[ -z "$CONFIG_FILE" ] || options+=(--config "$CONFIG_FILE")
if [ -n "$NETWORK_HOST" ]; then
  names=("$NETWORK_HOST")
  [ -n "$PORTS_MODE" ] || names+=("check.$NETWORK_HOST")
  for host in "${names[@]}"; do
    getent hosts "$host" >/dev/null || fail "$host does not resolve. Add it to /etc/hosts for this test."
  done
fi
CA_FILE="$(mktemp)"

INSTALLED=0
finish() {
  code=$?
  trap - EXIT
  rm -f "$CA_FILE"
  if [ "$code" != 0 ] && [ "$INSTALLED" = 1 ]; then
    systemctl --user --no-pager --full status "${UNITS[@]}" || true
    for unit in "${UNITS[@]}"; do journalctl --user -u "$unit" --no-pager -n 50 || true; done
    "$INSTALL_DIR/scripts/uninstall.sh" "${options[@]}" || true
  fi
  exit "$code"
}
trap finish EXIT

# ---- Install ----

step "Installing"
INSTALLED=1
# Never the installer's questions, also when this is run from a terminal.
if [ -n "$NETWORK_HOST" ]; then
  address=(--network "$NETWORK_HOST")
  [ -z "$PORTS_MODE" ] || address+=(--ports)
else
  address=(--localhost)
fi
"$INSTALL_DIR/scripts/install.sh" "${options[@]}" "${address[@]}"

# Not through pnpm, which prints lines of its own on GitHub Actions.
helper() {
  (cd "$INSTALL_DIR/packages/manager" && TC_CONFIG="${CONFIG_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/app-toolchest/config.toml}" \
    node_modules/.bin/tsx --conditions=source scripts/install-helper.ts "$1")
}
CONFIG_JSON="$(helper config)"
cfg() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]] ?? ""))' "$CONFIG_JSON" "$1"; }
[ "$(cfg dataDir)" = "$DATA_DIR" ] || fail "Installed into $(cfg dataDir), not $DATA_DIR."
PUBLIC_URL="$(cfg publicUrl)"
port_of() { grep -oE '[0-9]+/?$' <<<"$1" | tr -d /; }
PORTS=("$(port_of "$(cfg listen)")" "$(cfg caddyPort)" "$(port_of "$(cfg caddyAdmin)")")
CURL=(curl -fsS)
if [ -n "$NETWORK_HOST" ]; then
  [ "$(cfg networkHost)" = "$NETWORK_HOST" ] || fail "The config file says networkHost is $(cfg networkHost)."
  [ "$(cfg appAddresses)" = "$([ -n "$PORTS_MODE" ] && echo port || echo subdomain)" ] || fail "The config file says appAddresses is $(cfg appAddresses)."
  PORTS+=("$(cfg httpsPort)")
  CURL+=(--cacert "$CA_FILE")
fi

main_pid() { systemctl --user show "$1" -p MainPID --value; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# As on a device that has not been here before: fetch the certificate over plain HTTP, compare, trust.
check_network() {
  local http caddy_port redirect
  caddy_port="$(cfg caddyPort)"
  http="http://$NETWORK_HOST:$caddy_port"
  curl -fsS --retry 30 --retry-delay 1 --retry-all-errors "$http/ca.crt" -o "$CA_FILE" || fail "$http/ca.crt does not answer."
  [ "$(openssl x509 -noout -fingerprint -sha256 -in "$CA_FILE" | sed 's/.*=//')" = "$(helper certificate | head -n1)" ] ||
    fail "$http/ca.crt is not the certificate the installer names."
  ! grep -q 'PRIVATE KEY' "$CA_FILE" || fail "$http/ca.crt has a private key in it."
  ok "/ca.crt is the authority's certificate"
  if curl -fsS "$PUBLIC_URL/api/info" >/dev/null 2>&1; then fail "$PUBLIC_URL is trusted without the certificate, so this proves nothing."; fi
  for host in localhost "$NETWORK_HOST"; do
    redirect="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "http://$host:$caddy_port/setup")"
    [ "$redirect" = "307 $PUBLIC_URL/setup" ] || fail "http://$host:$caddy_port/setup answers: $redirect"
  done
  ok "plain HTTP only redirects"
}

check_running() {
  for unit in "${UNITS[@]}"; do
    systemctl --user is-active --quiet "$unit" || fail "$unit is not running."
    systemctl --user is-enabled --quiet "$unit" || fail "$unit does not start at boot."
  done
  ok "both units are active and enabled"

  [ -z "$NETWORK_HOST" ] || check_network

  # Through Caddy, as a browser and an MCP client reach it.
  local info
  info="$("${CURL[@]}" --retry 30 --retry-delay 1 --retry-all-errors "$PUBLIC_URL/api/info")" || fail "$PUBLIC_URL/api/info does not answer."
  node -e '
    const info = JSON.parse(process.argv[1]);
    if (info.name !== "app-toolchest" || info.mcp_url !== `${process.argv[2]}/mcp`) process.exit(1);
  ' "$info" "$PUBLIC_URL" || fail "/api/info says: $info"
  ok "/api/info answers through Caddy"

  # Following the redirect from the start page, as on a first visit.
  local page
  page="$("${CURL[@]}" -L -w '\n%{url_effective}' "$PUBLIC_URL/")" || fail "The start page does not answer."
  [ "${page##*$'\n'}" = "$PUBLIC_URL/setup" ] || fail "The first visit ends at ${page##*$'\n'}, not at the setup page."
  grep -q 'name="password"' <<<"$page" || fail "The setup page has no password field."
  ok "a first visit shows the setup page"
}

step "Checking the installation"
check_running

step "Restarting"
before="$(main_pid "${UNITS[0]}") $(main_pid "${UNITS[1]}")"
systemctl --user restart "${UNITS[@]}"
check_running
after="$(main_pid "${UNITS[0]}") $(main_pid "${UNITS[1]}")"
for pid in $before; do [[ " $after " != *" $pid "* ]] || fail "Process $pid survived the restart."; done
ok "new processes"

# ---- Uninstall ----

step "Uninstalling"
pids=()
for unit in "${UNITS[@]}"; do
  cgroup="/sys/fs/cgroup$(systemctl --user show "$unit" -p ControlGroup --value)"
  mapfile -t -O "${#pids[@]}" pids < <(cat "$cgroup/cgroup.procs")
done
[ "${#pids[@]}" -ge 2 ] || fail "Found no processes to watch."
"$INSTALL_DIR/scripts/uninstall.sh" "${options[@]}"
INSTALLED=0

step "Checking what is left"
for unit in "${UNITS[@]}"; do
  [ ! -e "$UNIT_DIR/$unit" ] || fail "$UNIT_DIR/$unit is still there."
  if systemctl --user cat "$unit" >/dev/null 2>&1; then fail "systemd still knows $unit."; fi
  [ -z "$(find "$UNIT_DIR" -name "$unit")" ] || fail "$unit is still enabled."
done
ok "no units"
for pid in "${pids[@]}"; do
  if kill -0 "$pid" 2>/dev/null; then fail "Process $pid is still running: $(tr '\0' ' ' <"/proc/$pid/cmdline")"; fi
done
ok "no processes (${#pids[@]} checked)"
for port in "${PORTS[@]}"; do
  if listening "$port"; then fail "Something still listens on port $port."; fi
done
ok "nothing listens on ${PORTS[*]}"
for file in manager.db secret.key; do [ -s "$DATA_DIR/$file" ] || fail "$DATA_DIR/$file is gone."; done
ok "the data directory is still there"

printf '\nInstall and uninstall work.\n'
