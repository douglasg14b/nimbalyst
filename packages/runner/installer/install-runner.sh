#!/usr/bin/env bash
# Installs a Nimbalyst runner on Ubuntu Server 26.04 (a VM with nested
# virtualization): Docker, Kata Containers, a pull-through registry mirror, Node
# 24 and the runner daemon as a systemd service. Safe to run again: every step
# checks what is already there.
#
#   sudo ./install-runner.sh --control-url wss://control.example:8787 \
#        --token-file ./runner.token --name runner-1
#
# Releases (see installer/README.md, "Releases and auto-update"): install.sh unpacks a
# signed bundle into /opt/nimbalyst-runner/releases/<version> and runs this script from
# there; /opt/nimbalyst-runner/current points at the version the service runs. The
# bundle's versions.env pins Node, Kata, the Claude Code binary and the GitHub CLI. `--upgrade` is the
# updater's mode: no flags needed, everything configured is kept, the store is never
# touched, and the daemon is not restarted (the updater does that).
# A source checkout (--source DIR, or running this script from packages/runner) installs
# as version `dev`, without auto-update unless --auto-update is given.
#
# NIMBALYST_RUNNER_TEST_SKIP_SYSTEM=1 is for the updater's container tests only: it skips
# every system step (apt, store, Node, Kata, mirror, Docker, network checks) and keeps
# the release layout, configuration and systemd units. Never set it on a real runner.
#
# See installer/README.md. UNTESTED on a real host as of 2026-12-05.
set -euo pipefail

CONTROL_URL=""
TOKEN_FILE=""
RUNNER_NAME=""
ISOLATION=""
MIRROR_PORT=""
VM_CPUS=""
VM_MEMORY_MB=""
VM_MAX_CPUS=""
VM_MAX_MEMORY_MB=""
REGISTRY_CACHE_MAX_GB=""
# Pinned versions: a flag wins, then the environment, then the bundle's versions.env.
KATA_VERSION="${KATA_VERSION:-}"
CLAUDE_SDK_VERSION="${CLAUDE_SDK_VERSION:-}"
NODE_VERSION=""
KATA_ASSET="" KATA_SHA256="" NODE_SHA256="" CLAUDE_SDK_INTEGRITY=""
GH_VERSION="" GH_SHA256=""
NODE_MAJOR="24"
STORE_DIR="/var/lib/nimbalyst-runner/store"
STORE_DEVICE=""
STORE_SIZE=""
DEFAULT_STORE_SIZE="56G"
STORE_IMAGE="/var/lib/nimbalyst-runner/store.img"
LOG_OTLP_URL=""
LOG_OTLP_AUTH_SRC=""
LOG_OTLP_STREAM=""
METRICS_OTLP_URL=""
UPGRADE=0
AUTO_UPDATE=""
SOURCE_DIR=""
TEST_SKIP_SYSTEM="${NIMBALYST_RUNNER_TEST_SKIP_SYSTEM:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
INSTALL_DIR="/opt/nimbalyst-runner"
RELEASES_DIR="$INSTALL_DIR/releases"
CURRENT_LINK="$INSTALL_DIR/current"
PREVIOUS_LINK="$INSTALL_DIR/previous"
SESSION_HOST_DIR="$INSTALL_DIR/session-host"
CONFIG_DIR="/etc/nimbalyst-runner"
ENV_FILE="$CONFIG_DIR/runner.env"
SIGNERS_FILE="$CONFIG_DIR/release-signers"
LOG_OTLP_AUTH_FILE="$CONFIG_DIR/otlp-auth"
UNIT_FILE="/etc/systemd/system/nimbalyst-runner.service"
UPDATER_DIR="/usr/local/lib/nimbalyst-runner"
UPDATE_UNIT="/etc/systemd/system/nimbalyst-runner-update.service"
UPDATE_TIMER="/etc/systemd/system/nimbalyst-runner-update.timer"
# Set by resolve_release: the version being installed and where its files are.
VERSION=""
SRC_DIR=""

log() { printf '[install] %s\n' "$*"; }
die() { printf '[install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: install-runner.sh [options]
  --control-url URL     control server URL the daemon dials (ws:// or wss://); required on first install
  --token-file PATH     file holding this runner's token; required on first install
  --name NAME           runner name shown in Nimbalyst (default: the configured name, else hostname)
  --isolation MODE      kata (default) or runc (local testing only; never untrusted code)
  --mirror-port PORT    port of the pull-through registry mirror on docker0 (default 5000)
  --vm-cpus N           session VM CPUs when the repo's devcontainer.json sets no hostRequirements (default 2)
  --vm-memory-mb N      session VM memory in MiB when the repo sets none (default 4096)
  --vm-max-cpus N       most CPUs a repo's hostRequirements can get (default 6)
  --vm-max-memory-mb N  most memory in MiB a repo's hostRequirements can get (default 12288)
  --registry-cache-max-gb N
                        size cap of the registry mirror's Docker Hub cache in GB; the oldest blobs
                        are evicted above it (default 30)
  --kata-version VER    Kata Containers release, e.g. 3.x.y (default: the release's versions.env)
  --source DIR          install from a packages/runner checkout as version "dev" (development)
  --upgrade             updater mode: keep all configuration, never touch the store, do not
                        restart the daemon; requires an existing install
  --auto-update         enable the update timer (default for release installs)
  --no-auto-update      disable the update timer (default for --source installs)
  --store-device DEV    block device for the disk store; formatted XFS (reflink) and mounted at
                        /var/lib/nimbalyst-runner/store. ERASES the device unless it already holds XFS
  --store-size SIZE     without --store-device: how large the XFS image file that holds the disk store
                        instead can get (default 56G; it takes only the space it uses). Given again
                        with a larger SIZE it enlarges the image, also while sessions run; it never
                        shrinks it, and refuses a SIZE that could leave the disk less than 15G free
  --log-otlp-url URL    also ship the daemon's logs to this OTLP/HTTP logs endpoint, e.g.
                        https://logs.example.com/api/default/v1/logs (OpenObserve); "none" turns it off
  --log-otlp-auth-file PATH
                        file holding the endpoint's full Authorization header value
                        (e.g. "Basic <base64 email:token>"); copied to /etc/nimbalyst-runner/otlp-auth
  --log-otlp-stream NAME
                        stream (OpenObserve stream-name header; default nimbalyst_runner)
  --metrics-otlp-url URL
                        OTLP/HTTP metrics endpoint for host health metrics, e.g.
                        https://logs.example.com/api/default/v1/metrics; default: the logs URL with
                        /v1/logs replaced by /v1/metrics; "none" turns metrics off. Uses the
                        --log-otlp-auth-file credentials
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --control-url) CONTROL_URL="$2"; shift 2 ;;
    --token-file) TOKEN_FILE="$2"; shift 2 ;;
    --name) RUNNER_NAME="$2"; shift 2 ;;
    --isolation) ISOLATION="$2"; shift 2 ;;
    --mirror-port) MIRROR_PORT="$2"; shift 2 ;;
    --vm-cpus) VM_CPUS="$2"; shift 2 ;;
    --vm-memory-mb) VM_MEMORY_MB="$2"; shift 2 ;;
    --vm-max-cpus) VM_MAX_CPUS="$2"; shift 2 ;;
    --vm-max-memory-mb) VM_MAX_MEMORY_MB="$2"; shift 2 ;;
    --registry-cache-max-gb) REGISTRY_CACHE_MAX_GB="$2"; shift 2 ;;
    --kata-version) KATA_VERSION="$2"; shift 2 ;;
    --source) SOURCE_DIR="$(cd "$2" && pwd)"; shift 2 ;;
    --upgrade) UPGRADE=1; shift ;;
    --auto-update) AUTO_UPDATE=1; shift ;;
    --no-auto-update) AUTO_UPDATE=0; shift ;;
    --store-device) STORE_DEVICE="$2"; shift 2 ;;
    --store-size) STORE_SIZE="$2"; shift 2 ;;
    --log-otlp-url) LOG_OTLP_URL="$2"; shift 2 ;;
    --log-otlp-auth-file) LOG_OTLP_AUTH_SRC="$2"; shift 2 ;;
    --log-otlp-stream) LOG_OTLP_STREAM="$2"; shift 2 ;;
    --metrics-otlp-url) METRICS_OTLP_URL="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
