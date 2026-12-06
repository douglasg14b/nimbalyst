#!/usr/bin/env bash
# Nimbalyst runner bootstrap installer, published with every runner release:
#
#   curl -fsSL https://github.com/douglasg14b/nimbalyst/releases/download/runner-latest/install.sh \
#     | sudo bash -s -- --control-url wss://control.example/v1/connect --token-file ./runner.token
#
# It downloads the latest release manifest and its signature, verifies the signature
# against the release key embedded below (the same key is then pinned in
# /etc/nimbalyst-runner/release-signers for the updater), downloads the bundle the
# manifest names, checks its sha256, unpacks it into /opt/nimbalyst-runner/releases/<version>
# and runs that version's install-runner.sh with the options given here.
#
# NIMBALYST_RUNNER_RELEASE_BASE overrides the download base URL. It exists for testing
# against a local server; it never turns verification off.
#
# The whole script is one function called on the last line, so `curl | bash` never runs
# a partly downloaded script, and nothing it starts can read the rest of it from stdin.
set -euo pipefail

# The release key, filled in by release/build-bundle.mjs from installer/release-signers.
RELEASE_SIGNERS="$(cat <<'NIMBALYST_RELEASE_SIGNERS_EOF'
__NIMBALYST_RUNNER_RELEASE_SIGNERS__
NIMBALYST_RELEASE_SIGNERS_EOF
)"

main() {
  local default_base="https://github.com/douglasg14b/nimbalyst/releases/download"
  local base="${NIMBALYST_RUNNER_RELEASE_BASE:-$default_base}"
  base="${base%/}"
  local install_dir="/opt/nimbalyst-runner"
  local releases="$install_dir/releases"
  local config_dir="/etc/nimbalyst-runner"
  local namespace="nimbalyst-runner-release"

  log() { printf '[bootstrap] %s\n' "$*"; }
  die() { printf '[bootstrap] ERROR: %s\n' "$*" >&2; exit 1; }

  [ "$(id -u)" -eq 0 ] || die "run as root: curl -fsSL .../install.sh | sudo bash -s -- <options>"
  case "$RELEASE_SIGNERS" in
    *__NIMBALYST_RUNNER_RELEASE_SIGNERS__*) die "this copy of install.sh carries no release key; use the install.sh asset of a runner release" ;;
    runner-release\ *) ;;
    *) die "the embedded release key is malformed" ;;
  esac
  case "$base" in
    https://*) ;;
    http://127.0.0.1*|http://localhost*) log "warning: downloading over plain HTTP from $base (testing only)" ;;
    *) die "NIMBALYST_RUNNER_RELEASE_BASE must be an https URL" ;;
  esac
  [ "$base" = "$default_base" ] || log "using the release base $base (NIMBALYST_RUNNER_RELEASE_BASE)"

  # Tools the checks need before install-runner.sh has installed anything.
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=(curl ca-certificates)
  command -v ssh-keygen >/dev/null 2>&1 || missing+=(openssh-client)
  command -v jq >/dev/null 2>&1 || missing+=(jq)
  command -v sha256sum >/dev/null 2>&1 || missing+=(coreutils)
  if [ "${#missing[@]}" -gt 0 ]; then
    command -v apt-get >/dev/null 2>&1 || die "missing tools (${missing[*]}) and no apt-get to install them"
    log "installing ${missing[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get update -q </dev/null >/dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-upgrade "${missing[@]}" </dev/null >/dev/null
  fi

  local tmp
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064 # expand now: tmp is local to main
  trap "rm -rf '$tmp'" EXIT
  printf '%s\n' "$RELEASE_SIGNERS" > "$tmp/release-signers"

  log "fetching the latest runner release manifest"
  curl -fsSL --retry 3 -o "$tmp/runner-manifest.json" "$base/runner-latest/runner-manifest.json" || die "cannot download $base/runner-latest/runner-manifest.json"
  curl -fsSL --retry 3 -o "$tmp/runner-manifest.json.sig" "$base/runner-latest/runner-manifest.json.sig" || die "cannot download the manifest signature"
  if ! ssh-keygen -Y verify -f "$tmp/release-signers" -I runner-release -n "$namespace" -s "$tmp/runner-manifest.json.sig" < "$tmp/runner-manifest.json" >/dev/null 2>&1; then
    die "the release manifest is not signed by the pinned release key; refusing to install"
  fi
  log "manifest signature verified"

  local version name url sha size
  version="$(jq -r '.version // empty' "$tmp/runner-manifest.json")"
  name="$(jq -r '.bundle.name // empty' "$tmp/runner-manifest.json")"
  url="$(jq -r '.bundle.url // empty' "$tmp/runner-manifest.json")"
  sha="$(jq -r '.bundle.sha256 // empty' "$tmp/runner-manifest.json")"
  size="$(jq -r '.bundle.size // empty' "$tmp/runner-manifest.json")"
  [[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "the manifest has an invalid version"
  [ "$name" = "nimbalyst-runner-$version.tar.gz" ] || die "the manifest names an unexpected bundle"
  case "$url" in "$base"/*) ;; *) die "the bundle URL is not under $base/" ;; esac
  case "$url" in *[[:space:]]*|*..*) die "the bundle URL is malformed" ;; esac
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "the manifest has an invalid sha256"
  [[ "$size" =~ ^[0-9]+$ ]] || die "the manifest has an invalid size"

  local dest="$releases/$version"
  if [ -f "$dest/VERSION" ] && [ "$(cat "$dest/VERSION")" = "$version" ]; then
    log "release $version is already unpacked in $dest"
  else
    log "downloading runner $version"
    curl -fsSL --retry 3 -o "$tmp/$name" "$url" || die "cannot download $url"
    [ "$(stat -c %s "$tmp/$name")" = "$size" ] || die "the bundle size does not match the signed manifest"
    [ "$(sha256sum "$tmp/$name" | cut -d' ' -f1)" = "$sha" ] || die "the bundle sha256 does not match the signed manifest; refusing to install"
    log "bundle sha256 verified"
    # No grep -q: an early exit would SIGPIPE tar, and pipefail would hide the match.
    if tar -tzf "$tmp/$name" | grep -E '(^/|(^|/)\.\.(/|$))' >/dev/null; then die "the bundle holds unsafe paths"; fi
    mkdir -p "$releases"
    local staging="$releases/.staging-$version-$$"
    rm -rf "$staging"
    mkdir -p "$staging"
    tar -xzf "$tmp/$name" -C "$staging" --strip-components=1 --no-same-owner
    [ "$(cat "$staging/VERSION" 2>/dev/null)" = "$version" ] || { rm -rf "$staging"; die "the bundle's VERSION does not match the manifest"; }
    rm -rf "$dest"
    mv -T "$staging" "$dest"
    log "unpacked runner $version into $dest"
  fi

  mkdir -p "$config_dir"
  chmod 0700 "$config_dir"
  if [ -f "$config_dir/release-signers" ] && ! cmp -s "$tmp/release-signers" "$config_dir/release-signers"; then
    log "replacing the pinned release key in $config_dir/release-signers with this installer's key"
  fi
  install -m 0644 "$tmp/release-signers" "$config_dir/release-signers"

  log "running $dest/installer/install-runner.sh $*"
  rm -rf "$tmp"
  trap - EXIT
  exec "$dest/installer/install-runner.sh" "$@" </dev/null
}

main "$@"
