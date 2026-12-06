# Runner host installer

`install-runner.sh` turns an Ubuntu Server 26.04 VM into a Nimbalyst runner: the machine that hosts one Kata microVM per runner session and runs the runner daemon.

> [!WARNING]
> Untested on a real host as of 2026-12-05. It was written and reviewed on a Windows development machine without `/dev/kvm`. Treat the first run as a supervised one and check every step listed under "Verify after installing".

## Requirements

- Ubuntu Server 26.04, x86_64.
- Nested virtualization: the VM must see `/dev/kvm`. On Proxmox, set the VM's CPU type to `host` and enable nesting on the node (`kvm_intel nested=1` or `kvm_amd nested=1`).
- Outbound HTTPS to the control server, `nodejs.org`, `github.com` (Kata release), `registry.npmjs.org` (the Claude Code binary) and Docker Hub.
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
sudo ./install-runner.sh \
  --control-url wss://control.example.com:8787 \
  --token-file ./runner.token \
  --name runner-1
```

Running it again is safe. Each step checks what is already installed. Omit `--control-url` and `--token-file` on later runs to keep the configured values; the name, isolation mode, mirror port and any settings you added to `runner.env` by hand are kept too.

Options: `--isolation runc` (local testing only, never untrusted code), `--mirror-port` (default 5000), `--kata-version` (default: the release's pinned version), `--source DIR` (install the `packages/runner` checkout `DIR` as version `dev`), `--auto-update` / `--no-auto-update` (default: on for releases, off for `dev`), `--upgrade` (the updater's mode, see below).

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

## What it does

1. **Preflight.** Checks root, Ubuntu, x86_64, the `vmx`/`svm` CPU flag and `/dev/kvm`.
2. **Packages.** `docker.io`, `docker-buildx`, `git`, `curl`, `jq`, `zstd`, `openssl`, `openssh-client` from the Ubuntu archive. Only missing packages are installed; installed ones are never upgraded (upgrading `docker.io` would restart dockerd and every session host). Docker is not pinned to a version.
3. **Node 24.** The exact `NODE_VERSION` from the release's `versions.env`: the official `linux-x64` tarball from nodejs.org, checked against the pinned sha256, unpacked into `/opt/node-v<version>-linux-x64`.
4. **Kata Containers.** The pinned `KATA_VERSION` static release (checked against the pinned sha256) into `/opt/kata`, with `containerd-shim-kata-v2` on the `PATH` so `docker run --runtime io.containerd.kata.v2` works. It registers the runtime in `/etc/containerd/config.toml` with `privileged_without_host_devices = true`, then boots a privileged Kata container and warns if any of the runner's block devices are visible inside it.
5. **Registry mirror.** A `registry:2` pull-through cache of Docker Hub, container `nim-registry-mirror`, bound to the `docker0` address only (for example `http://172.17.0.1:5000`), with its data in the `nim-registry-mirror` volume. Each session VM's `dockerd` gets it as `--registry-mirror`. It saves pull time and bandwidth, not disk: each VM still keeps its own image copy.
6. **Daemon.** The release into `/opt/nimbalyst-runner/releases/<version>` (a bundle already carries its production `node_modules`; a source install runs `npm install` into `releases/dev`), and `/opt/nimbalyst-runner/current` pointed at it. The session host build context goes to `/opt/nimbalyst-runner/session-host` (Dockerfile, entrypoint and the pinned Claude Code binary, downloaded from the npm registry and checked against the pinned integrity value). The daemon builds `nim-session-host:<hash>` from that directory when it starts.
7. **Configuration.** `/etc/nimbalyst-runner/runner.env` (mode 0600): `CONTROL_URL`, `RUNNER_TOKEN`, `RUNNER_NAME`, `ISOLATION`, `REGISTRY_MIRROR`, `SESSION_HOST_CONTEXT`, `DISK_PATH`, `STORE_DIR`, `LOG_LEVEL`, `LOG_OTLP_URL`, `LOG_OTLP_AUTH_FILE`, `LOG_OTLP_STREAM`, `AUTO_UPDATE`. Other keys you add are kept.
8. **Updater.** `update-runner.sh` into `/usr/local/lib/nimbalyst-runner`, with `nimbalyst-runner-update.service` and `.timer`.
9. **Service.** `nimbalyst-runner.service`, started after Docker, restarted on failure, running `current/src/daemon/main.ts`. `KillMode=process`: a daemon restart leaves the session VMs running, and the daemon rediscovers them. The CLI processes it started are its `docker exec` children, so a restart does end running turns; this is why updates wait for an idle daemon.

## Verify after installing

