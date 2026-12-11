#!/bin/sh
# Mounts the disk store, starts the nested Docker engine, waits until it
# answers, then runs the runner daemon in the foreground. The engine listens on
# the unix socket only (no TCP, so no TLS setup is needed).
#
# Disk store (revision 4): a sparse XFS image with reflink, loop-mounted at
# STORE_DIR (default /var/lib/nimbalyst-runner/store) from STORE_IMAGE (default
# /var/lib/nimbalyst-runner/store.img, STORE_BYTES apparent size, default 200G).
# Keep /var/lib/nimbalyst-runner on a volume so sessions and bases survive a
# restart. It is mounted before dockerd starts because session hosts bind the
# store's directories by path. A STORE_BYTES larger than an existing image grows it
# (and its XFS) on start; a smaller one never shrinks it.
#
# REGISTRY_CACHE=1 (SIM_REGISTRY_MIRROR=1 is the older name, still accepted): the
# Docker Hub cache, a pull-through registry mirror on this engine (README "Docker Hub
# cache"); the daemon gets it as REGISTRY_MIRROR. Keep its volume
# (nim-registry-mirror, inside this engine's /var/lib/docker) to keep the cache.
set -eu

STORE_DIR="${STORE_DIR:-/var/lib/nimbalyst-runner/store}"
STORE_IMAGE="${STORE_IMAGE:-/var/lib/nimbalyst-runner/store.img}"
STORE_BYTES="${STORE_BYTES:-200G}"
export STORE_DIR

# The container's /dev holds only the loop nodes that existed at its start.
for n in $(seq 0 63); do [ -e "/dev/loop$n" ] || mknod "/dev/loop$n" b 7 "$n"; done

if ! mountpoint -q "$STORE_DIR"; then
  mkdir -p "$(dirname "$STORE_IMAGE")" "$STORE_DIR"
  if [ ! -f "$STORE_IMAGE" ]; then
    echo "[runner] creating the disk store $STORE_IMAGE ($STORE_BYTES sparse, XFS with reflink)"
    truncate -s "$STORE_BYTES" "$STORE_IMAGE"
    mkfs.xfs -q -f -m reflink=1 "$STORE_IMAGE"
  else
    # Grown, never shrunk: a larger STORE_BYTES (the local runner's raised disk budget) extends the image.
    truncate -s ">$STORE_BYTES" "$STORE_IMAGE"
  fi
  mount -o loop "$STORE_IMAGE" "$STORE_DIR"
  # The file system follows a grown image; nothing changes otherwise.
  xfs_growfs "$STORE_DIR" >/dev/null
fi
echo "[runner] disk store mounted at $STORE_DIR"

mkdir -p /var/log
dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock >/var/log/dockerd.log 2>&1 &

tries=0
until docker info >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then
    echo "[runner] dockerd did not come up within 60s" >&2
    tail -n 50 /var/log/dockerd.log >&2 || true
    exit 1
  fi
  sleep 1
done
echo "[runner] dockerd is ready"

# REGISTRY_CACHE=1 (or SIM_REGISTRY_MIRROR=1, sim/compose.cache.yaml): the pull-through
# Docker Hub mirror, set up as install-runner.sh's install_mirror does on a real runner:
# registry:2 as nim-registry-mirror on this engine, published on its docker0 address only.
if [ "${REGISTRY_CACHE:-}" = 1 ] || [ "${SIM_REGISTRY_MIRROR:-}" = 1 ]; then
  bridge="$(ip -4 -o addr show docker0 | awk '{print $4}' | cut -d/ -f1)"
  if ! docker inspect nim-registry-mirror >/dev/null 2>&1; then
    docker run -d --restart=always --name nim-registry-mirror \
      -p "${bridge}:5000:5000" \
      -v nim-registry-mirror:/var/lib/registry \
      -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io \
      registry:2 >/dev/null
  fi
  docker start nim-registry-mirror >/dev/null
  export REGISTRY_MIRROR="http://${bridge}:5000"
  echo "[runner] registry mirror on $REGISTRY_MIRROR"
fi

cd /opt/runner
exec node src/daemon/main.ts