done

# ---------- configuration and release ----------

SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

# A key from the existing runner.env.
previous_value() { sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | head -n1; }

# Later runs (and every --upgrade) keep what was configured unless a flag says otherwise.
load_previous() {
  if [ ! -f "$ENV_FILE" ]; then
    [ "$UPGRADE" -eq 0 ] || die "--upgrade needs an existing install ($ENV_FILE is missing)"
  else
    [ -n "$RUNNER_NAME" ] || RUNNER_NAME="$(previous_value RUNNER_NAME)"
    [ -n "$ISOLATION" ] || ISOLATION="$(previous_value ISOLATION)"
    if [ -z "$MIRROR_PORT" ]; then MIRROR_PORT="$(previous_value REGISTRY_MIRROR | sed -nE 's#^https?://[^/]+:([0-9]+).*#\1#p')"; fi
    [ -n "$AUTO_UPDATE" ] || AUTO_UPDATE="$(previous_value AUTO_UPDATE)"
    [ -n "$VM_CPUS" ] || VM_CPUS="$(previous_value SESSION_VM_CPUS)"
    [ -n "$VM_MEMORY_MB" ] || VM_MEMORY_MB="$(previous_value SESSION_VM_MEMORY_MB)"
    [ -n "$VM_MAX_CPUS" ] || VM_MAX_CPUS="$(previous_value SESSION_VM_MAX_CPUS)"
    [ -n "$VM_MAX_MEMORY_MB" ] || VM_MAX_MEMORY_MB="$(previous_value SESSION_VM_MAX_MEMORY_MB)"
    [ -n "$REGISTRY_CACHE_MAX_GB" ] || REGISTRY_CACHE_MAX_GB="$(previous_value REGISTRY_CACHE_MAX_GB)"
  fi
  RUNNER_NAME="${RUNNER_NAME:-$(hostname)}"
  ISOLATION="${ISOLATION:-kata}"
  MIRROR_PORT="${MIRROR_PORT:-5000}"
}

# Which version this run installs and where its files are: a release bundle (has a
# VERSION file) or a source checkout (version "dev").
resolve_release() {
  if [ -n "$SOURCE_DIR" ]; then
    VERSION="dev"; SRC_DIR="$SOURCE_DIR"
  elif [ -f "$BUNDLE_DIR/VERSION" ]; then
    VERSION="$(tr -d '[:space:]' < "$BUNDLE_DIR/VERSION")"
    [[ "$VERSION" =~ $SEMVER_RE ]] || die "$BUNDLE_DIR/VERSION holds an invalid version"
    SRC_DIR="$BUNDLE_DIR"
  else
    VERSION="dev"; SRC_DIR="$BUNDLE_DIR"
  fi
  [ -f "$SRC_DIR/src/daemon/main.ts" ] || die "$SRC_DIR does not look like packages/runner"
  [ -f "$SRC_DIR/dist/host.mjs" ] || die "$SRC_DIR has no dist/host.mjs; build it first: node packages/runner-host/build.mjs"
  if [ "$VERSION" != "dev" ] && [ ! -d "$SRC_DIR/node_modules" ]; then die "the release bundle in $SRC_DIR has no node_modules"; fi
  case "$AUTO_UPDATE" in
    1|0) ;;
    "") ;;
    *) die "AUTO_UPDATE in $ENV_FILE must be 1 or 0" ;;
  esac
  log "installing runner $VERSION from $SRC_DIR$([ "$UPGRADE" -eq 1 ] && echo ' (upgrade)')"
  read_pins "$SRC_DIR/versions.env"
}

