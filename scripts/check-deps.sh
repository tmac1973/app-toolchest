#!/usr/bin/env bash
# Check that this machine has what App Toolchest needs, and say how to install
# anything missing on Debian/Ubuntu and Fedora/RHEL-family systems. It lists
# every problem it finds, then exits 1 if there were any.
#
#   scripts/check-deps.sh            the system tools (run before building)
#   scripts/check-deps.sh --browser  Chromium's shared libraries (needs
#                                    `pnpm install` to have run first)
#   scripts/check-deps.sh --packages print the packages that provide those
#                                    libraries on this distribution
#
# scripts/install.sh runs the first two. Tested on Debian 13, Ubuntu 24.04 and 26.04,
# Fedora 43, and Rocky Linux 9 and 10.
set -uo pipefail

NODE_MIN=26
PODMAN_MIN=4.9
CADDY_MIN=2.7

# Libraries Playwright's headless Chromium links against that minimal installs
# lack, plus one font family so screenshots show text.
APT_BROWSER_PKGS="libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 \
libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 \
libexpat1 libasound2t64 fonts-liberation"
DNF_BROWSER_PKGS="nspr nss nss-util atk at-spi2-atk at-spi2-core dbus-libs libX11 libxcb libXcomposite \
libXdamage libXext libXfixes libXrandr libxkbcommon mesa-libgbm expat alsa-lib liberation-sans-fonts"

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROBLEMS=0

# The package family decides the install hints: apt, dnf, or other.
FAMILY=other
DISTRO=unknown
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  DISTRO="${PRETTY_NAME:-${ID:-unknown}}"
  case " ${ID:-} ${ID_LIKE:-} " in
    *" debian "* | *" ubuntu "*) FAMILY=apt ;;
    *" fedora "* | *" rhel "* | *" centos "*) FAMILY=dnf ;;
  esac
  IS_FEDORA=0
  [ "${ID:-}" = fedora ] && IS_FEDORA=1
fi

problem() {
  PROBLEMS=$((PROBLEMS + 1))
  printf '\n  ✗ %s\n' "$1"
  shift
  # A hint may hold several lines; indent each one.
  [ $# -gt 0 ] && printf '%s\n' "$@" | while IFS= read -r line; do printf '      %s\n' "$line"; done
  return 0
}
ok() { printf '  ✓ %s\n' "$*"; }

# ver_ge A B: true when version A >= version B.
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }
# First x.y[.z] in a string.
version_of() { grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' <<<"$1" | head -n1; }

pkg_hint() {
  case "$FAMILY" in
    apt) echo "Install it with: sudo apt install $*" ;;
    dnf) echo "Install it with: sudo dnf install $*" ;;
    *) echo "Install $* with your package manager." ;;
  esac
}

node_hint() {
  echo "Distribution packages are older than Node.js $NODE_MIN. Use NodeSource or nodejs.org:"
  case "$FAMILY" in
    apt) echo "  curl -fsSL https://deb.nodesource.com/setup_${NODE_MIN}.x | sudo bash - && sudo apt install nodejs" ;;
    dnf) echo "  curl -fsSL https://rpm.nodesource.com/setup_${NODE_MIN}.x | sudo bash - && sudo dnf install nodejs" ;;
    *) echo "  https://nodejs.org/en/download" ;;
  esac
}

caddy_hint() {
  case "$FAMILY" in
    apt)
      echo "Debian and Ubuntu ship Caddy 2.6. Install it from Caddy's own apt repository:"
      echo "  https://caddyserver.com/docs/install#debian-ubuntu-raspbian"
      ;;
    dnf)
      if [ "$IS_FEDORA" = 1 ]; then
        echo "Install it with: sudo dnf install caddy"
      else
        echo "Install it from Caddy's COPR repository:"
        echo "  sudo dnf install 'dnf-command(copr)' && sudo dnf copr enable @caddy/caddy && sudo dnf install caddy"
      fi
      ;;
    *) echo "See https://caddyserver.com/docs/install" ;;
  esac
}

