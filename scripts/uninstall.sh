#!/usr/bin/env bash
# Remove the App Toolchest systemd user units. App data, containers and the
# template image stay unless --purge is given, so a later install.sh picks
# everything up again.
#
#   scripts/uninstall.sh [--name NAME] [--config FILE] [--purge]
#
#   --purge   Also delete this install's app containers and its data dir
#             (all apps, git repos, databases and backups). Cannot be undone.
set -euo pipefail

NAME=app-toolchest
CONFIG_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/app-toolchest/config.toml"
PURGE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --config) CONFIG_FILE="$2"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$NAME" in *[!a-z0-9-]*|"") echo "--name may only use a-z, 0-9 and -" >&2; exit 2 ;; esac

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
TC_CONFIG="$(realpath -m "$CONFIG_FILE")"
export TC_CONFIG

# Not through pnpm, which may print lines of its own (it does on GitHub Actions).
helper() { (cd "$INSTALL_DIR/packages/manager" && node_modules/.bin/tsx --conditions=source scripts/install-helper.ts "$1"); }

DATA_DIR=""
if [ -d "$INSTALL_DIR/node_modules" ]; then
  DATA_DIR="$(helper data-dir)"
fi

echo "==> Stopping and removing the units"
# Before anything goes: whether ports were opened for other devices, which only root can close.
NETWORKED="$([ -n "$DATA_DIR" ] && grep -sc '^# Host Caddy for App Toolchest in network mode' "$DATA_DIR/Caddyfile" || true)"
systemctl --user disable --now "$NAME.service" "$NAME-caddy.service" 2>/dev/null || true
rm -f -- "${UNIT_DIR:?}/${NAME:?}.service" "${UNIT_DIR:?}/${NAME:?}-caddy.service"
systemctl --user daemon-reload
systemctl --user reset-failed "$NAME.service" "$NAME-caddy.service" 2>/dev/null || true

if [ -n "$DATA_DIR" ]; then
  rm -f -- "${DATA_DIR:?}/bin/toolchest-manager"
  rmdir "${DATA_DIR:?}/bin" 2>/dev/null || true
fi

if [ "$PURGE" = 1 ]; then
  [ -n "$DATA_DIR" ] || { echo "Cannot find the data dir (run pnpm install first)." >&2; exit 1; }
  case "$DATA_DIR" in /|"$HOME"|"$HOME/") echo "Refusing to delete $DATA_DIR." >&2; exit 1 ;; esac
  echo "==> Removing app containers and $DATA_DIR"
  # Only this install's apps: one directory per app under <dataDir>/apps.
  for dir in "$DATA_DIR"/apps/*/; do
    [ -d "$dir" ] || continue
    podman rm -f "tc-app-$(basename "$dir")" >/dev/null 2>&1 || true
    # Only there if an upgrade was interrupted.
    podman rm -f "tc-old-$(basename "$dir")" >/dev/null 2>&1 || true
  done
  rm -rf -- "${DATA_DIR:?}"
  echo "Purged. The template images stay; remove them with: podman rmi \$(podman images -q 'localhost/toolchest/*')"
else
  echo "==> Kept app data${DATA_DIR:+ in $DATA_DIR}. App containers keep running until stopped or the host reboots."
  echo "    Run scripts/install.sh again to bring everything back, or add --purge to delete it."
fi
if [ "${NETWORKED:-0}" != 0 ]; then
  echo "    Ports you opened in the firewall for App Toolchest stay open until you close them."
fi