1. **Kata and `--privileged`.** Check this first. `privileged_without_host_devices` is an option of containerd's CRI plugin, and dockerd may not apply it to the containers it starts. Run `docker run --rm --runtime io.containerd.kata.v2 --privileged alpine ls /dev` and compare with `lsblk` on the runner. If the runner's disks appear, the session VMs can see host devices: stop and fix the configuration before running real sessions. The installer warns about this but does not fail.
2. **containerd 2.x.** The runtime block the installer appends uses the containerd 1.x CRI plugin key (`plugins."io.containerd.grpc.v1.cri"`). If Ubuntu 26.04 ships containerd 2.x, check that `systemctl status containerd` is healthy after the install and move the block to that version's CRI runtime key if it is not.
3. `kata-runtime check` passes.
4. `journalctl -u nimbalyst-runner -f` shows `connected to control server as <runnerId>` and `built nim-session-host:...`.
5. On the control server, `node src/control/cli.ts status` lists the runner as online, with disk totals.
6. A session's dockerd uses the mirror: `docker exec nim-host-<session> docker info` lists it under "Registry Mirrors".
7. Git helpers (`git.push`, `git.mirrorHas`) run under Docker's default runtime, not Kata. They only handle bundles from the desktop, but note it when reviewing isolation.

## Releases and auto-update

Runners install and update only from releases you mint on `douglasg14b/nimbalyst` and sign with your own key. Merging upstream into the fork changes nothing on a runner until you mint a release.

- **A release** is made by `.github/workflows/runner-release.yml` (manual, `workflow_dispatch`). It builds `nimbalyst-runner-<version>.tar.gz` with `release/build-bundle.mjs` (the runner package with its production `node_modules`, `VERSION` and `versions.env`), writes `runner-manifest.json` (version, commit, bundle URL, sha256, size), signs the manifest with `ssh-keygen -Y sign`, checks the signature against `installer/release-signers` in the repository, and publishes the files twice: on the versioned release `runner-v<version>` and on the rolling prerelease `runner-latest`. Both are created with `--latest=false`, so they never become the repository's "latest" release. They do appear in the repository's `releases.atom` feed, which electron-updater's GitHub provider reads (see the note in `.github/workflows/publish-cli.yml`); if desktop builds update from this fork's releases, check that a `runner-v*` entry at the top of the feed does not break their update check.
- **Pinned versions.** `packages/runner/versions.env` pins Node (exact 24.x.y), Kata Containers and the Claude Code binary, each with its hash. Every release carries that file, and an update moves the runner to exactly those versions. Docker and the other apt packages come from the Ubuntu archive and are not pinned. The `docker:dind`, `registry:2` and `alpine:3` images are pulled by tag, not digest. To bump a pin, edit the version and run `node packages/runner/release/build-bundle.mjs --verify-pins-only`: it fails and prints the hash upstream publishes for every pin that does not match. The workflow runs the same check.
- **The updater** (`nimbalyst-runner-update.timer`, every 15 minutes plus up to 5 minutes of random delay) fetches `runner-latest`'s manifest and signature and verifies them with the pinned key. It refuses anything unsigned or badly signed, a version that is not strictly newer than the running one, and a version it rolled back before. It downloads the bundle and checks its sha256 against the signed manifest, then unpacks it next to the running release. It applies the update only while the daemon's status file (`/run/nimbalyst-runner/status.json`) shows no running Claude or op processes and no RPC in flight. A status file older than 90 seconds, or a missing one, means the daemon is not running, so there is nothing to interrupt.
  - **Applying.** It switches `current`, runs the new release's `install-runner.sh --upgrade`, checks the daemon is still idle (if it is busy, the update stays pending and a later run restarts it), restarts the daemon, and waits up to 2 minutes for the new version to report a control server connection.
  - **Rolling back.** If that fails, it switches back, runs the old release's `--upgrade`, restarts, and records the version in `/var/lib/nimbalyst-runner/update/bad-versions` so it is never tried again. Delete the line to allow a retry.
  - **Logs.** `journalctl -u nimbalyst-runner-update`. Run a check now with `sudo systemctl start nimbalyst-runner-update.service`.
  - **Turning it off.** Re-run the installer with `--no-auto-update`; the choice is kept in `runner.env` (`AUTO_UPDATE`). Disabling the timer by hand does not survive the next upgrade.
- **`--upgrade`** needs no flags. It keeps `runner.env` (control URL, token, name, isolation, log settings and keys added by hand), never creates, formats or remounts the disk store, never upgrades installed apt packages, skips the network checks and the Kata smoke test unless Kata changed, and does not restart the daemon.
- **Releases on disk.** At most three: the current one, the previous one and the newest other one that was never rolled back.