# Pins from versions.env. A Kata or Claude Code version given by flag or environment wins;
# its pinned hash then applies only if the versions agree, else the upstream checksum is used.
read_pins() {
  local file="$1" key value
  local -A pin=()
  if [ -f "$file" ]; then
    while IFS='=' read -r key value; do
      case "$key" in NODE_VERSION|NODE_SHA256|KATA_VERSION|KATA_ASSET|KATA_SHA256|CLAUDE_SDK_VERSION|CLAUDE_SDK_INTEGRITY|GH_VERSION|GH_SHA256) ;; *) continue ;; esac
      [[ "$value" =~ ^[A-Za-z0-9.+/=_-]*$ ]] || die "versions.env: unexpected characters in $key"
      pin[$key]="$value"
    done < <(grep -E '^[A-Z0-9_]+=' "$file" | tr -d '\r')
  else
    log "warning: no versions.env in $SRC_DIR; Node, Kata and Claude Code are not pinned"
  fi
  NODE_VERSION="${pin[NODE_VERSION]:-}"
  NODE_SHA256="${pin[NODE_SHA256]:-}"
  KATA_VERSION="${KATA_VERSION:-${pin[KATA_VERSION]:-}}"
  if [ "$KATA_VERSION" = "${pin[KATA_VERSION]:-}" ]; then KATA_ASSET="${pin[KATA_ASSET]:-}"; KATA_SHA256="${pin[KATA_SHA256]:-}"; fi
  CLAUDE_SDK_VERSION="${CLAUDE_SDK_VERSION:-${pin[CLAUDE_SDK_VERSION]:-0.3.354}}"
  if [ "$CLAUDE_SDK_VERSION" = "${pin[CLAUDE_SDK_VERSION]:-}" ]; then CLAUDE_SDK_INTEGRITY="${pin[CLAUDE_SDK_INTEGRITY]:-}"; fi
  GH_VERSION="${pin[GH_VERSION]:-}"
  GH_SHA256="${pin[GH_SHA256]:-}"
  if [ -n "$NODE_VERSION" ]; then [[ "$NODE_VERSION" =~ $SEMVER_RE ]] || die "versions.env: NODE_VERSION must be X.Y.Z"; fi
  if [ -n "$KATA_VERSION" ]; then [[ "$KATA_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the Kata version must be X.Y.Z"; fi
  [[ "$CLAUDE_SDK_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the Claude Code SDK version must be X.Y.Z"
  if [ -n "$GH_VERSION" ]; then [[ "$GH_VERSION" =~ $SEMVER_RE ]] || die "versions.env: GH_VERSION must be X.Y.Z"; fi
  if [ -n "$GH_SHA256" ]; then [[ "$GH_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "versions.env: GH_SHA256 must be 64 lowercase hex characters"; fi
  log "pinned: node ${NODE_VERSION:-latest $NODE_MAJOR.x}, kata ${KATA_VERSION:-latest}, claude code $CLAUDE_SDK_VERSION, gh ${GH_VERSION:-none}"
}

# ---------- preflight ----------

preflight() {
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
  case "$ISOLATION" in kata|runc) ;; *) die "--isolation must be kata or runc" ;; esac
  if [ -n "$TEST_SKIP_SYSTEM" ]; then
    log "NIMBALYST_RUNNER_TEST_SKIP_SYSTEM is set: skipping every system step (tests only)"
  else
    [ "$(uname -m)" = "x86_64" ] || die "only x86_64 is supported (the Claude Code binary and Kata static release are amd64)"
    # In a subshell: os-release defines VERSION, which would overwrite the runner version.
    local os_id os_version os_name
    # shellcheck disable=SC1091
    os_id="$(. /etc/os-release && echo "${ID:-}")"
    # shellcheck disable=SC1091
    os_version="$(. /etc/os-release && echo "${VERSION_ID:-}")"
    # shellcheck disable=SC1091
    os_name="$(. /etc/os-release && echo "${PRETTY_NAME:-unknown}")"
    if [ "$os_id" != "ubuntu" ]; then die "this installer targets Ubuntu Server 26.04; found $os_name"; fi
    if [ "$os_version" != "26.04" ]; then log "warning: written for Ubuntu 26.04, found ${os_version:-unknown}"; fi
    if [ "$ISOLATION" = "kata" ]; then
      grep -Eq '(vmx|svm)' /proc/cpuinfo || die "the CPU exposes no vmx/svm flag: enable nested virtualization (Proxmox: CPU type 'host', nesting on)"
      [ -e /dev/kvm ] || die "/dev/kvm is missing: enable nested virtualization for this VM, or load kvm_intel/kvm_amd"
      [ -r /dev/kvm ] && [ -w /dev/kvm ] || die "/dev/kvm is not accessible"
      log "nested virtualization: /dev/kvm present"
    else
      log "ISOLATION=runc: session hosts will be privileged containers on this machine; never run untrusted code"
    fi
  fi
  if [ ! -f "$ENV_FILE" ]; then
    [ -n "$CONTROL_URL" ] || die "--control-url is required on first install"
    [ -n "$TOKEN_FILE" ] || die "--token-file is required on first install"
  fi
  if [ -n "$TOKEN_FILE" ]; then [ -s "$TOKEN_FILE" ] || die "token file $TOKEN_FILE is empty or missing"; fi
  if [ -n "$STORE_DEVICE" ]; then [ -b "$STORE_DEVICE" ] || die "--store-device $STORE_DEVICE is not a block device"; fi
  if [ -n "$LOG_OTLP_AUTH_SRC" ]; then [ -s "$LOG_OTLP_AUTH_SRC" ] || die "log auth file $LOG_OTLP_AUTH_SRC is empty or missing"; fi
  case "$LOG_OTLP_URL" in ""|none|http://*|https://*) ;; *) die "--log-otlp-url must be an http(s) URL or none" ;; esac
  case "$METRICS_OTLP_URL" in ""|none|http://*|https://*) ;; *) die "--metrics-otlp-url must be an http(s) URL or none" ;; esac
}

# ---------- packages ----------

# Only missing packages are installed, and --no-upgrade keeps installed ones as they are:
# upgrading docker.io would restart dockerd and every session host with it. Docker comes
# from the Ubuntu archive and is not pinned to a version.
install_base() {
  local wanted=(ca-certificates curl git jq xz-utils zstd openssl openssh-client iproute2 docker.io docker-buildx xfsprogs e2fsprogs util-linux)
  local missing=() pkg
  for pkg in "${wanted[@]}"; do
    [[ "$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)" == *"install ok installed"* ]] || missing+=("$pkg")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    log "apt packages: ${missing[*]}"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q
    apt-get install -y -q --no-upgrade "${missing[@]}"
  else
    log "apt packages present"
  fi
  systemctl enable --now docker
}

# ---------- disk store ----------

# Session disks and bases are sparse files cloned with reflink, so the store must
# be XFS with reflink=1. A dedicated device is mounted through fstab; otherwise a
# sparse XFS image file is loop-mounted by a systemd mount unit. Either way the
# mount is ordered before docker, whose session hosts bind store directories. The
# space freed in the image goes back to the system disk through the daemon's fstrim.
install_store() {
  mkdir -p "$STORE_DIR"
  local unit
  unit="$(systemd-escape -p --suffix=mount "$STORE_DIR")"
  # An upgrade never creates, formats or remounts the store, and neither does a later run
  # without --store-device once a store is mounted (it may be a device, not the image).
  if [ "$UPGRADE" -eq 1 ] || { [ -z "$STORE_DEVICE" ] && mountpoint -q "$STORE_DIR"; }; then
    if ! mountpoint -q "$STORE_DIR"; then
      log "the disk store is not mounted; trying its fstab entry or mount unit"
      mount "$STORE_DIR" 2>/dev/null || systemctl start "$unit" 2>/dev/null || true
    fi
    if mountpoint -q "$STORE_DIR"; then
      log "disk store mounted at $STORE_DIR"
      if [ "$UPGRADE" -eq 0 ] && [ -n "$STORE_SIZE" ]; then grow_store; fi
    else
      log "warning: the disk store is not mounted at $STORE_DIR; the daemon cannot start sessions until it is"
    fi
    return 0
  fi
  if [ -n "$STORE_DEVICE" ]; then
    if [ "$(blkid -o value -s TYPE "$STORE_DEVICE" 2>/dev/null || true)" != "xfs" ]; then
      log "formatting $STORE_DEVICE as XFS with reflink"
      mkfs.xfs -q -f -m reflink=1 "$STORE_DEVICE"
    fi
    local uuid
    uuid="$(blkid -o value -s UUID "$STORE_DEVICE")"
    [ -n "$uuid" ] || die "no filesystem UUID on $STORE_DEVICE"
    if ! grep -q "UUID=$uuid" /etc/fstab; then
      echo "UUID=$uuid $STORE_DIR xfs defaults,nofail,x-systemd.before=docker.service 0 2" >> /etc/fstab
      log "added $STORE_DEVICE to /etc/fstab at $STORE_DIR"
    fi
    systemctl daemon-reload
    mountpoint -q "$STORE_DIR" || mount "$STORE_DIR"
  else
    if [ ! -f "$STORE_IMAGE" ]; then
      log "creating the disk store image $STORE_IMAGE (${STORE_SIZE:-$DEFAULT_STORE_SIZE} sparse, XFS with reflink)"
      truncate -s "${STORE_SIZE:-$DEFAULT_STORE_SIZE}" "$STORE_IMAGE"
      mkfs.xfs -q -f -m reflink=1 "$STORE_IMAGE"
    fi
    cat > "/etc/systemd/system/$unit" <<EOF
[Unit]
Description=Nimbalyst runner disk store
Before=docker.service nimbalyst-runner.service

[Mount]
What=${STORE_IMAGE}
Where=${STORE_DIR}
Type=xfs
Options=loop

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable --now "$unit" >/dev/null
  fi
  mountpoint -q "$STORE_DIR" || die "the disk store is not mounted at $STORE_DIR"
  [ "$(stat -f -c %T "$STORE_DIR")" = "xfs" ] || die "$STORE_DIR is not XFS"
  if [ -n "$STORE_SIZE" ]; then grow_store; fi
  local probe="$STORE_DIR/.install-reflink-probe"
  echo probe > "$probe"
  if cp --reflink=always "$probe" "$probe.clone" 2>/dev/null; then
    log "disk store supports reflink"
  else
    log "warning: $STORE_DIR has no reflink support (an XFS made without -m reflink=1?); the runner will hold no bases"
  fi
  rm -f "$probe" "$probe.clone"
  log "disk store mounted at $STORE_DIR ($(df -h --output=size "$STORE_DIR" | tail -n1 | tr -d ' '))"
}

# Enlarges the mounted store image to --store-size, then the loop device and the XFS
# in it, which also completes a run that was interrupted in between. The image takes
# space as sessions use it, so the disk must have room for all of it: running out there
# would stop the whole machine, not only the sessions.
grow_store() {
  local loop image probe want current allocated free
  local gib=$((1024 * 1024 * 1024)) reserve=$((15 * 1024 * 1024 * 1024))
  loop="$(findmnt -n -o SOURCE --mountpoint "$STORE_DIR")"
  image="$(losetup -n -O BACK-FILE "$loop" 2>/dev/null || true)"
  if ! [ "$image" -ef "$STORE_IMAGE" ]; then
    log "warning: --store-size has no effect: the disk store is on $loop, not in the image $STORE_IMAGE"
    return 0
  fi
  # truncate reads the size, as when it makes the image; a leading sign would mean "change by".
  [[ "$STORE_SIZE" =~ ^[0-9] ]] || die "--store-size must be a size such as 90G"
  probe="$(mktemp)"
  truncate -s "$STORE_SIZE" "$probe" || die "--store-size must be a size such as 90G"
  want="$(stat -c %s "$probe")"
  rm -f "$probe"
  current="$(stat -c %s "$STORE_IMAGE")"
  if [ "$want" -lt "$current" ]; then
    log "the disk store image stays at $((current / gib))G: it is never made smaller"
  elif [ "$want" -gt "$current" ]; then
    allocated=$(($(stat -c '%b * %B' "$STORE_IMAGE")))
    free="$(df -B1 --output=avail "$STORE_IMAGE" | tail -n1 | tr -d ' ')"
    local fits=$((allocated + free - reserve))
    if [ "$want" -gt "$fits" ]; then
      local advice="no larger size fits on this disk"
      if [ "$((fits / gib))" -gt "$((current / gib))" ]; then advice="the largest size that fits is $((fits / gib))G"; fi
      die "a disk store of $((want / gib))G could fill the disk it is on: the image takes $((allocated / gib))G now and could take $(((want - allocated) / gib))G more, the disk has $((free / gib))G free, and $((reserve / gib))G of that must stay free; $advice"
    fi
    log "enlarging the disk store image from $((current / gib))G to $((want / gib))G"
    truncate -s ">$want" "$STORE_IMAGE"
  fi
  losetup -c "$loop"
  xfs_growfs "$STORE_DIR" >/dev/null
}

# The exact NODE_VERSION from versions.env (the official tarball, checked against the
# pinned sha256), unpacked into /opt/node-v<version>-linux-x64. Earlier versions stay
# there, so a rollback only moves the symlinks back. Without a pin: the latest 24.x.
install_node() {
  local current=""
  if command -v node >/dev/null 2>&1; then current="$(node -p 'process.versions.node')"; fi
  if [ -z "$NODE_VERSION" ]; then
    if [ "${current%%.*}" = "$NODE_MAJOR" ]; then log "node v$current present"; return; fi
  elif [ "$current" = "$NODE_VERSION" ]; then
    log "node v$current present"; return
  fi
  local base file
  local tmp
  tmp="$(mktemp -d)"
  if [ -n "$NODE_VERSION" ]; then
    base="https://nodejs.org/dist/v${NODE_VERSION}"
    file="node-v${NODE_VERSION}-linux-x64.tar.xz"
  else
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
    curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    file="$(grep -Eo "node-v${NODE_MAJOR}\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz" "$tmp/SHASUMS256.txt" | head -n1)"
    [ -n "$file" ] || die "no linux-x64 tarball in $base/SHASUMS256.txt"
  fi
  local unpacked="/opt/${file%.tar.xz}"
  if [ -x "$unpacked/bin/node" ] && [ "$("$unpacked/bin/node" -p 'process.versions.node')" = "${NODE_VERSION:-none}" ]; then
    log "node v$NODE_VERSION already unpacked in $unpacked"
  else
    log "installing Node ${NODE_VERSION:-$NODE_MAJOR.x} (official tarball, checksum verified)"
    curl -fsSL "$base/$file" -o "$tmp/$file"
    if [ -n "$NODE_SHA256" ]; then
      echo "$NODE_SHA256  $tmp/$file" | sha256sum -c --quiet - || die "node tarball does not match the pinned NODE_SHA256"
    else
      [ -f "$tmp/SHASUMS256.txt" ] || curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
      (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -) || die "node tarball checksum mismatch"
    fi
    rm -rf "${unpacked:?}"
    tar -C /opt -xJf "$tmp/$file"
  fi
  ln -sfn "$unpacked/bin/node" /usr/local/bin/node
  ln -sfn "$unpacked/bin/npm" /usr/local/bin/npm
  rm -rf "$tmp"
  log "node $(node --version) installed"
}

KATA_CHANGED=0
# The pinned KATA_VERSION (static release, checked against KATA_SHA256) into /opt/kata.
# The installed version is recorded in /etc/nimbalyst-runner/kata-version. A new version
# is unpacked beside the old one and swapped in, so no files of the old one linger.
install_kata() {
  [ "$ISOLATION" = "kata" ] || return 0
  local marker="$CONFIG_DIR/kata-version" installed=""
  installed="$(cat "$marker" 2>/dev/null || true)"
  # An install from before the marker existed: take the version kata-runtime reports.
  if [ -x /opt/kata/bin/containerd-shim-kata-v2 ] && [ -z "$installed" ] && [ -n "$KATA_VERSION" ] \
     && [[ "$(/opt/kata/bin/kata-runtime --version 2>/dev/null | head -n1 || true)" == *[^0-9.]"$KATA_VERSION" ]]; then
    installed="$KATA_VERSION"
    mkdir -p "$CONFIG_DIR"
    echo "$installed" > "$marker"
  fi
  if [ -x /opt/kata/bin/containerd-shim-kata-v2 ] && { [ -z "$KATA_VERSION" ] || [ "$installed" = "$KATA_VERSION" ]; }; then
    log "kata present: $(/opt/kata/bin/kata-runtime --version 2>/dev/null | head -n1 || echo unknown)"
  else
    if [ -z "$KATA_VERSION" ]; then
      KATA_VERSION="$(curl -fsSL https://api.github.com/repos/kata-containers/kata-containers/releases/latest | jq -r .tag_name)"
    fi
    [ -n "$KATA_VERSION" ] && [ "$KATA_VERSION" != "null" ] || die "could not determine the Kata release; pass --kata-version"
    local asset="$KATA_ASSET" sha="$KATA_SHA256"
    if [ -z "$sha" ]; then
      # Not pinned (a --kata-version override): take the asset name and digest GitHub reports.
      local release
      release="$(curl -fsSL "https://api.github.com/repos/kata-containers/kata-containers/releases/tags/${KATA_VERSION}")" || die "no Kata release $KATA_VERSION"
      if [ -z "$asset" ]; then
        asset="$(printf '%s' "$release" | jq -r --arg v "$KATA_VERSION" '[.assets[].name | select(. == "kata-static-\($v)-amd64.tar.zst" or . == "kata-static-\($v)-amd64.tar.xz")][0] // empty')"
      fi
      [ -n "$asset" ] || die "Kata $KATA_VERSION has no amd64 static tarball"
      sha="$(printf '%s' "$release" | jq -r --arg a "$asset" '.assets[] | select(.name == $a) | .digest // empty' | sed 's/^sha256://')"
    fi
    log "installing Kata Containers $KATA_VERSION ($asset, into /opt/kata)"
    local url="https://github.com/kata-containers/kata-containers/releases/download/${KATA_VERSION}/${asset}"
    local tmp
    tmp="$(mktemp -d /opt/.kata-install.XXXXXX)"
    curl -fsSL "$url" -o "$tmp/$asset"
    if [ -n "$sha" ]; then
      echo "$sha  $tmp/$asset" | sha256sum -c --quiet - || die "the Kata tarball does not match its sha256"
    else
      log "warning: GitHub reports no checksum for $asset; continuing without verification"
    fi
    mkdir -p "$tmp/root"
    case "$asset" in
      *.tar.zst) tar --zstd -C "$tmp/root" -xf "$tmp/$asset" ;;
      *.tar.xz) tar -C "$tmp/root" -xJf "$tmp/$asset" ;;
      *) die "unknown Kata archive format: $asset" ;;
    esac
    [ -x "$tmp/root/opt/kata/bin/containerd-shim-kata-v2" ] || die "the Kata tarball has no opt/kata/bin/containerd-shim-kata-v2"
    rm -rf /opt/kata.previous
    if [ -d /opt/kata ]; then mv /opt/kata /opt/kata.previous; fi
    mv "$tmp/root/opt/kata" /opt/kata
    rm -rf /opt/kata.previous "$tmp"
    mkdir -p "$CONFIG_DIR"
    echo "$KATA_VERSION" > "$marker"
    KATA_CHANGED=1
  fi
  ln -sfn /opt/kata/bin/containerd-shim-kata-v2 /usr/local/bin/containerd-shim-kata-v2
  ln -sfn /opt/kata/bin/kata-runtime /usr/local/bin/kata-runtime

  # For containerd's CRI clients only: dockerd ignores this setting, which is why session
  # hosts never use --privileged under Kata (see the smoke test below).
  mkdir -p /etc/containerd
  if [ ! -f /etc/containerd/config.toml ]; then containerd config default > /etc/containerd/config.toml; fi
  if ! grep -q 'runtimes.kata\]' /etc/containerd/config.toml; then
    log "registering the kata runtime with containerd (privileged_without_host_devices = true)"
    cat >> /etc/containerd/config.toml <<'EOF'

# Added by the Nimbalyst runner installer.
[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.kata]
  runtime_type = "io.containerd.kata.v2"
  privileged_without_host_devices = true
EOF
    systemctl restart containerd
  fi
  kata_size_annotations
  if [ "$UPGRADE" -eq 1 ] && [ "$KATA_CHANGED" -eq 0 ] && [ "$KATA_SIZE_CHANGED" -eq 0 ]; then
    log "kata unchanged; skipping the smoke test"
    kata_give_back
    return 0
  fi
  if ! /usr/local/bin/kata-runtime check --no-network-checks >/dev/null 2>&1; then
    log "warning: 'kata-runtime check' reported problems; run it by hand to see them"
  fi
  # Smoke test: a Kata container started with the session host's flags (KATA_HOST_PRIVILEGES
  # in src/daemon/containers.ts; never --privileged, which makes Docker pass every runner
  # device in) must boot and must not see the runner's block devices.
  local host_disks
  host_disks="$(lsblk -dn -o NAME | tr '\n' ' ')"
  local seen
  seen="$(docker run --rm --runtime io.containerd.kata.v2 \
    --cap-add ALL \
    --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
    --device-cgroup-rule 'b *:* rwm' --device-cgroup-rule 'c *:* rwm' \
    alpine:3 ls /dev 2>&1 | tr '\n' ' ')" || { rm -f "$KATA_SIZE_DROPIN"; die "a Kata container failed to start: $seen"; }
  for disk in $host_disks; do
    case " $seen " in *" $disk "*) log "warning: runner device /dev/$disk is visible inside a Kata container; session VMs must never see the runner's disks" ;; esac
  done
  # A VM started with the size annotations must have exactly that many vCPUs and at most that
  # much memory (the guest kernel keeps a little of it), not Kata's default size on top.
  # A failure removes the drop-in, so the next run writes it again and repeats this check
  # instead of skipping it as unchanged.
  local size size_err vcpus mem_kb
  size_err="$(mktemp)"
  size="$(docker run --rm --runtime io.containerd.kata.v2 \
    --annotation io.katacontainers.config.hypervisor.default_vcpus=2 \
    --annotation io.katacontainers.config.hypervisor.default_memory=1024 \
    alpine:3 sh -c 'nproc; sed -n "s/^MemTotal: *\([0-9]*\) kB/\1/p" /proc/meminfo' 2>"$size_err" | tr '\n' ' ')" \
    || { rm -f "$KATA_SIZE_DROPIN"; die "a sized Kata VM failed to start: $(cat "$size_err")"; }
  rm -f "$size_err"
  read -r vcpus mem_kb _ <<<"$size"
  if [ "$vcpus" != 2 ] || ! [[ "$mem_kb" =~ ^[0-9]+$ ]] || [ "$mem_kb" -gt 1048576 ] || [ "$mem_kb" -lt 786432 ]; then
    rm -f "$KATA_SIZE_DROPIN"
    die "a Kata VM sized 2 vCPUs and 1024 MiB reported $vcpus vCPUs and $mem_kb kB MemTotal"
  fi
  log "kata smoke test passed"
  kata_give_back
}

