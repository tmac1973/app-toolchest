#!/usr/bin/env bash
# Download the Caddy release pinned in deploy/caddy.pin into DIR/caddy, after
# checking its SHA-512. Does nothing if DIR/caddy is already that version.
#
#   scripts/fetch-caddy.sh DIR
set -euo pipefail

DIR="${1:?usage: scripts/fetch-caddy.sh DIR}"
INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../deploy/caddy.pin
. "$INSTALL_DIR/deploy/caddy.pin"

case "$(uname -m)" in
  x86_64 | amd64) ARCH=amd64; SHA512="$CADDY_SHA512_AMD64" ;;
  aarch64 | arm64) ARCH=arm64; SHA512="$CADDY_SHA512_ARM64" ;;
  *) echo "No pinned Caddy for $(uname -m). Install Caddy yourself and pass --caddy PATH." >&2; exit 1 ;;
esac

if [ -x "$DIR/caddy" ] && "$DIR/caddy" version 2>/dev/null | grep -q "^v$CADDY_VERSION "; then
  echo "caddy $CADDY_VERSION is already in $DIR"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
TARBALL="caddy_${CADDY_VERSION}_linux_${ARCH}.tar.gz"
echo "Downloading caddy $CADDY_VERSION ($ARCH)"
curl -fsSLo "$TMP/$TARBALL" "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/$TARBALL"
(cd "$TMP" && echo "$SHA512  $TARBALL" | sha512sum -c --quiet -) || {
  echo "Checksum mismatch for $TARBALL. Not installing it." >&2
  exit 1
}
tar -xzf "$TMP/$TARBALL" -C "$TMP" caddy
mkdir -p "$DIR"
# Replace atomically, so a running Caddy keeps its old binary until it restarts.
install -m 0755 "$TMP/caddy" "$DIR/caddy.new"
mv -f "$DIR/caddy.new" "$DIR/caddy"
"$DIR/caddy" version
