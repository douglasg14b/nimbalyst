#!/usr/bin/env bash
# Nimbalyst runner updater. install-runner.sh installs it to
# /usr/local/lib/nimbalyst-runner/update-runner.sh and runs it as root from
# nimbalyst-runner-update.timer (every 15 minutes, randomized).
#
# One run:
#   1. Take a lock; if a previous run left an update half done (state file `pending`),
#      finish or undo it and stop.
#   2. Fetch runner-latest's manifest and signature; verify the signature with the key
#      pinned at install (/etc/nimbalyst-runner/release-signers). Refuse unsigned or
#      badly signed manifests, versions not strictly newer than `current`, and versions
#      that were rolled back before (bad-versions).
#   3. Download the bundle, check its sha256 against the signed manifest, unpack it into
#      releases/<version> (via a staging directory).
#   4. If the daemon reports running processes or RPCs, exit; the next run retries.
#   5. Switch `current`, run the new bundle's `install-runner.sh --upgrade`, check the
#      daemon is still idle, restart it, and wait up to 120 s for the new version to
#      report a control server connection.
#   6. On failure switch back, `--upgrade` with the old version, restart, and record the
#      new version in bad-versions so it is never tried again.
#
# The control server can have the daemon start a run now (runner.update), and can ask it
# not to wait for an idle daemon: the daemon then creates the file `force`, and a run that
# finds it takes it away and skips the waiting in 4 and 5. The restart ends the running
# turns, which the daemon saves first (up to TimeoutStopSec in its unit). What is installed
# is never up to the control server: only a newer release signed with the pinned key.
#
# Each step is written to status.json (RunnerUpdateStatus in src/protocol/messages.ts),
# which the daemon reports. Logs go to journald through the unit:
#   journalctl -u nimbalyst-runner-update
#
# Test-only overrides (never needed on a real runner): NIMBALYST_RUNNER_RELEASE_BASE
# (download base URL; verification still applies), NIMBALYST_RUNNER_UPDATE_HEALTH_TIMEOUT,
# NIMBALYST_RUNNER_UPDATE_IDLE_WAIT, NIMBALYST_RUNNER_UPDATE_POLL (seconds).
set -euo pipefail

INSTALL_DIR="/opt/nimbalyst-runner"
RELEASES="$INSTALL_DIR/releases"
CURRENT="$INSTALL_DIR/current"
PREVIOUS="$INSTALL_DIR/previous"
CONFIG_DIR="/etc/nimbalyst-runner"
ENV_FILE="$CONFIG_DIR/runner.env"
SIGNERS="$CONFIG_DIR/release-signers"
STATE_DIR="/var/lib/nimbalyst-runner/update"
BAD_VERSIONS="$STATE_DIR/bad-versions"
PENDING="$STATE_DIR/pending"
FORCE_REQUEST="$STATE_DIR/force"
STATUS="$STATE_DIR/status.json"
SERVICE="nimbalyst-runner.service"
NAMESPACE="nimbalyst-runner-release"
DEFAULT_BASE="https://github.com/douglasg14b/nimbalyst/releases/download"
BASE="${NIMBALYST_RUNNER_RELEASE_BASE:-$DEFAULT_BASE}"
BASE="${BASE%/}"
HEALTH_TIMEOUT="${NIMBALYST_RUNNER_UPDATE_HEALTH_TIMEOUT:-120}"
# After `--upgrade`, how long to wait for the daemon to go idle again before giving up
# until the next run (the update stays pending; nothing is forced).
IDLE_WAIT="${NIMBALYST_RUNNER_UPDATE_IDLE_WAIT:-600}"
POLL="${NIMBALYST_RUNNER_UPDATE_POLL:-5}"
STALE_AFTER=90
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

log() { printf '[update] %s\n' "$*"; }
die() { printf '[update] ERROR: %s\n' "$*" >&2; report failed "The update failed: $*."; exit 1; }

# Writes what this run does or did: a state, one sentence for people, and the version it is
# about. An update never fails because of it.
report() {
  local state="$1" message="$2" version="${3:-}"
  if jq -n --arg state "$state" --arg message "$message" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg version "$version" \
    '{state: $state, message: $message, at: $at} + (if $version == "" then {} else {version: $version} end)' > "$STATUS.tmp"; then
    mv -f "$STATUS.tmp" "$STATUS" || true
  fi
}

status_file() {
  local configured=""
  if [ -r "$ENV_FILE" ]; then configured="$(sed -n 's/^STATUS_FILE=//p' "$ENV_FILE" | head -n1)"; fi
  printf '%s\n' "${configured:-/run/nimbalyst-runner/status.json}"
}