GIVES_BACK_SINCE=""
# Session VMs return memory they no longer use to the runner (Kata's reclaim_guest_freed_memory:
# a balloon device with free page reporting), which lets the daemon start more of them than
# could all use their full size at once. That is only safe if it works here, so it is tried:
# a VM fills 400 MB, frees it, and its hypervisor has to hold less afterwards. When it does not,
# the setting goes away again and the daemon counts every VM with its full size. Nothing else
# depends on it, so a failure never ends the install. GIVES_BACK_SINCE is the time from which
# on every VM starts with the setting; the daemon treats older VMs as before.
kata_give_back() {
  local config section dropin wanted cid pid full=0 now=0
  config=/etc/kata-containers/configuration.toml
  [ -f "$config" ] || config=/opt/kata/share/defaults/kata-containers/configuration.toml
  config="$(readlink -f "$config")"
  section="$(grep -m1 -oE '^\[hypervisor\.[A-Za-z0-9_-]+\]' "$config" || true)"
  dropin="$(dirname "$config")/config.d/60-nimbalyst-give-back.toml"
  wanted="# Written by the Nimbalyst runner installer (kata_give_back): session VMs return unused memory.
$section
reclaim_guest_freed_memory = true"
  if [ "$KATA_CHANGED" -eq 0 ] && [ "$(cat "$dropin" 2>/dev/null || true)" = "$wanted" ]; then
    GIVES_BACK_SINCE="$(previous_value SESSION_VM_GIVES_BACK_SINCE)"
    if [ -n "$GIVES_BACK_SINCE" ]; then return 0; fi
  fi
  mkdir -p "$(dirname "$dropin")"
  printf '%s\n' "$wanted" > "$dropin"
  GIVES_BACK_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cid="$(docker run -d --rm --runtime io.containerd.kata.v2 --tmpfs /fill:size=600m \
    --annotation io.katacontainers.config.hypervisor.default_memory=1024 \
    alpine:3 sh -c 'dd if=/dev/zero of=/fill/x bs=1M count=400 2>/dev/null; sleep 6; rm /fill/x; sleep 60' 2>/dev/null)" || cid=""
  if [ -n "$cid" ]; then
    # Kata names the hypervisor process after the container.
    pid="$(pgrep -f "sandbox-$cid" | head -n1 || true)"
    for _ in $(seq 1 30); do
      now="$(awk '/^VmRSS:/ {print $2}' "/proc/${pid:-none}/status" 2>/dev/null || true)"
      now="${now:-0}"
      if [ "$now" -gt "$full" ]; then full="$now"; fi
      if [ "$now" -gt 0 ] && [ "$full" -gt 400000 ] && [ "$now" -lt $((full - 200000)) ]; then break; fi
      sleep 1
    done
    docker rm -f "$cid" >/dev/null 2>&1 || true
  fi
  if [ "$now" -gt 0 ] && [ "$full" -gt 400000 ] && [ "$now" -lt $((full - 200000)) ]; then
    log "kata: session VMs give unused memory back ($((full / 1024)) MiB held, then $((now / 1024)) MiB)"
  else
    rm -f "$dropin"
    GIVES_BACK_SINCE=""
    log "warning: a Kata VM did not give memory back ($((full / 1024)) MiB held, then $((now / 1024)) MiB); every session VM is counted with its full size"
  fi
}