check_system() {
  echo "Checking prerequisites ($DISTRO)"

  [ "$(uname -s)" = Linux ] || problem "App Toolchest runs on Linux only."
  [ "$(id -u)" != 0 ] || problem "Run this as your normal user, not root. Podman runs rootless."

  if command -v node >/dev/null; then
    local v
    v="$(node -p 'process.versions.node')"
    if ver_ge "$v" "$NODE_MIN"; then ok "node $v"; else problem "Node.js $NODE_MIN or newer is required (found $v)." "$(node_hint)"; fi
  else
    problem "Node.js $NODE_MIN or newer is required (node not found)." "$(node_hint)"
  fi

  if command -v pnpm >/dev/null; then
    ok "pnpm $(pnpm --version 2>/dev/null)"
  else
    problem "pnpm is required." "Install it with: sudo npm install -g pnpm"
  fi

  for tool in git curl; do
    if command -v "$tool" >/dev/null; then ok "$tool"; else problem "$tool is required." "$(pkg_hint "$tool")"; fi
  done

  if command -v caddy >/dev/null; then
    local v
    v="$(version_of "$(caddy version 2>/dev/null)")"
    if [ -n "$v" ] && ver_ge "$v" "$CADDY_MIN"; then
      ok "caddy $v"
    else
      problem "Caddy $CADDY_MIN or newer is required (found ${v:-an unknown version})." "$(caddy_hint)"
    fi
    # Distribution packages start a system-wide Caddy whose admin API takes port 2019,
    # the default for App Toolchest's own Caddy.
    if systemctl is-active --quiet caddy.service 2>/dev/null; then
      problem "A system-wide Caddy (caddy.service) is running. It holds port 2019, which App Toolchest's Caddy needs." \
        "Stop and disable it with: sudo systemctl disable --now caddy" \
        "(or set caddyAdmin and caddyPort in config.toml to free ports)."
    fi
  else
    problem "Caddy $CADDY_MIN or newer is required (caddy not found)." "$(caddy_hint)"
  fi

  if command -v podman >/dev/null; then
    local v
    v="$(version_of "$(podman --version 2>/dev/null)")"
    if [ -n "$v" ] && ver_ge "$v" "$PODMAN_MIN"; then
      ok "podman $v"
      if [ "$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null)" = true ]; then
        ok "podman runs rootless"
      else
        local hint="Run 'podman info' and fix what it reports."
        [ "$FAMILY" = apt ] && hint="$hint On Debian and Ubuntu that is often: sudo apt install uidmap slirp4netns passt"
        problem "Podman must work rootless for this user." "$hint" \
          "Your user also needs entries in /etc/subuid and /etc/subgid."
      fi
    else
      problem "Podman $PODMAN_MIN or newer is required (found ${v:-an unknown version})." \
        "Debian 12 and Ubuntu 22.04 ship older versions; use Debian 13 or Ubuntu 24.04 or newer."
    fi
  else
    problem "Podman $PODMAN_MIN or newer is required (podman not found)." "$(pkg_hint podman)"
  fi

  if systemctl --user show-environment >/dev/null 2>&1; then
    ok "systemd user session"
  else
    problem "No systemd user session." "Log in normally (not with su or sudo -u) and run this again."
  fi
}

check_browser() {
  echo "Checking headless Chromium (preview screenshots)"
  local shell
  shell="$(cd "$INSTALL_DIR/packages/manager" && node -e '
    const p = require("playwright").chromium.executablePath();
    // chromium-REV/chrome-linux64/chrome -> chromium_headless_shell-REV/.../chrome-headless-shell
    process.stdout.write(p.replace(/chromium-(\d+)\/chrome-linux64\/chrome$/,
      "chromium_headless_shell-$1/chrome-headless-shell-linux64/chrome-headless-shell"));
  ' 2>/dev/null)"
  if [ -z "$shell" ] || [ ! -x "$shell" ]; then
    problem "Playwright's headless Chromium is not downloaded." \
      "Run: pnpm --filter @toolchest/manager exec playwright install --only-shell chromium"
    return
  fi

  local missing
  missing="$(ldd "$shell" 2>/dev/null | awk '/not found/ { print $1 }' | sort -u | tr '\n' ' ')"
  if [ -n "$missing" ]; then
    local hint
    case "$FAMILY" in
      apt) hint="sudo apt install $APT_BROWSER_PKGS" ;;
      dnf) hint="sudo dnf install $DNF_BROWSER_PKGS" ;;
      *) hint="Install the packages that provide them with your package manager." ;;
    esac
    problem "Chromium is missing shared libraries: $missing" "Install them with:" "  $hint"
    return
  fi

  # The libraries are there; make sure it really starts.
  if (cd "$INSTALL_DIR/packages/manager" && node -e '
      require("playwright").chromium.launch({ headless: true })
        .then(async (b) => { const p = await b.newPage(); await p.setContent("<p>ok</p>"); await b.close(); })
        .catch((e) => { console.error(String(e.message).split("\n")[0]); process.exit(1); });
    ') >/tmp/toolchest-chromium-check.$$ 2>&1; then
    ok "headless Chromium starts"
  else
    problem "Headless Chromium failed to start: $(head -c 300 /tmp/toolchest-chromium-check.$$)"
  fi
  rm -f /tmp/toolchest-chromium-check.$$

  if command -v fc-list >/dev/null && [ -z "$(fc-list 2>/dev/null | head -n1)" ]; then
    problem "No fonts are installed, so screenshots will show boxes instead of text." \
      "$(pkg_hint "$([ "$FAMILY" = dnf ] && echo liberation-sans-fonts || echo fonts-liberation)")"
  fi
}

case "${1:-}" in
  "") check_system ;;
  --browser) check_browser ;;
  --packages)
    case "$FAMILY" in
      apt) echo "$APT_BROWSER_PKGS" ;;
      dnf) echo "$DNF_BROWSER_PKGS" ;;
      *) echo "No package list for $DISTRO." >&2; exit 1 ;;
    esac
    exit 0
    ;;
  -h | --help) awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit 0 ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

if [ "$PROBLEMS" -gt 0 ]; then
  printf '\n%d problem(s) found. Fix them and run this again.\n' "$PROBLEMS"
  exit 1
fi
