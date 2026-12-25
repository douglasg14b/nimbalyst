#!/bin/sh
# Session host: mount the session's raw disks, start its own dockerd (unix
# socket only) and stay up. The runner daemon waits for `docker info` inside
# this container before using it.
#
# Disks (revision 4): /nim/disks is the session's directory in the runner's
# disk store. docker.img is mounted at /var/lib/docker, ws.img at /workspaces and
# home.img at /nim/claude-home, each formatted ext4 on first use. A loop-mounted
# ext4 also gives the inner dockerd a real overlay filesystem under Kata (virtio-fs
# cannot be an overlay upper layer).
#
# On TERM (docker stop) it shuts down cleanly so the disks can be snapshotted:
# stop the inner containers, stop dockerd and wait for it, sync, unmount them.
#
# NIM_REGISTRY_MIRROR (set by the daemon from REGISTRY_MIRROR) points image pulls
# at the runner's pull-through mirror; an http:// mirror is also marked insecure.
set -eu

# The container's /dev is a snapshot of the loop nodes that existed at start;
# loops the kernel adds later have no node.
for n in $(seq 0 63); do [ -e "/dev/loop$n" ] || mknod "/dev/loop$n" b 7 "$n"; done

# Under Kata the host is not --privileged (see KATA_HOST_PRIVILEGES in containers.ts), so
# Docker mounts the cgroup tree read-only; the inner dockerd needs it writable. This is
# the session VM's own cgroup tree.
if grep -q ' /sys/fs/cgroup cgroup2 ro[ ,]' /proc/mounts; then
  mount -o remount,rw /sys/fs/cgroup
fi

mount_disk() {
  img="/nim/disks/$1"; dir="$2"
  [ -f "$img" ] || { echo "[session-host] $img is missing" >&2; exit 1; }
  if [ "$(blkid -p -o value -s TYPE "$img" 2>/dev/null || true)" = ext4 ]; then
    # A disk that went read-only on a full store, or whose VM was killed, is put right here.
    code=0
    e2fsck -p "$img" || code=$?
    [ "$code" -le 2 ] || echo "[session-host] e2fsck could not repair $img (exit $code); mounting it as it is" >&2
  elif [ "$(stat -c %b "$img")" = 0 ]; then
    echo "[session-host] formatting $img"
    # Made beside it: an image is either never written or complete. The journal is
    # rewritten in circles, so none of it stays shared with a base; 64 MB is plenty.
    rm -f "$img.new"
    truncate -s "$(stat -c %s "$img")" "$img.new"
    mkfs.ext4 -q -F -J size=64 "$img.new"
    mv -f "$img.new" "$img"
  else
    echo "[session-host] $img holds data but no ext4 file system can be read from it; it is left as it is" >&2
    exit 1
  fi
  mkdir -p "$dir"
  mount -o loop,discard "$img" "$dir"
  mounted="$dir ${mounted:-}"
}
mount_disk docker.img /var/lib/docker
mount_disk ws.img /workspaces
# An older session has its Claude files in a volume, which Docker mounted there already.
# Not `mountpoint`: BusyBox's does not see a mount from the same file system.
if ! grep -q ' /nim/claude-home ' /proc/mounts; then
  mount_disk home.img /nim/claude-home
fi

set -- dockerd --host=unix:///var/run/docker.sock
if [ -n "${NIM_REGISTRY_MIRROR:-}" ]; then
  set -- "$@" --registry-mirror "$NIM_REGISTRY_MIRROR"
  case "$NIM_REGISTRY_MIRROR" in
    http://*)
      hostport="${NIM_REGISTRY_MIRROR#http://}"
      set -- "$@" --insecure-registry "${hostport%%/*}"
      # A dev container's own dockerd (docker-in-docker) cannot reach the mirror's address
      # (it usually takes that subnet for its own bridge), so it pulls through this relay
      # at its default gateway; nim-session-setup points it there.
      ( while :; do nim-session-setup --mirror-relay "$NIM_REGISTRY_MIRROR"; sleep 2; done ) >/var/log/nim-mirror-relay.log 2>&1 &
      ;;
  esac
fi
dockerd-entrypoint.sh "$@" >/var/log/dockerd.log 2>&1 &
started=$!

shutdown() {
  trap - TERM INT
  set +e
  ids="$(docker ps -q 2>/dev/null)"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker stop -t 10 $ids >/dev/null 2>&1
  pid="$(cat /var/run/docker.pid 2>/dev/null || echo "$started")"
  kill -TERM "$pid" 2>/dev/null
  i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 75 ]; do sleep 0.2; i=$((i + 1)); done
  sync
  for dir in $mounted; do umount "$dir" || umount -l "$dir"; done
  exit 0
}
trap shutdown TERM INT

# A foreground `sleep` would delay the trap until it ended; `wait` returns at once on a signal.
while :; do
  sleep 3600 &
  wait $! || true
done
