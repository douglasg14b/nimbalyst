#!/bin/sh
# Control server entrypoint. With CONTROL_TLS_SELF_SIGNED=1 it makes a fresh
# self-signed certificate on every start and serves https/wss with it, for a
# reverse proxy that encrypts the hop but does not verify the certificate
# (Caddy: transport http { tls; tls_insecure_skip_verify }).
set -eu

if [ "${CONTROL_TLS_SELF_SIGNED:-}" = "1" ] && [ -z "${CONTROL_TLS_CERT:-}" ]; then
  dir=$(mktemp -d)
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=nimbalyst-control" \
    -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
  export CONTROL_TLS_CERT="$dir/cert.pem" CONTROL_TLS_KEY="$dir/key.pem"
fi

exec node src/control/main.ts