KATA_SIZE_CHANGED=0 KATA_SIZE_DROPIN=""
# Session VM size (sessionHostRunArgs in src/daemon/containers.ts): the daemon sets each
# session VM's vCPUs and memory with Kata's default_vcpus and default_memory annotations, so
# the VM is exactly the size the repo asks for. (`docker run --cpus/--memory` would be
# hot-plugged on top of Kata's default VM of 1 vCPU and 2048 MiB.) Kata refuses an annotation
# its config does not enable, so a drop-in adds both to the hypervisor's enable_annotations.
# A drop-in replaces the whole list, so the shipped entries are copied in. Checked on every
# run: a Kata upgrade replaces /opt/kata, drop-in included.
kata_size_annotations() {
  local config section line list wanted
  config=/etc/kata-containers/configuration.toml
  [ -f "$config" ] || config=/opt/kata/share/defaults/kata-containers/configuration.toml
  config="$(readlink -f "$config")"
  [ -f "$config" ] || die "no Kata configuration at $config"
  section="$(grep -m1 -oE '^\[hypervisor\.[A-Za-z0-9_-]+\]' "$config")" || die "no [hypervisor.*] section in $config"
  line="$(grep -m1 -E '^[[:space:]]*enable_annotations[[:space:]]*=' "$config" || true)"
  list="$(printf '%s' "$line" | sed -nE 's/^[^[]*\[(.*)\][[:space:]]*$/\1/p')"
  list="${list:+$list, }\"^default_vcpus\$\", \"^default_memory\$\""
  KATA_SIZE_DROPIN="$(dirname "$config")/config.d/50-nimbalyst-session-size.toml"
  wanted="# Written by the Nimbalyst runner installer (kata_size_annotations): session VM size.
$section
enable_annotations = [$list]"
  if [ "$(cat "$KATA_SIZE_DROPIN" 2>/dev/null || true)" != "$wanted" ]; then
    mkdir -p "$(dirname "$KATA_SIZE_DROPIN")"
    printf '%s\n' "$wanted" > "$KATA_SIZE_DROPIN"
    log "kata: enabled the session VM size annotations in $KATA_SIZE_DROPIN"
    KATA_SIZE_CHANGED=1
  fi
}

# ---------- registry mirror ----------

