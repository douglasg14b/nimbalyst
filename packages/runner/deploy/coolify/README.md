# Control server on Coolify

The control server is the only piece that accepts connections. Runners and desktops dial out to it, so the runner machine needs no inbound firewall rule.

It is served at `nimbalyst-runners.moochermedia.co` through an external Caddy proxy: Caddy terminates the public TLS and forwards to the port this stack publishes on the Coolify host. That port also speaks TLS, with a self-signed certificate the container makes at each start (`CONTROL_TLS_SELF_SIGNED=1`), so the hop from Caddy is encrypted; Caddy does not verify that certificate (`tls_insecure_skip_verify`).

## Deploy

1. Generate one token per desktop and one per runner, for example `openssl rand -hex 32`.
2. In Coolify, create a Docker Compose resource from this repository:
   - Base directory: `/packages/runner`
   - Compose file: `/docker-compose.coolify.yaml` ([packages/runner/docker-compose.coolify.yaml](../../docker-compose.coolify.yaml); it lives in the base directory because Coolify resolves its build context against the base directory)
   - No Coolify domain: Caddy fronts it.
3. Set the environment variables:
   - `CONTROL_CLIENT_TOKENS`: the desktop tokens, comma-separated.
   - `CONTROL_RUNNER_TOKENS`: `runnerId=token` pairs, comma-separated, for example `proxmox-1=<token>`. The runner id is what sessions and agents use to pick the runner; the installer's `--name` is only the label.
   - Optional: `CONTROL_HOST_PORT` (host port for Caddy, default 8787), `CONTROL_IDLE_STOP_MS` (default 15 minutes), `CONTROL_SLIM_AFTER_MS` (default 24 hours), `CONTROL_BUDGET_BYTES` (default 48 GB per runner), `CONTROL_CLEANUP_START` and `CONTROL_CLEANUP_STOP` (the shares of a runner's session storage at which cleanup starts and stops, default 0.8 and 0.7), and for prebuilt environments `CONTROL_BASE_UNUSED_TTL_MS` (delete a base never used this long, default 24 hours) and `CONTROL_BASE_IDLE_TTL_MS` (delete a base last used longer ago than this, default 7 days).
4. Deploy, then check `curl -k https://<coolify host>:8787/healthz` returns `ok`.
5. Add the site block from `../caddy/Caddyfile` to Caddy, with `COOLIFY_HOST` replaced by the Coolify host's address, and reload Caddy. Check `https://nimbalyst-runners.moochermedia.co/healthz` returns `ok`.

State (runners, sessions, prebuilt environments, events) is one SQLite file in the `control-state` volume and survives redeploys. Back up that volume if you want to keep it.

## Connect

- **Runner:** `sudo ./install-runner.sh --control-url wss://nimbalyst-runners.moochermedia.co/v1/connect --token-file <file holding the runner token> --name proxmox-1`. The installer checks that the control server is reachable.
- **Nimbalyst:** Settings > Runners. Control server URL `wss://nimbalyst-runners.moochermedia.co/v1/connect`; client token from a file or pasted.

## Exposure

The published port is encrypted but its certificate proves nothing, so only Caddy should reach it: allow `CONTROL_HOST_PORT` on the Coolify host's firewall from the Caddy machine only. Anyone who can reach the domain can try to connect; every connection must present a token. If the domain is public, keep the tokens long and random, or restrict it to your LAN or VPN in Caddy.
