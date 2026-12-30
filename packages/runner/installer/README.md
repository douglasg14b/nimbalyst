# Runner host installer

`install-runner.sh` turns an Ubuntu Server 26.04 VM into a Nimbalyst runner: the machine that hosts one Kata microVM per runner session and runs the runner daemon.

> [!WARNING]
> Untested on a real host as of 2026-12-05. It was written and reviewed on a Windows development machine without `/dev/kvm`. Treat the first run as a supervised one and check every step listed under "Verify after installing".

## Requirements

- Ubuntu Server 26.04, x86_64.
- Nested virtualization: the VM must see `/dev/kvm`. On Proxmox, set the VM's CPU type to `host` and enable nesting on the node (`kvm_intel nested=1` or `kvm_amd nested=1`).
- Outbound HTTPS to the control server, `nodejs.org`, `github.com` (Kata release and the GitHub CLI), `registry.npmjs.org` (the Claude Code binary) and Docker Hub.
- A runner token issued in the control server's config (`runnerTokens`), saved in a file.
- Root.

## Install

From a signed release (the normal way; see [Releases and auto-update](#releases-and-auto-update)):

```sh
curl -fsSL https://github.com/douglasg14b/nimbalyst/releases/download/runner-latest/install.sh \
  | sudo bash -s -- --control-url wss://control.example.com/v1/connect --token-file ./runner.token --name runner-1
```

From a source checkout (development; installs as version `dev`, without auto-update unless `--auto-update` is given):

```sh
node ../../runner-host/build.mjs   # the turn host, once per change to it; needs the repository's dependencies
sudo ./install-runner.sh \
  --control-url wss://control.example.com:8787 \
  --token-file ./runner.token \
  --name runner-1
```

Running it again is safe. Each step checks what is already installed. Omit `--control-url` and `--token-file` on later runs to keep the configured values; the name, isolation mode, mirror port, session VM size, registry cache cap and any settings you added to `runner.env` by hand are kept too.

Options: `--isolation runc` (local testing only, never untrusted code), `--mirror-port` (default 5000), `--vm-cpus` / `--vm-memory-mb` (session VM size when a repo's `devcontainer.json` sets no `hostRequirements`, default 2 CPUs / 4096 MiB), `--vm-max-cpus` / `--vm-max-memory-mb` (the most a repo's `hostRequirements` can get, default 6 / 12288; see the runner README, "Session VM size"), `--registry-cache-max-gb` (size cap of the mirror's Docker Hub cache in GB, decimals allowed, default 30; see the runner README, "Docker Hub cache"), `--store-size` / `--store-device` (see [Session storage](#session-storage)), `--kata-version` (default: the release's pinned version), `--source DIR` (install the `packages/runner` checkout `DIR` as version `dev`), `--auto-update` / `--no-auto-update` (default: on for releases, off for `dev`), `--upgrade` (the updater's mode, see below).

### Session storage

The disks of sessions and prebuilt environments are in `/var/lib/nimbalyst-runner/store`, an XFS file system of its own with reflink, so that sessions can be copy-on-write clones.

- **Default:** a sparse image file, `/var/lib/nimbalyst-runner/store.img`, mounted before Docker starts. `--store-size SIZE` sets how large it can get (default 56G). It takes only the space it uses, and the daemon returns freed space to the root disk every hour (`fstrim`).
- **Enlarging it:** run the installer again with a larger `--store-size`, also while sessions run. It enlarges the image, its loop device and the file system. It never makes them smaller. A size that could leave the root disk with less than 15G free is refused, and the message names the largest one that fits.
- **A disk of its own:** `--store-device /dev/sdX` formats the device as XFS (it is erased unless it already holds XFS) and mounts it through fstab. `--store-size` has no effect then.
- **Leave the root disk room.** It also holds Docker's data (images, project history, the Docker Hub cache), the sessions' saves (`/var/lib/nimbalyst-runner/saves`) and uploaded files (`blobs`). The control server frees sessions when it has less than 10% free, but only Claude files of older sessions are on that disk.

### Shipping logs to OpenObserve

The daemon always logs to journald. To also send its logs to OpenObserve (or another OTLP/HTTP logs endpoint):

```sh
printf 'Basic %s' "$(printf '%s' 'you@example.com:INGESTION_TOKEN' | base64 -w0)" > ./otlp.auth
sudo ./install-runner.sh \
  --log-otlp-url https://logs.example.com/api/default/v1/logs \
  --log-otlp-auth-file ./otlp.auth \
  --log-otlp-stream nimbalyst_runner
```

- `--log-otlp-url`: the full logs endpoint, `https://<host>/api/<organization>/v1/logs` for OpenObserve. `none` turns shipping off.
- `--log-otlp-auth-file`: a file holding the whole `Authorization` header value. It is copied to `/etc/nimbalyst-runner/otlp-auth` (mode 0600) and the daemon reads it from there; delete your copy afterwards.
- `--log-otlp-stream`: the OpenObserve stream (`stream-name` header), default `nimbalyst_runner`.
- Later runs keep the configured URL, stream and credentials unless new ones are passed.
- After writing the configuration the installer sends one test record and prints the HTTP status (never the credentials).
- `LOG_LEVEL` in `runner.env` (default `info`) sets the daemon's level for both journald and the endpoint; later runs keep it.

### Host metrics

With a log endpoint configured, the daemon also sends host health metrics (CPU, memory and page cache, disk and network I/O, store usage, session VM memory; see the runner README, "Metrics") every 30 seconds as OpenTelemetry metrics over OTLP/HTTP, with the same credentials file.

- `--metrics-otlp-url URL`: the metrics endpoint, `https://<host>/api/<organization>/v1/metrics` for OpenObserve. Without it the daemon uses the `--log-otlp-url` value with its trailing `/v1/logs` replaced by `/v1/metrics`. `none` turns metrics off while keeping log shipping.
- It is written to `runner.env` as `LOG_OTLP_METRICS_URL` (empty: derived from `LOG_OTLP_URL`), and later runs and `--upgrade` keep it unless a new value is passed.
- Metrics can be on without log shipping (`--log-otlp-url none --metrics-otlp-url https://...`); `--log-otlp-auth-file` then still supplies the credentials.

## What it does

1. **Preflight.** Checks root, Ubuntu, x86_64, the `vmx`/`svm` CPU flag and `/dev/kvm`.
2. **Packages.** `docker.io`, `docker-buildx`, `git`, `curl`, `jq`, `zstd`, `openssl`, `openssh-client` from the Ubuntu archive. Only missing packages are installed; installed ones are never upgraded (upgrading `docker.io` would restart dockerd and every session host). Docker is not pinned to a version.
3. **Node 24.** The exact `NODE_VERSION` from the release's `versions.env`: the official `linux-x64` tarball from nodejs.org, checked against the pinned sha256, unpacked into `/opt/node-v<version>-linux-x64`.
4. **Kata Containers.** The pinned `KATA_VERSION` static release (checked against the pinned sha256) into `/opt/kata`, with `containerd-shim-kata-v2` on the `PATH` so `docker run --runtime io.containerd.kata.v2` works. It registers the runtime in `/etc/containerd/config.toml` with `privileged_without_host_devices = true` (for containerd's CRI clients; dockerd ignores it). It writes the Kata drop-in `config.d/50-nimbalyst-session-size.toml` next to the Kata configuration in use, which enables the `default_vcpus` and `default_memory` annotations the daemon sizes session VMs with, and keeps the shipped `enable_annotations` entries (see the runner README, "Session VM size"). Then it boots a Kata container with the session host's flags (never `--privileged`, see the runner README, "Session host") and warns if any of the runner's block devices are visible inside it, and boots a Kata VM sized 2 vCPUs and 1024 MiB and fails unless it has exactly 2 vCPUs and at most 1024 MiB. Last, it turns on `reclaim_guest_freed_memory` in `config.d/60-nimbalyst-give-back.toml` and boots a VM to see that memory it frees returns to the runner; if not, it removes that file again, warns and goes on, and session VMs count with their full size (see the runner README, "Memory of session VMs").
5. **Registry mirror.** A `registry:2` pull-through cache of Docker Hub, container `nim-registry-mirror`, bound to the `docker0` address only (for example `http://172.17.0.1:5000`), with its data in the `nim-registry-mirror` volume. Each session VM's `dockerd` gets it as `--registry-mirror`, and so does a dev container's own `dockerd` (docker-in-docker), through a relay in the session VM. It saves pull time and bandwidth, not disk: each VM still keeps its own image copy. The daemon caps the cache at `REGISTRY_CACHE_MAX_GB` (default 30) and evicts the oldest blobs above it or when the docker disk has less than 10% free; see the runner README, "Docker Hub cache". With UFW active, the installer adds `ufw allow in on docker0 to <docker0 address> port <mirror port> proto tcp` (comment `nimbalyst registry mirror`): a container's connection to the host's own docker0 address goes through UFW's inbound chain, whose default deny would drop it silently and make every pull wait for timeouts. Nothing is opened to the LAN. The step also runs with `--upgrade`, and it ends by checking that a container reaches the mirror, with a warning if not.
6. **Daemon.** The release into `/opt/nimbalyst-runner/releases/<version>` (a bundle already carries its production `node_modules`; a source install runs `npm install` into `releases/dev`), and `/opt/nimbalyst-runner/current` pointed at it. The session host build context goes to `/opt/nimbalyst-runner/session-host` (Dockerfile, entrypoint, the pinned Claude Code binary, downloaded from the npm registry and checked against the pinned integrity value, and the pinned GitHub CLI `gh`, from the official `gh_<version>_linux_amd64.tar.gz` release asset checked against the pinned sha256). Each binary is fetched again only when its pinned version changes (`--upgrade` included). The daemon builds `nim-session-host:<hash>` from that directory when it starts; the session host carries `gh` at `/opt/gh/gh` and mounts it into every dev container at `/opt/nimbalyst/bin/gh`, at the end of the CLI's `PATH` (see the runner README, "GitHub access in sessions"). That build also fetches the agent's browser, headless Chromium, from Docker Hub, pinned by digest in `docker/session-host.Dockerfile` (about 275 MB, once per runner). The runner still holds no stored credentials: an optional GitHub token set on the desktop lives only in a session's CLI process environment.
7. **Configuration.** `/etc/nimbalyst-runner/runner.env` (mode 0600): `CONTROL_URL`, `RUNNER_TOKEN`, `RUNNER_NAME`, `ISOLATION`, `REGISTRY_MIRROR`, `SESSION_HOST_CONTEXT`, `DISK_PATH`, `STORE_DIR`, `LOG_LEVEL`, `LOG_OTLP_URL`, `LOG_OTLP_AUTH_FILE`, `LOG_OTLP_STREAM`, `LOG_OTLP_METRICS_URL`, `AUTO_UPDATE`, `SESSION_VM_CPUS`, `SESSION_VM_MEMORY_MB`, `SESSION_VM_MAX_CPUS`, `SESSION_VM_MAX_MEMORY_MB`, `REGISTRY_CACHE_MAX_GB` (empty: the daemon's defaults), and `SESSION_VM_GIVES_BACK_SINCE` (the installer sets it; empty: no overbooking). Other keys you add are kept, for example `SESSION_MEMORY_RESERVE_PERCENT`, the share of its size a session VM has set aside (default 50; 100 turns overbooking off).
8. **Updater.** `update-runner.sh` into `/usr/local/lib/nimbalyst-runner`, with `nimbalyst-runner-update.service` and `.timer`.
9. **Service.** `nimbalyst-runner.service`, started after Docker, restarted on failure, running `current/src/daemon/main.ts`. `KillMode=process`: a daemon restart leaves the session VMs running, and the daemon rediscovers them. The CLI processes it started are its `docker exec` children, so a restart does end running turns. The daemon saves them first, which is why the unit allows a stop 4 minutes (`TimeoutStopSec=240`), and the desktop continues them afterwards (see the runner README, "Restarts and updates"). Each start first raises the size limit of `/dev/shm`, which holds the session VMs' memory, to 90% of the RAM (see the runner README, "Session VM size").

## Verify after installing

1. **Kata isolation.** Check this first. Session hosts run under Kata without `--privileged`: dockerd ignores containerd's `privileged_without_host_devices` and would pass every runner device into a privileged container, and Kata refuses that anyway (`EEXIST` creating `/dev/full`). Run `docker run --rm --runtime io.containerd.kata.v2 --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined --device-cgroup-rule 'b *:* rwm' --device-cgroup-rule 'c *:* rwm' alpine:3 ls /dev` and compare with `lsblk` on the runner. If the runner's disks appear, the session VMs can see host devices: stop and fix the configuration before running real sessions. The installer warns about this but does not fail.
2. **containerd 2.x.** The runtime block the installer appends uses the containerd 1.x CRI plugin key (`plugins."io.containerd.grpc.v1.cri"`). If Ubuntu 26.04 ships containerd 2.x, check that `systemctl status containerd` is healthy after the install and move the block to that version's CRI runtime key if it is not.
3. `kata-runtime check` passes.
4. `journalctl -u nimbalyst-runner -f` shows `connected to control server as <runnerId>` and `built nim-session-host:...`.
5. On the control server, `node src/control/cli.ts status` lists the runner as online, with disk totals.
6. A session's dockerd uses the mirror: `docker exec nim-host-<session> docker info` lists it under "Registry Mirrors".
7. Git helpers (`git.push`, `git.mirrorHas`) run under Docker's default runtime, not Kata. They only handle bundles from the desktop, but note it when reviewing isolation.

## Releases and auto-update

Runners install and update only from releases you mint on `douglasg14b/nimbalyst` and sign with your own key. Merging upstream into the fork changes nothing on a runner until you mint a release.

- **A release** is made by `.github/workflows/runner-release.yml` (manual, `workflow_dispatch`). It builds `nimbalyst-runner-<version>.tar.gz` with `release/build-bundle.mjs` (the runner package with its production `node_modules`, the turn host `dist/host.mjs` built from `packages/runner-host`, `VERSION` and `versions.env`), writes `runner-manifest.json` (version, commit, bundle URL, sha256, size), signs the manifest with `ssh-keygen -Y sign`, checks the signature against `installer/release-signers` in the repository, and publishes the files twice: on the versioned release `runner-v<version>` and on the rolling prerelease `runner-latest`. Both are created with `--latest=false`, so they never become the repository's "latest" release. They do appear in the repository's `releases.atom` feed, but fork desktop builds use the inert updater and never read this fork's releases (see `FORK.md`).
- **Pinned versions.** `packages/runner/versions.env` pins Node (exact 24.x.y), Kata Containers, the Claude Code binary and the GitHub CLI (`GH_VERSION`, `GH_SHA256`; `docker/runner.Dockerfile` repeats them and the Claude Code version as build-arg defaults for the local simulation, and `--verify-pins` checks that they agree), each with its hash. The Claude Code version is the one of the Agent SDK in `packages/runtime` and `packages/runner-host`, since the turn host drives it with that SDK; `--verify-pins` checks this too. Every release carries that file, and an update moves the runner to exactly those versions. Docker and the other apt packages come from the Ubuntu archive and are not pinned. The `docker:dind`, `registry:2` and `alpine:3` images are pulled by tag, not digest. To bump a pin, edit the version and run `node packages/runner/release/build-bundle.mjs --verify-pins-only`: it fails and prints the hash upstream publishes for every pin that does not match. The workflow runs the same check.
- **The updater** (`nimbalyst-runner-update.timer`, every 15 minutes plus up to 5 minutes of random delay) fetches `runner-latest`'s manifest and signature and verifies them with the pinned key. It refuses anything unsigned or badly signed, a version that is not strictly newer than the running one, and a version it rolled back before. It downloads the bundle and checks its sha256 against the signed manifest, then unpacks it next to the running release. Unless it is asked not to wait, it applies the update only while the daemon's status file (`/run/nimbalyst-runner/status.json`) shows no running Claude or op processes, no save being written and no RPC in flight. A status file older than 90 seconds, or a missing one, means the daemon is not running, so there is nothing to interrupt.
  - **Applying.** It switches `current`, runs the new release's `install-runner.sh --upgrade`, checks the daemon is still idle (if it is busy, the update stays pending and a later run restarts it), restarts the daemon, and waits up to 2 minutes for the new version to report a control server connection.
  - **Asking for it.** Settings > Runners in the desktop, or `node src/control/cli.ts update <runnerId> [--force]` on the control server, starts a check now. "Force update" also skips the waiting: once the release is downloaded and checked, the daemon ends the running turns, saves them and restarts. The request is the file `force` in `/var/lib/nimbalyst-runner/update`, and the run that acts on it removes it. All checks above stay. What a run did is in `status.json` there, which the daemon reports.
  - **From a version without `runner.update`** (0.1.17 and older), force the update by hand on the runner. This ends the running turns, and they are not continued by themselves; the new version saves their work.

    ```
    sudo systemctl stop nimbalyst-runner
    sudo systemctl start nimbalyst-runner-update
    sudo systemctl start nimbalyst-runner
    journalctl -u nimbalyst-runner-update -n 50
    ```

    Always run the third command: when there was nothing newer to install, the updater leaves the service stopped.
  - **Rolling back.** If that fails, it switches back, runs the old release's `--upgrade`, restarts, and records the version in `/var/lib/nimbalyst-runner/update/bad-versions` so it is never tried again. Delete the line to allow a retry.
  - **Logs.** `journalctl -u nimbalyst-runner-update`. Run a check now with `sudo systemctl start nimbalyst-runner-update.service`.
  - **Turning it off.** Re-run the installer with `--no-auto-update`; the choice is kept in `runner.env` (`AUTO_UPDATE`). Disabling the timer by hand does not survive the next upgrade.
- **`--upgrade`** needs no flags. It keeps `runner.env` (control URL, token, name, isolation, session VM size, log settings and keys added by hand), never creates, formats, enlarges or remounts the disk store, never upgrades installed apt packages, skips the network checks and the Kata smoke test unless Kata or the session-size drop-in changed, and does not restart the daemon.
- **Releases on disk.** At most three: the current one, the previous one and the newest other one that was never rolled back.

### One-time setup

The GitHub side (default branch `fork/main`, the Actions allowlist, the `runner-release` environment, the signing key and its secret, including the Windows commands), minting a release and installing a runner are in [../SETUP.md](../SETUP.md), sections 1 to 3 and 7. An existing runner from a source install moves to the release layout by running the same install one-liner; its configuration is kept.

### Security model

The signature check protects runners against a leaked GitHub token or a compromised CI dependency publishing a release, a workflow pushed to the fork that tries to sign without your approval (the key lives only in an environment that requires you as reviewer), a tampered or swapped download (the manifest is signed and pins the bundle's sha256), and a replayed older release (runners only move to strictly newer versions and never retry a rolled-back one). It does not protect against a full takeover of your GitHub account, which can approve its own run, and the very first install trusts GitHub to serve the genuine `install.sh`, since that is where the pinned key comes from. Rotating the key means running a new `install.sh` on each runner; updates never replace the pinned key. The control server can ask for an update and for not waiting until nothing runs. It cannot choose what is installed: the updater only talks to GitHub Releases and installs only a newer release signed with the pinned key.

## Files

| Path | What |
| --- | --- |
| `/opt/nimbalyst-runner/releases/<version>` | Unpacked releases: at most the current, the previous and one more |
| `/opt/nimbalyst-runner/current`, `previous` | Symlinks to the running release and the one before it |
| `/opt/nimbalyst-runner/session-host` | Session host build context, including the Claude Code binary and the GitHub CLI |
| `/etc/nimbalyst-runner/runner.env` | Daemon environment, including the runner token |
| `/etc/nimbalyst-runner/release-signers` | The pinned release key (allowed_signers format) |
| `/etc/nimbalyst-runner/otlp-auth` | Authorization header value for the log and metrics endpoints (mode 0600), when configured |
| `/etc/nimbalyst-runner/kata-version`, `claude-version`, `gh-version` | Installed Kata, Claude Code and GitHub CLI versions |
| `/etc/systemd/system/nimbalyst-runner.service` | The service |
| `/etc/systemd/system/nimbalyst-runner-update.{service,timer}` | The updater and its 15-minute timer |
| `/usr/local/lib/nimbalyst-runner/update-runner.sh` | The updater |
| `/run/nimbalyst-runner/status.json` | The daemon's status for the updater (version, connected, running processes) |
| `/var/lib/nimbalyst-runner/update/` | Updater state: `bad-versions`, `pending`, the lock, a request not to wait (`force`), and what the last run did (`status.json`) |
| `/var/lib/nimbalyst-runner/store`, `store.img` | The session storage and its image file |
| `/var/lib/nimbalyst-runner/saves` | The newest save of each session, until the desktop has it (created by the daemon) |
| `/var/lib/nimbalyst-runner/blobs` | Files a desktop is uploading (created by the daemon) |
| `/opt/kata` | Kata Containers |
| Docker volume `nim-mirrors` | Bare git mirrors, one per repository (created by the daemon) |
| Docker volume `nim-config` | The newest copy of each desktop's Claude config, so only changes are sent (created by the daemon) |
| Docker volume `nim-registry-mirror` | The image cache |
| Docker volumes `nim-home-<session>` | Claude files of older sessions; new sessions have them in the session storage |