# ---------- versions ----------

version_of() {
  local dir="$1"
  if [ -f "$dir/VERSION" ]; then tr -d '[:space:]' < "$dir/VERSION"; elif [ -d "$dir" ]; then echo dev; else echo none; fi
}

current_version() { version_of "$(readlink -f "$CURRENT" 2>/dev/null || echo /nonexistent)"; }

# True when $1 is strictly newer than $2. `dev` and `none` are older than any release.
newer_than() {
  local a="$1" b="$2"
  case "$b" in dev|none) return 0 ;; esac
  [ "$a" != "$b" ] && [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | tail -n1)" = "$a" ]
}

is_bad() { [ -f "$BAD_VERSIONS" ] && grep -qxF "$1" "$BAD_VERSIONS"; }

# ---------- daemon status ----------

ST_FRESH=0 ST_VERSION="" ST_CONNECTED="" ST_RUNNING=0 ST_RPCS=0 ST_AGE=""
read_status() {
  ST_FRESH=0 ST_VERSION="" ST_CONNECTED="" ST_RUNNING=0 ST_RPCS=0 ST_AGE=""
  local file line updated now
  file="$(status_file)"
  [ -r "$file" ] || return 0
  line="$(jq -r '[(.version // "" | tostring), (.connected // false | tostring), (.runningProcesses // 0 | tostring), (.activeRpcs // 0 | tostring), (.updatedAt // "" | tostring)] | join("\u001f")' "$file" 2>/dev/null)" || return 0
  IFS=$'\x1f' read -r ST_VERSION ST_CONNECTED ST_RUNNING ST_RPCS updated <<< "$line"
  [[ "$ST_RUNNING" =~ ^[0-9]+$ ]] || ST_RUNNING=0
  [[ "$ST_RPCS" =~ ^[0-9]+$ ]] || ST_RPCS=0
  updated="$(date -d "$updated" +%s 2>/dev/null)" || return 0
  now="$(date +%s)"
  ST_AGE=$(( now - updated ))
  if [ "$ST_AGE" -le "$STALE_AFTER" ]; then ST_FRESH=1; fi
}

# Exit status 0 when the daemon is alive and busy. A missing or stale status file means
# the daemon is not running, and a dead daemon has nothing running to interrupt.
daemon_busy() {
  read_status
  if [ "$ST_FRESH" -ne 1 ]; then
    log "daemon status is missing or older than ${STALE_AFTER}s; treating the daemon as not running"
    return 1
  fi
  if [ "$ST_RUNNING" -gt 0 ] || [ "$ST_RPCS" -gt 0 ]; then
    log "daemon is busy ($ST_RUNNING running processes, $ST_RPCS RPCs in flight)"
    return 0
  fi
  return 1
}

# Set once this run was asked not to wait. Taking the request removes it, so it never
# reaches another update.
FORCE=0
take_force() {
  [ -e "$FORCE_REQUEST" ] || return 0
  rm -f "$FORCE_REQUEST"
  FORCE=1
  log "asked not to wait until nothing runs"
}

# Exit status 0 when the update has to wait for the daemon.
must_wait() {
  take_force
  [ "$FORCE" -eq 0 ] && daemon_busy
}

report_waiting() {
  local busy
  case "$ST_RUNNING" in
    0) busy="a session is being prepared or saved" ;;
    1) busy="1 process is running" ;;
    *) busy="$ST_RUNNING processes are running" ;;
  esac
  report waiting "Version $1 is ready and is installed once nothing runs ($busy)." "$1"
}

# Waits until the daemon of version $1 reports a control server connection in a status
# written at or after epoch $2.
wait_connected() {
  local want="$1" since="$2" deadline file mtime
  deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  file="$(status_file)"
  while [ "$(date +%s)" -lt "$deadline" ]; do
    read_status
    mtime="$(stat -c %Y "$file" 2>/dev/null || echo 0)"
    if [ "$ST_FRESH" -eq 1 ] && [ "$ST_VERSION" = "$want" ] && [ "$ST_CONNECTED" = "true" ] && [ "$mtime" -ge "$since" ]; then
      return 0
    fi
    sleep "$POLL"
  done
  return 1
}

# ---------- release files ----------

switch_current() {
  local version="$1"
  [ -d "$RELEASES/$version" ] || die "no release directory $RELEASES/$version"
  ln -sfn "$RELEASES/$version" "$INSTALL_DIR/.current.tmp"
  mv -T "$INSTALL_DIR/.current.tmp" "$CURRENT"
}