MIRROR_URL=""
install_mirror() {
  local bridge
  bridge="$(ip -4 -o addr show docker0 | awk '{print $4}' | cut -d/ -f1)"
  [ -n "$bridge" ] || die "docker0 has no IPv4 address; is Docker running?"
  MIRROR_URL="http://${bridge}:${MIRROR_PORT}"
  if docker inspect nim-registry-mirror >/dev/null 2>&1; then
    log "registry mirror present ($MIRROR_URL)"
    docker start nim-registry-mirror >/dev/null
  else
    log "starting the pull-through registry mirror on $MIRROR_URL (bridge only, not the LAN)"
    docker run -d --restart=always --name nim-registry-mirror \
      -p "${bridge}:${MIRROR_PORT}:5000" \
      -v nim-registry-mirror:/var/lib/registry \
      -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io \
      registry:2 >/dev/null
  fi
  open_mirror_in_ufw "$bridge"
  check_mirror
}

# A container's connection to the host's own docker0 address is local delivery (UFW's
# INPUT chain), not forwarded through Docker's rules, so UFW's default inbound deny drops
# it silently and every pull through the mirror hangs until it times out. Allow exactly
# that: in on docker0, to the mirror's address and port. Nothing is opened to the LAN.
# Runs on --upgrade too, so existing runners get the rule with their next update.
open_mirror_in_ufw() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw status 2>/dev/null | grep '^Status: active' >/dev/null || return 0
  ufw allow in on docker0 to "$1" port "$MIRROR_PORT" proto tcp comment 'nimbalyst registry mirror' >/dev/null
  log "ufw: docker0 may reach the registry mirror ($1:$MIRROR_PORT/tcp)"
}

# Session pulls go through the mirror; check that a container on docker0 reaches it.
check_mirror() {
  local i
  for i in 1 2 3 4 5; do
    if docker run --rm alpine:3 wget -q -O /dev/null -T 5 "$MIRROR_URL/v2/" >/dev/null 2>&1; then
      log "containers reach the registry mirror ($MIRROR_URL)"
      return 0
    fi
    sleep 2
  done
  log "warning: a container cannot reach the registry mirror at $MIRROR_URL; sessions pull from Docker Hub instead (check the host firewall for traffic from docker0 to that port)"
}

# ---------- daemon ----------

# Points `current` (and `previous`, when the version changes) at releases/<version>.
switch_current() {
  local target="$RELEASES_DIR/$VERSION" old=""
  old="$(readlink -f "$CURRENT_LINK" 2>/dev/null || true)"
  if [ "$old" = "$target" ]; then return 0; fi
  if [ -n "$old" ] && [ -d "$old" ]; then
    ln -sfn "$old" "$INSTALL_DIR/.previous.tmp"
    mv -T "$INSTALL_DIR/.previous.tmp" "$PREVIOUS_LINK"
  fi
  ln -sfn "$target" "$INSTALL_DIR/.current.tmp"
  mv -T "$INSTALL_DIR/.current.tmp" "$CURRENT_LINK"
  log "$CURRENT_LINK -> $target"
}