### One-time setup

1. Generate the release key on your machine, without a passphrase, because the workflow cannot enter one:

   ```sh
   ssh-keygen -t ed25519 -C runner-release -f ~/.ssh/nimbalyst-runner-release
   ```

2. Put its public half into `packages/runner/installer/release-signers`, replacing the `PLACEHOLDER-...` line. The workflow refuses to run while the placeholder is there. The file must hold exactly this one line:

   ```sh
   printf 'runner-release namespaces="nimbalyst-runner-release" %s\n' "$(cat ~/.ssh/nimbalyst-runner-release.pub)"
   ```

   Commit it and push it to the fork's `main`. The workflow must also be on `main` to be dispatchable.

3. Create the `runner-release` environment: on GitHub, open the fork's Settings > Environments > New environment, name it `runner-release`, tick "Required reviewers" and add yourself. Optionally restrict "Deployment branches and tags" to `main`. Every release run then waits for your approval before it can read the key.

4. Add the private key as the environment's secret:

   ```sh
   gh secret set RUNNER_SIGNING_KEY --env runner-release --repo douglasg14b/nimbalyst < ~/.ssh/nimbalyst-runner-release
   ```

   Keep the private key offline afterwards (or delete it; a new key means re-running `install.sh` on every runner, see the security model).

5. Enable Actions on the fork: open its Actions tab and confirm "I understand my workflows, go ahead and enable them". Under Settings > Actions > General, any policy that allows `actions/checkout` and `actions/setup-node` works.

6. Mint a release, then approve the run's deployment on its Actions page:

   ```sh
   gh workflow run runner-release.yml -f version=0.1.0 --repo douglasg14b/nimbalyst
   ```

   Later releases need a strictly higher version; the workflow refuses an existing or older one.

7. Install a runner (on the runner VM, with its token in `./runner.token`):

   ```sh
   curl -fsSL https://github.com/douglasg14b/nimbalyst/releases/download/runner-latest/install.sh \
     | sudo bash -s -- --control-url wss://nimbalyst-runners.moochermedia.co/v1/connect --token-file ./runner.token --name runner-1
   ```

   Any other `install-runner.sh` option can follow (`--store-device`, `--log-otlp-url`, ...). An existing runner from a source install moves to the release layout the same way; its configuration is kept.

### Security model

The signature check protects runners against a leaked GitHub token or a compromised CI dependency publishing a release, a workflow pushed to the fork that tries to sign without your approval (the key lives only in an environment that requires you as reviewer), a tampered or swapped download (the manifest is signed and pins the bundle's sha256), and a replayed older release (runners only move to strictly newer versions and never retry a rolled-back one). It does not protect against a full takeover of your GitHub account, which can approve its own run, and the very first install trusts GitHub to serve the genuine `install.sh`, since that is where the pinned key comes from. Rotating the key means running a new `install.sh` on each runner; updates never replace the pinned key. The control server cannot trigger, choose or block an update: the updater only talks to GitHub Releases and only reads the daemon's local status file.

## Files

| Path | What |
| --- | --- |
| `/opt/nimbalyst-runner/releases/<version>` | Unpacked releases: at most the current, the previous and one more |
| `/opt/nimbalyst-runner/current`, `previous` | Symlinks to the running release and the one before it |
| `/opt/nimbalyst-runner/session-host` | Session host build context, including the Claude Code binary |
| `/etc/nimbalyst-runner/runner.env` | Daemon environment, including the runner token |
| `/etc/nimbalyst-runner/release-signers` | The pinned release key (allowed_signers format) |
| `/etc/nimbalyst-runner/otlp-auth` | Authorization header value for the log endpoint (mode 0600), when configured |
| `/etc/nimbalyst-runner/kata-version`, `claude-version` | Installed Kata and Claude Code versions |
| `/etc/systemd/system/nimbalyst-runner.service` | The service |
| `/etc/systemd/system/nimbalyst-runner-update.{service,timer}` | The updater and its 15-minute timer |
| `/usr/local/lib/nimbalyst-runner/update-runner.sh` | The updater |
| `/run/nimbalyst-runner/status.json` | The daemon's status for the updater (version, connected, running processes) |
| `/var/lib/nimbalyst-runner/update/` | Updater state: `bad-versions`, `pending`, the lock |
| `/opt/kata` | Kata Containers |
| Docker volume `nim-mirrors` | Bare git mirrors, one per repository (created by the daemon) |
| Docker volume `nim-registry-mirror` | The image cache |