set_previous() {
  local version="$1"
  [ -d "$RELEASES/$version" ] || return 0
  ln -sfn "$RELEASES/$version" "$INSTALL_DIR/.previous.tmp"
  mv -T "$INSTALL_DIR/.previous.tmp" "$PREVIOUS"
}

run_upgrade() {
  local version="$1"
  log "running install-runner.sh --upgrade from $version"
  "$RELEASES/$version/installer/install-runner.sh" --upgrade </dev/null
}

restart_daemon() {
  log "restarting $SERVICE"
  systemctl restart "$SERVICE"
}

# Keeps current, previous and the newest other release that was never rolled back;
# removes the rest. Same rule as install-runner.sh.
prune_releases() {
  local cur prev extra dir v
  cur="$(basename "$(readlink -f "$CURRENT" 2>/dev/null || echo none)")"
  prev="$(basename "$(readlink -f "$PREVIOUS" 2>/dev/null || echo none)")"
  extra="$(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%f\n' 2>/dev/null | grep -vxF -e "$cur" -e "$prev" | { if [ -s "$BAD_VERSIONS" ]; then grep -vxFf "$BAD_VERSIONS"; else cat; fi; } | sort -V | tail -n1 || true)"
  for dir in "$RELEASES"/*/; do
    [ -d "$dir" ] || continue
    v="$(basename "$dir")"
    case "$v" in "$cur"|"$prev"|"$extra") continue ;; esac
    log "removing old release $v"
    rm -rf "${RELEASES:?}/$v"
  done
}

# ---------- pending state ----------

write_pending() {
  local new="$1" prev="$2" stage="$3" restarted_at="${4:-0}"
  printf 'NEW=%s\nPREVIOUS=%s\nSTAGE=%s\nRESTARTED_AT=%s\n' "$new" "$prev" "$stage" "$restarted_at" > "$PENDING.tmp"
  mv -f "$PENDING.tmp" "$PENDING"
}

pending_field() { sed -n "s/^$1=//p" "$PENDING" | head -n1; }

record_bad() {
  log "recording $1 in $BAD_VERSIONS; it will not be tried again"
  echo "$1" >> "$BAD_VERSIONS"
}

# Undo an update of $1 back to $2. $3 is 1 when the daemon was already restarted on $1.
rollback() {
  local new="$1" prev="$2" restarted="$3" reason="could not be installed"
  if [ "$restarted" = "1" ]; then reason="did not connect to the control server"; fi
  log "rolling back from $new to $prev"
  # Recorded first, so the old version's --upgrade (which prunes releases) never keeps it.
  record_bad "$new"
  if [ ! -d "$RELEASES/$prev" ]; then
    rm -f "$PENDING"
    die "cannot roll back: $RELEASES/$prev is gone; reinstall with install.sh"
  fi
  switch_current "$prev"
  run_upgrade "$prev" || log "ERROR: install-runner.sh --upgrade of $prev failed; check the log above"
  if [ "$restarted" = "1" ]; then
    local since
    since="$(date +%s)"
    restart_daemon
    if wait_connected "$prev" "$since"; then log "rolled back: $prev is connected again"; else log "ERROR: $prev did not report a control server connection after the rollback either"; fi
  fi
  rm -f "$PENDING"
  prune_releases
  log "rollback to $prev done"
  report failed "Version $new $reason, so the runner is back on $prev." "$new"
}

# From an upgraded (not yet restarted) state: wait for idle unless asked not to, restart, verify.
restart_and_verify() {
  local new="$1" prev="$2" waited=0
  while must_wait; do
    if [ "$waited" -eq 0 ]; then report_waiting "$new"; fi
    if [ "$waited" -ge "$IDLE_WAIT" ]; then
      log "daemon still busy after ${IDLE_WAIT}s; $new stays installed but not running, a later run restarts it when idle"
      exit 0
    fi
    sleep "$POLL"
    waited=$(( waited + POLL ))
  done
  report updating "Restarting the runner with version $new." "$new"
  local since
  since="$(date +%s)"
  write_pending "$new" "$prev" restarted "$since"
  # Returns once the old daemon has saved the turns it ended and the new one was started, so
  # the time to connect counts from there.
  restart_daemon
  verify_restart "$new" "$prev" "$since"
}

verify_restart() {
  local new="$1" prev="$2" since="$3"
  log "waiting up to ${HEALTH_TIMEOUT}s for $new to connect to the control server"
  if wait_connected "$new" "$since"; then
    rm -f "$PENDING"
    log "updated to $new; the daemon is connected"
    report updated "Updated to version $new." "$new"
    prune_releases
    return 0
  fi
  log "ERROR: $new did not report a control server connection within ${HEALTH_TIMEOUT}s"
  rollback "$new" "$prev" 1
  return 1
}

resume_pending() {
  local new prev stage restarted_at
  new="$(pending_field NEW)"; prev="$(pending_field PREVIOUS)"; stage="$(pending_field STAGE)"; restarted_at="$(pending_field RESTARTED_AT)"
  [[ "$new" =~ $SEMVER_RE ]] || { rm -f "$PENDING"; die "discarded a malformed pending update record"; }
  [[ "$prev" =~ $SEMVER_RE || "$prev" = dev ]] || { rm -f "$PENDING"; die "discarded a pending update record with no valid previous version"; }
  log "resuming the update from $prev to $new (stage $stage)"
  case "$stage" in
    upgrading)
      # A run died during --upgrade: re-run it (idempotent), then continue.
      report updating "Installing version $new." "$new"
      switch_current "$new"
      if ! run_upgrade "$new"; then rollback "$new" "$prev" 0; return 1; fi
      write_pending "$new" "$prev" upgraded
      restart_and_verify "$new" "$prev"
      ;;
    upgraded) restart_and_verify "$new" "$prev" ;;
    restarted)
      [[ "$restarted_at" =~ ^[0-9]+$ ]] || restarted_at=0
      verify_restart "$new" "$prev" "$restarted_at"
      ;;
    *) rm -f "$PENDING"; die "discarded a pending update record with unknown stage $stage" ;;
  esac
}

# ---------- download ----------

# Verifies the manifest and prints version, url, sha256, size and minUpdaterVersion,
# separated by the ASCII unit separator (0x1f).
fetch_manifest() {
  local tmp="$1"
  curl -fsSL --retry 3 --max-time 60 -o "$tmp/runner-manifest.json" "$BASE/runner-latest/runner-manifest.json" || die "cannot download the release manifest"
  curl -fsSL --retry 3 --max-time 60 -o "$tmp/runner-manifest.json.sig" "$BASE/runner-latest/runner-manifest.json.sig" || die "cannot download the manifest signature"
  if ! ssh-keygen -Y verify -f "$SIGNERS" -I runner-release -n "$NAMESPACE" -s "$tmp/runner-manifest.json.sig" < "$tmp/runner-manifest.json" >/dev/null 2>&1; then
    die "the release manifest is not signed by the pinned release key; refusing it"
  fi
  local version name url sha size min
  version="$(jq -r '.version // empty' "$tmp/runner-manifest.json")"
  name="$(jq -r '.bundle.name // empty' "$tmp/runner-manifest.json")"
  url="$(jq -r '.bundle.url // empty' "$tmp/runner-manifest.json")"
  sha="$(jq -r '.bundle.sha256 // empty' "$tmp/runner-manifest.json")"
  size="$(jq -r '.bundle.size // empty' "$tmp/runner-manifest.json")"
  min="$(jq -r '.minUpdaterVersion // empty' "$tmp/runner-manifest.json")"
  [[ "$version" =~ $SEMVER_RE ]] || die "the signed manifest has an invalid version"
  [ "$name" = "nimbalyst-runner-$version.tar.gz" ] || die "the signed manifest names an unexpected bundle"
  case "$url" in "$BASE"/*) ;; *) die "the bundle URL is not under $BASE/" ;; esac
  case "$url" in *[[:space:]]*|*..*) die "the bundle URL is malformed" ;; esac
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "the signed manifest has an invalid sha256"
  [[ "$size" =~ ^[0-9]+$ ]] || die "the signed manifest has an invalid size"
  [ -z "$min" ] || [[ "$min" =~ $SEMVER_RE ]] || die "the signed manifest has an invalid minUpdaterVersion"
  printf '%s\x1f%s\x1f%s\x1f%s\x1f%s\n' "$version" "$url" "$sha" "$size" "$min"
}

# Downloads, checks and unpacks a release into releases/<version> unless it is already there.
ensure_release() {
  local tmp="$1" version="$2" url="$3" sha="$4" size="$5"
  local dest="$RELEASES/$version"
  if [ -f "$dest/VERSION" ] && [ "$(version_of "$dest")" = "$version" ]; then
    log "release $version is already unpacked"
    return 0
  fi
  local file="$tmp/bundle.tar.gz"
  log "downloading $version"
  curl -fsSL --retry 3 --max-time 1800 -o "$file" "$url" || die "cannot download $url"
  [ "$(stat -c %s "$file")" = "$size" ] || die "the bundle size does not match the signed manifest; refusing it"
  [ "$(sha256sum "$file" | cut -d' ' -f1)" = "$sha" ] || die "the bundle sha256 does not match the signed manifest; refusing it"
  # No grep -q: an early exit would SIGPIPE tar, and pipefail would hide the match.
  if tar -tzf "$file" | grep -E '(^/|(^|/)\.\.(/|$))' >/dev/null; then die "the bundle holds unsafe paths"; fi
  mkdir -p "$RELEASES"
  local staging="$RELEASES/.staging-$version-$$"
  rm -rf "$staging"
  mkdir -p "$staging"
  tar -xzf "$file" -C "$staging" --strip-components=1 --no-same-owner
  if [ "$(version_of "$staging")" != "$version" ]; then rm -rf "$staging"; die "the bundle's VERSION does not match the manifest"; fi
  rm -rf "$dest"
  mv -T "$staging" "$dest"
  log "unpacked $version into $dest"
}

check_for_update() {
  local current
  current="$(current_version)"
  [ "$current" != none ] || die "$CURRENT does not point at a release; reinstall with install.sh"
  [ -s "$SIGNERS" ] || die "no pinned release key at $SIGNERS; reinstall with install.sh"
  [[ "$current" =~ $SEMVER_RE || "$current" = dev ]] || die "current release has an unexpected version '$current'"

  report checking "Looking for a newer version."
  TMP="$(mktemp -d)"
  local version url sha size min
  # fetch_manifest runs in a subshell: its own refusal message is the one in the log and the status.
  IFS=$'\x1f' read -r version url sha size min < <(fetch_manifest "$TMP") || true
  [ -n "$version" ] || exit 1

  if ! newer_than "$version" "$current"; then
    log "up to date: running $current, latest release $version"
    report current "Version $current is the newest." "$current"
    return 0
  fi
  if is_bad "$version"; then
    log "latest release $version was rolled back on this runner before; not trying it again"
    report current "Version $version did not work on this runner before, so it stays on $current until there is a newer one." "$version"
    return 0
  fi
  if [ -n "$min" ] && [ "$current" != dev ] && newer_than "$min" "$current"; then
    log "release $version needs at least $min to update itself; reinstall with install.sh"
    report failed "Version $version cannot be installed over $current, so the runner has to be installed again with install.sh." "$version"
    return 0
  fi
  log "release $version is available (running $current)"
  report updating "Downloading version $version." "$version"
  ensure_release "$TMP" "$version" "$url" "$sha" "$size"

  if must_wait; then
    log "not updating now; the next run retries"
    report_waiting "$version"
    return 0
  fi

  report updating "Installing version $version." "$version"
  write_pending "$version" "$current" upgrading
  set_previous "$current"
  switch_current "$version"
  log "switched $CURRENT to $version"
  if ! run_upgrade "$version"; then
    log "ERROR: install-runner.sh --upgrade of $version failed"
    rollback "$version" "$current" 0
    return 1
  fi
  write_pending "$version" "$current" upgraded
  restart_and_verify "$version" "$current"
}

# However the run ends: a failure is never left without a reason, and a request that came in
# too late for this run gets one of its own.
TMP=""
finish() {
  local code=$?
  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
  if [ "$code" -ne 0 ] && [ "$(jq -r .state "$STATUS" 2>/dev/null)" != failed ]; then
    report failed "The update stopped unexpectedly; the reason is in the runner's log (journalctl -u nimbalyst-runner-update)."
  fi
  if [ -e "$FORCE_REQUEST" ]; then
    log "asked for an update meanwhile; running again"
    exec "$0"
  fi
}

main() {
  [ "$(id -u)" -eq 0 ] || die "run as root"
  case "$BASE" in https://*|http://127.0.0.1*|http://localhost*) ;; *) die "NIMBALYST_RUNNER_RELEASE_BASE must be an https URL" ;; esac
  for tool in curl jq ssh-keygen sha256sum flock tar; do command -v "$tool" >/dev/null 2>&1 || die "$tool is missing"; done
  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR"
  exec 9>"$STATE_DIR/lock"
  if ! flock -n 9; then
    log "another update run holds the lock; exiting"
    exit 0
  fi
  # Before the trap: a request that cannot be removed must not start run after run.
  take_force
  trap finish EXIT
  if [ -f "$PENDING" ]; then
    resume_pending
  else
    check_for_update
  fi
}

main "$@"
