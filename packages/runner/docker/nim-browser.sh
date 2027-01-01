#!/bin/sh
# nim-browser <container>: headless Chromium for the agent of this session. It has the network
# of the dev container, so localhost is what the agent's own servers listen on, and nothing
# else of it: its own files (/opt/chromium in this image), processes and user. Speaks the
# DevTools protocol on stdin and stdout, each message ended by a NUL byte, and ends when
# stdin does.
set -eu
said="$(docker inspect -f '{{.State.Pid}} {{.ResolvConfPath}} {{.HostsPath}}' "$1")"
read -r pid resolv hosts <<EOF
$said
EOF
export pid resolv hosts root=/opt/chromium
exec nsenter --target "$pid" --net -- unshare --mount --pid --fork --kill-child sh -euc '
  mount -t proc proc "$root/proc"
  mount -t tmpfs -o mode=755 tmpfs "$root/dev"
  for node in null zero random urandom; do touch "$root/dev/$node"; mount --bind "/dev/$node" "$root/dev/$node"; done
  mkdir "$root/dev/shm"
  mount -t tmpfs -o mode=1777 tmpfs "$root/dev/shm"
  mount -t tmpfs -o mode=1777 tmpfs "$root/tmp"
  touch "$root/etc/resolv.conf" "$root/etc/hosts"
  [ ! -f "$resolv" ] || mount --bind "$resolv" "$root/etc/resolv.conf"
  [ ! -f "$hosts" ] || mount --bind "$hosts" "$root/etc/hosts"
  exec env -i PATH="$PATH" HOME=/tmp LANG=C.UTF-8 chroot "$root" setpriv --reuid 65534 --regid 65534 --clear-groups --no-new-privs --bounding-set=-all \
    sh -c "exec /headless-shell/headless-shell --remote-debugging-pipe --no-sandbox --use-gl=angle --use-angle=swiftshader \
      --user-data-dir=/tmp/profile --disable-background-networking --no-first-run --hide-scrollbars --window-size=1280,800 3<&0 4>&1 1>&2"
'