# Keeps current, previous and the newest other release that was never rolled back;
# removes the rest. Same rule as update-runner.sh.
prune_releases() {
  local cur prev extra dir v bad="/var/lib/nimbalyst-runner/update/bad-versions"
  cur="$(basename "$(readlink -f "$CURRENT_LINK" 2>/dev/null || echo none)")"
  prev="$(basename "$(readlink -f "$PREVIOUS_LINK" 2>/dev/null || echo none)")"
  extra="$(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%f\n' | grep -vxF -e "$cur" -e "$prev" | { if [ -s "$bad" ]; then grep -vxFf "$bad"; else cat; fi; } | sort -V | tail -n1 || true)"
  for dir in "$RELEASES_DIR"/*/; do
    [ -d "$dir" ] || continue
    v="$(basename "$dir")"
    case "$v" in "$cur"|"$prev"|"$extra") continue ;; esac
    log "removing old release $v"
    rm -rf "${RELEASES_DIR:?}/$v"
  done
}

# The runner's files into releases/<version>. A release bundle is used in place (install.sh
# and the updater unpack it there) or copied there; a source checkout becomes releases/dev,
# with its production dependencies installed by npm (release bundles carry node_modules).
install_release() {
  local dest="$RELEASES_DIR/$VERSION"
  mkdir -p "$RELEASES_DIR"
  if [ "$VERSION" = "dev" ] && [ "$(cd "$SRC_DIR" && pwd -P)" = "$(cd "$dest" 2>/dev/null && pwd -P || echo none)" ]; then
    log "release dev is already in $dest"
  elif [ "$VERSION" = "dev" ]; then
    log "installing the source checkout $SRC_DIR as release dev"
    local staging="$RELEASES_DIR/.staging-dev-$$"
    rm -rf "$staging"
    mkdir -p "$staging"
    cp -R "$SRC_DIR/src" "$SRC_DIR/docker" "$SRC_DIR/installer" "$SRC_DIR/package.json" "$staging/"
    install -D -m 0644 "$SRC_DIR/dist/host.mjs" "$staging/dist/host.mjs"
    for f in versions.env README.md; do if [ -f "$SRC_DIR/$f" ]; then cp "$SRC_DIR/$f" "$staging/"; fi; done
    find "$staging" -type d -name __tests__ -prune -exec rm -rf {} +
    find "$staging" -type f \( -name '*.sh' -o -name '*.env' \) -exec sed -i 's/\r$//' {} +
    if [ -z "$TEST_SKIP_SYSTEM" ]; then
      (cd "$staging" && npm install --omit=dev --no-audit --no-fund --silent)
    fi
    rm -rf "$dest"
    mv -T "$staging" "$dest"
  elif [ "$(cd "$SRC_DIR" && pwd -P)" != "$(cd "$dest" 2>/dev/null && pwd -P || echo none)" ]; then
    if [ -f "$dest/VERSION" ] && [ "$(tr -d '[:space:]' < "$dest/VERSION")" = "$VERSION" ]; then
      log "release $VERSION is already in $dest"
    else
      log "copying release $VERSION into $dest"
      local staging="$RELEASES_DIR/.staging-$VERSION-$$"
      rm -rf "$staging"
      cp -a "$SRC_DIR" "$staging"
      rm -rf "$dest"
      mv -T "$staging" "$dest"
    fi
  fi
  # The pre-release layout kept the daemon directly in /opt/nimbalyst-runner.
  local legacy
  for legacy in src package.json package-lock.json node_modules; do
    if [ -e "$INSTALL_DIR/$legacy" ] && [ ! -L "$INSTALL_DIR/$legacy" ]; then
      log "removing $INSTALL_DIR/$legacy from the old layout"
      rm -rf "${INSTALL_DIR:?}/$legacy"
    fi
  done
  switch_current
  prune_releases
}

# Session host build context; the daemon builds nim-session-host:<hash> from it on first
# use. It stays at /opt/nimbalyst-runner/session-host (outside the releases) so the large
# Claude Code binary is fetched once per version, not once per release.
install_session_host() {
  local ctx="$SESSION_HOST_DIR"
  local from="$RELEASES_DIR/$VERSION/docker"
  mkdir -p "$ctx"
  cp "$from/session-host.Dockerfile" "$from/session-host-entrypoint.sh" "$from/nim-session-setup.mjs" "$from/nim-browser.sh" "$ctx/"
  sed -i 's/\r$//' "$ctx/session-host-entrypoint.sh" "$ctx/nim-session-setup.mjs" "$ctx/nim-browser.sh"
  [ -z "$TEST_SKIP_SYSTEM" ] || return 0
  # The daemon hashes every file in the context into the image tag, so the version marker lives elsewhere.
  mkdir -p "$CONFIG_DIR"
  if [ ! -x "$ctx/claude" ] || [ "$(cat "$CONFIG_DIR/claude-version" 2>/dev/null)" != "$CLAUDE_SDK_VERSION" ]; then
    log "fetching the Claude Code binary (@anthropic-ai/claude-agent-sdk-linux-x64@$CLAUDE_SDK_VERSION)"
    local tmp integrity
    tmp="$(mktemp -d)"
    local pkg_url="https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64"
    integrity="$CLAUDE_SDK_INTEGRITY"
    if [ -z "$integrity" ]; then
      integrity="$(curl -fsSL "$pkg_url/$CLAUDE_SDK_VERSION" | jq -r '.dist.integrity // empty')"
      [ -n "$integrity" ] || die "the npm registry reports no integrity for claude-agent-sdk-linux-x64@$CLAUDE_SDK_VERSION"
    fi
    curl -fsSL "$pkg_url/-/claude-agent-sdk-linux-x64-${CLAUDE_SDK_VERSION}.tgz" -o "$tmp/claude.tgz"
    [ "sha512-$(openssl dgst -sha512 -binary "$tmp/claude.tgz" | base64 -w0)" = "$integrity" ] || die "the Claude Code package does not match its integrity value"
    tar -xzf "$tmp/claude.tgz" -C "$tmp"
    [ -f "$tmp/package/claude" ] || die "the package has no claude binary"
    install -m 0755 "$tmp/package/claude" "$ctx/claude.tmp"
    mv -f "$ctx/claude.tmp" "$ctx/claude"
    echo "$CLAUDE_SDK_VERSION" > "$CONFIG_DIR/claude-version"
    rm -rf "$tmp"
  fi
  # The GitHub CLI, mounted into every dev container at /opt/nimbalyst/bin/gh. A static
  # binary, so the same file serves the session host and any dev container image.
  [ -n "$GH_VERSION" ] && [ -n "$GH_SHA256" ] || die "versions.env pins no GitHub CLI (GH_VERSION, GH_SHA256); the session host image needs it"
  if [ ! -x "$ctx/gh" ] || [ "$(cat "$CONFIG_DIR/gh-version" 2>/dev/null)" != "$GH_VERSION" ]; then
    log "fetching the GitHub CLI $GH_VERSION"
    local gh_tmp gh_asset="gh_${GH_VERSION}_linux_amd64"
    gh_tmp="$(mktemp -d)"
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${gh_asset}.tar.gz" -o "$gh_tmp/gh.tar.gz"
    echo "$GH_SHA256  $gh_tmp/gh.tar.gz" | sha256sum -c --quiet - || die "the GitHub CLI tarball does not match the pinned GH_SHA256"
    tar -xzf "$gh_tmp/gh.tar.gz" -C "$gh_tmp"
    [ -f "$gh_tmp/$gh_asset/bin/gh" ] || die "the GitHub CLI tarball has no $gh_asset/bin/gh"
    install -m 0755 "$gh_tmp/$gh_asset/bin/gh" "$ctx/gh.tmp"
    mv -f "$ctx/gh.tmp" "$ctx/gh"
    echo "$GH_VERSION" > "$CONFIG_DIR/gh-version"
    rm -rf "$gh_tmp"
  fi
  docker pull -q docker:dind >/dev/null
}

# The pinned release key the updater verifies manifests with. install.sh writes it; a
# later run never replaces it (rotating the key means running a new install.sh).
install_release_key() {
  [ -s "$SIGNERS_FILE" ] && return 0
  local src="$RELEASES_DIR/$VERSION/installer/release-signers"
  if [ -f "$src" ] && grep -q '^runner-release ' "$src"; then
    mkdir -p "$CONFIG_DIR"
    install -m 0644 "$src" "$SIGNERS_FILE"
    log "pinned the release key from $src in $SIGNERS_FILE"
  fi
}

# The updater script and its timer. Enabled for release installs (--no-auto-update turns
# it off), off for source installs unless --auto-update.
install_updater() {
  local enable="$AUTO_UPDATE"
  if [ -z "$enable" ]; then
    if [ "$VERSION" = "dev" ]; then enable=0; else enable=1; fi
  fi
  if [ "$enable" = "1" ] && [ ! -s "$SIGNERS_FILE" ]; then
    die "auto-update needs the release key in $SIGNERS_FILE; install from a release with install.sh, or pass --no-auto-update"
  fi
  mkdir -p "$UPDATER_DIR"
  # A new file and a rename: a running updater keeps reading the script it started with.
  install -m 0755 "$RELEASES_DIR/$VERSION/installer/update-runner.sh" "$UPDATER_DIR/.update-runner.sh.tmp"
  mv -f "$UPDATER_DIR/.update-runner.sh.tmp" "$UPDATER_DIR/update-runner.sh"
  cat > "$UPDATE_UNIT" <<EOF
[Unit]
Description=Nimbalyst runner updater (signed releases, applied when idle or when asked not to wait)
Documentation=file://${CURRENT_LINK}/installer/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${UPDATER_DIR}/update-runner.sh
TimeoutStartSec=2h
EOF
  cat > "$UPDATE_TIMER" <<EOF
[Unit]
Description=Check for Nimbalyst runner updates every 15 minutes

[Timer]
OnBootSec=10min
OnUnitActiveSec=15min
RandomizedDelaySec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  if [ "$enable" = "1" ]; then
    systemctl enable --now nimbalyst-runner-update.timer >/dev/null 2>&1 || systemctl enable nimbalyst-runner-update.timer >/dev/null
    log "auto-update on: nimbalyst-runner-update.timer checks every 15 minutes (journalctl -u nimbalyst-runner-update)"
  else
    systemctl disable --now nimbalyst-runner-update.timer >/dev/null 2>&1 || true
    log "auto-update off"
  fi
}

write_env() {
  mkdir -p "$CONFIG_DIR"
  chmod 0700 "$CONFIG_DIR"
  local token=""
  if [ -n "$TOKEN_FILE" ]; then token="$(tr -d '\r\n' < "$TOKEN_FILE")"; fi
  # Keep what was configured before unless a new value was passed.
  local kept=""
  if [ -f "$ENV_FILE" ]; then
    [ -n "$CONTROL_URL" ] || CONTROL_URL="$(previous_value CONTROL_URL)"
    [ -n "$token" ] || token="$(previous_value RUNNER_TOKEN)"
    [ -n "$LOG_OTLP_URL" ] || LOG_OTLP_URL="$(previous_value LOG_OTLP_URL)"
    [ -n "$LOG_OTLP_STREAM" ] || LOG_OTLP_STREAM="$(previous_value LOG_OTLP_STREAM)"
    [ -n "$METRICS_OTLP_URL" ] || METRICS_OTLP_URL="$(previous_value LOG_OTLP_METRICS_URL)"
    [ -n "$MIRROR_URL" ] || MIRROR_URL="$(previous_value REGISTRY_MIRROR)"
    # Settings added by hand (e.g. DOCKER_DISK_BYTES) survive every rewrite.
    kept="$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE" | grep -vE '^(CONTROL_URL|RUNNER_TOKEN|RUNNER_NAME|ISOLATION|REGISTRY_MIRROR|SESSION_HOST_CONTEXT|DISK_PATH|STORE_DIR|LOG_LEVEL|LOG_OTLP_URL|LOG_OTLP_AUTH_FILE|LOG_OTLP_STREAM|LOG_OTLP_METRICS_URL|AUTO_UPDATE|SESSION_VM_CPUS|SESSION_VM_MEMORY_MB|SESSION_VM_MAX_CPUS|SESSION_VM_MAX_MEMORY_MB|SESSION_VM_GIVES_BACK_SINCE|REGISTRY_CACHE_MAX_GB)=' || true)"
  fi
  if [ "$LOG_OTLP_URL" = "none" ]; then LOG_OTLP_URL=""; fi
  # Metrics keep "none" literally: empty means "derive from LOG_OTLP_URL" to the daemon.
  local log_level=""
  if [ -f "$ENV_FILE" ]; then log_level="$(previous_value LOG_LEVEL)"; fi
  local old_umask
  old_umask="$(umask)"
  umask 077
  # The log endpoint's Authorization value stays in its own root-only file; the daemon reads it.
  if [ -n "$LOG_OTLP_AUTH_SRC" ]; then
    tr -d '\r\n' < "$LOG_OTLP_AUTH_SRC" > "$LOG_OTLP_AUTH_FILE"
    chmod 0600 "$LOG_OTLP_AUTH_FILE"
    log "stored the log endpoint credentials in $LOG_OTLP_AUTH_FILE"
  fi
  local otlp_auth=""
  local metrics_on=""
  case "$METRICS_OTLP_URL" in http://*|https://*) metrics_on=1 ;; esac
  if { [ -n "$LOG_OTLP_URL" ] || [ -n "$metrics_on" ]; } && [ -s "$LOG_OTLP_AUTH_FILE" ]; then otlp_auth="$LOG_OTLP_AUTH_FILE"; fi
  if [ -n "$LOG_OTLP_URL" ] && [ -z "$otlp_auth" ]; then log "warning: --log-otlp-url without --log-otlp-auth-file; logs are sent without an Authorization header"; fi
  cat > "$ENV_FILE.tmp" <<EOF
# Nimbalyst runner daemon environment (written by install-runner.sh).
CONTROL_URL=${CONTROL_URL}
RUNNER_TOKEN=${token}
RUNNER_NAME=${RUNNER_NAME}
ISOLATION=${ISOLATION}
REGISTRY_MIRROR=${MIRROR_URL}
SESSION_HOST_CONTEXT=${INSTALL_DIR}/session-host
DISK_PATH=/var/lib/docker
STORE_DIR=${STORE_DIR}
LOG_LEVEL=${log_level:-info}
LOG_OTLP_URL=${LOG_OTLP_URL}
LOG_OTLP_AUTH_FILE=${otlp_auth}
LOG_OTLP_STREAM=${LOG_OTLP_STREAM:-nimbalyst_runner}
# Host health metrics: empty derives the endpoint from LOG_OTLP_URL (/v1/logs -> /v1/metrics); none turns them off.
LOG_OTLP_METRICS_URL=${METRICS_OTLP_URL}
# 1 or 0 when chosen with --auto-update / --no-auto-update; empty: on for releases, off for dev.
AUTO_UPDATE=${AUTO_UPDATE}
# Session VM size under Kata (--vm-*): default when the repo's devcontainer.json sets no
# hostRequirements, and the most a repo can get; empty: 2 CPUs / 4096 MiB, at most 6 / 12288.
SESSION_VM_CPUS=${VM_CPUS}
SESSION_VM_MEMORY_MB=${VM_MEMORY_MB}
SESSION_VM_MAX_CPUS=${VM_MAX_CPUS}
SESSION_VM_MAX_MEMORY_MB=${VM_MAX_MEMORY_MB}
# Written by the installer: session VMs started since then give unused memory back, so more of
# them are started than could all use their full size at once. Empty: every VM counts in full.
SESSION_VM_GIVES_BACK_SINCE=${GIVES_BACK_SINCE}
# Docker Hub cache (--registry-cache-max-gb): the mirror's oldest blobs are evicted above this
# many GB, and while DISK_PATH has less than 10% free; empty: 30.
REGISTRY_CACHE_MAX_GB=${REGISTRY_CACHE_MAX_GB}
EOF
  if [ -n "$kept" ]; then printf '%s\n' "$kept" >> "$ENV_FILE.tmp"; fi
  chmod 0600 "$ENV_FILE.tmp"
  mv -f "$ENV_FILE.tmp" "$ENV_FILE"
  umask "$old_umask"
  log "wrote $ENV_FILE"
}

# The daemon runs from `current`. RuntimeDirectory gives it /run/nimbalyst-runner for its
# status file, which systemd removes when the daemon stops. `--upgrade` rewrites the unit
# but leaves the restart to the updater.
install_service() {
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Nimbalyst runner daemon
Documentation=file://${CURRENT_LINK}/README.md
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service
RequiresMountsFor=${STORE_DIR}

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${CURRENT_LINK}
# Kata keeps all session VM memory in /dev/shm, which Linux limits to half of the RAM. When it
# is full, a VM that needs one more page dies. Resizing it leaves running VMs alone.
ExecStartPre=-/usr/bin/mount -o remount,size=90%% /dev/shm
ExecStart=/usr/local/bin/node ${CURRENT_LINK}/src/daemon/main.ts
RuntimeDirectory=nimbalyst-runner
Restart=always
RestartSec=5
# Session VMs are containers and survive a daemon restart; only the daemon stops.
KillMode=process
# A stop ends the running turns and saves them, which the daemon limits to a little over
# 3 minutes (STOP_REPORT_MS and STOP_END_MS in daemon.ts).
TimeoutStopSec=240

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable nimbalyst-runner.service >/dev/null
  if [ "$UPGRADE" -eq 1 ]; then
    log "service nimbalyst-runner updated; the updater restarts it"
    return 0
  fi
  systemctl restart nimbalyst-runner.service
  log "service nimbalyst-runner started; follow it with: journalctl -u nimbalyst-runner -f"
}

# ---------- network ----------

# The runner needs no inbound port from the LAN: the daemon dials the control server,
# and the registry mirror listens on docker0 only (install_mirror opens it to docker0
# when ufw is active). This only checks the two outbound paths sessions depend on.
check_network() {
  local url health
  url="$(sed -n 's/^CONTROL_URL=//p' "$ENV_FILE" | head -n1)"
  health="$(printf '%s' "$url" | sed -E 's#^ws://#http://#; s#^wss://#https://#; s#^(https?://[^/]+).*#\1/healthz#')"
  if curl -fsS --max-time 10 -o /dev/null "$health"; then
    log "control server reachable: $health"
  else
    log "warning: cannot reach $health from this machine; the daemon will keep retrying (check DNS, TLS and the control server's firewall)"
  fi
  if docker run --rm alpine:3 wget -q --spider --timeout=10 http://deb.debian.org/ >/dev/null 2>&1; then
    log "containers have outbound network access"
  else
    log "warning: a container could not reach the internet; image pulls in sessions will fail (check ufw's routed policy and Docker's iptables rules)"
  fi
  check_log_endpoint
}

# Sends one test record to the log endpoint. The Authorization value goes to curl
# on stdin (-K -), never on its command line, and is never printed.
check_log_endpoint() {
  local url auth stream now body code
  url="$(sed -n 's/^LOG_OTLP_URL=//p' "$ENV_FILE" | head -n1)"
  [ -n "$url" ] || return 0
  auth="$(sed -n 's/^LOG_OTLP_AUTH_FILE=//p' "$ENV_FILE" | head -n1)"
  stream="$(sed -n 's/^LOG_OTLP_STREAM=//p' "$ENV_FILE" | head -n1)"
  now="$(date +%s%N)"
  body='{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"nimbalyst-runner"}},{"key":"host.name","value":{"stringValue":"'"$(hostname)"'"}},{"key":"runner.name","value":{"stringValue":"'"$RUNNER_NAME"'"}}]},"scopeLogs":[{"scope":{"name":"nimbalyst-runner-installer"},"logRecords":[{"timeUnixNano":"'"$now"'","observedTimeUnixNano":"'"$now"'","severityNumber":9,"severityText":"INFO","body":{"stringValue":"installer log endpoint check"},"attributes":[{"key":"level","value":{"stringValue":"info"}}]}]}]}]}'
  code="$(
    {
      if [ -n "$auth" ] && [ -r "$auth" ]; then printf 'header = "Authorization: %s"\n' "$(cat "$auth")"; fi
      printf 'header = "stream-name: %s"\n' "$stream"
    } | curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -K - -H 'Content-Type: application/json' --data "$body" "$url" 2>/dev/null || true
  )"
  case "$code" in
    2??) log "log endpoint accepted a test record (HTTP $code): $url" ;;
    ""|000) log "warning: cannot reach the log endpoint $url; the daemon keeps its logs in journald and retries" ;;
    *) log "warning: the log endpoint $url answered HTTP $code; check the URL (organization), the credentials and the stream" ;;
  esac
}

load_previous
resolve_release
preflight
if [ -z "$TEST_SKIP_SYSTEM" ]; then
  install_base
  install_store
  install_node
  install_kata
  install_mirror
fi
install_release
install_session_host
install_release_key
write_env
if [ "$UPGRADE" -eq 0 ] && [ -z "$TEST_SKIP_SYSTEM" ]; then check_network; fi
install_updater
install_service
log "done: runner $VERSION '$RUNNER_NAME' ($ISOLATION) dialing ${CONTROL_URL:-the configured control server}"
