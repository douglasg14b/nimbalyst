# Setting up runner sessions from scratch

The complete, ordered setup for runner sessions on the `douglasg14b/nimbalyst` fork: GitHub, the release signing key, tokens, the control server on Coolify behind Caddy, log shipping to OpenObserve, the runner VM, and the Nimbalyst desktop app. Follow it top to bottom when rebuilding anything; each step says where its value comes from and where it goes.

How the pieces fit:

| Piece | Where it runs | Talks to |
| --- | --- | --- |
| Control server | Coolify (Docker Compose), behind Caddy at `nimbalyst-runners.moochermedia.co` | Accepts WebSockets from runners and desktops |
| Runner daemon | The runner VM (Ubuntu Server 26.04 on Proxmox), systemd service `nimbalyst-runner` | Dials out to the control server; ships logs to OpenObserve |
| Updater | The runner VM, systemd timer `nimbalyst-runner-update` | GitHub Releases only |
| Nimbalyst desktop | Your machine | Dials out to the control server |

Details live in [deploy/coolify/README.md](deploy/coolify/README.md) (control server), [installer/README.md](installer/README.md) (runner VM, releases, auto-update, security model) and [README.md](README.md) (protocol and behavior).

## 1. GitHub repository

All in the fork's settings on github.com (`douglasg14b/nimbalyst`).

1. **Default branch: `fork/main`.** Settings > General > Default branch. `main` is a mirror of upstream that `scripts/fork/sync-upstream.mjs` fast-forwards, so nothing of ours lives there. `workflow_dispatch` workflows can only be started when their file is on the default branch. CLI: `gh repo edit douglasg14b/nimbalyst --default-branch fork/main`.
2. **Actions enabled.** Open the Actions tab and confirm enabling workflows if GitHub asks.
3. **Actions policy.** Settings > Actions > General > Actions permissions:
   - Choose "Allow douglasg14b, and select non-douglasg14b, actions and reusable workflows".
   - Leave "Allow actions created by GitHub" and "Allow actions by Marketplace verified creators" unticked.
   - In "Allow specified actions and reusable workflows", enter exactly:

     ```
     actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1,actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce,docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1,docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069,docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550
     ```

     These are the only external actions `.github/workflows/runner-release.yml` uses, at the commits it pins (`actions/checkout` v7.0.1, `actions/setup-node` v7.2.0, `docker/setup-qemu-action` v4.4.0, `docker/setup-buildx-action` v4.4.1, `docker/login-action` v4.8.0). Pinning the SHA in the allowlist allows only those commits.
   - Optional: tick "Require actions to be pinned to a full-length commit SHA".
   - With "Allow only local actions" the release run fails at startup (`startup_failure`, no jobs).
   - **When you bump an action in the workflow, update this list to the new SHA in the same change**, or the next release fails at startup.
4. **Upstream workflows (optional).** The fork carries upstream's workflows (`ci.yml`, `electron-build.yml`, `android-build.yml`, `ios-transcript-tests.yml`, `publish-cli.yml`, `publish-extension-sdk.yml`). The policy above already blocks the actions they use. To stop them from even starting: `gh workflow disable "<name>" --repo douglasg14b/nimbalyst` for each, or the "..." menu on each workflow in the Actions tab.
5. **Release environment.** Settings > Environments > New environment, named exactly `runner-release`:
   - Tick "Required reviewers" and add yourself. Every release run then waits for your approval before it can read the signing key.
   - Optional: "Deployment branches and tags" > selected branches > `fork/main`.

## 2. Release signing key

Runners install and update only from releases signed with this key. The private half lives only in the `runner-release` environment (and your password manager); the public half is committed and pinned on every runner at install.

1. **Generate it, with no passphrase** (the workflow cannot type one; the environment's required reviewer protects it instead).
   - Windows (PowerShell; the OpenSSH client is built in): `ssh-keygen -t ed25519 -C runner-release -f $HOME\.ssh\nimbalyst-runner-release`, press Enter twice at the passphrase prompt. If `.ssh` does not exist, `mkdir $HOME\.ssh` first.
   - Linux or macOS: `ssh-keygen -t ed25519 -C runner-release -f ~/.ssh/nimbalyst-runner-release`.
2. **Commit the public half** into [installer/release-signers](installer/release-signers) as one line (the workflow refuses to sign while the file holds a placeholder):

   ```
   runner-release namespaces="nimbalyst-runner-release" <contents of nimbalyst-runner-release.pub>
   ```

   Commit it on a branch, merge into `fork/main`, push.
3. **Store the private half as the environment secret** `RUNNER_SIGNING_KEY` (create the environment first; the command fails without it). The file must arrive byte for byte:
   - Windows PowerShell (its own `<` does not exist, and piping through `Get-Content` can change line endings): `cmd /c "gh secret set RUNNER_SIGNING_KEY --env runner-release --repo douglasg14b/nimbalyst < %USERPROFILE%\.ssh\nimbalyst-runner-release"`
   - Git Bash, Linux or macOS: `gh secret set RUNNER_SIGNING_KEY --env runner-release --repo douglasg14b/nimbalyst < ~/.ssh/nimbalyst-runner-release`
   - Check: `gh secret list --env runner-release --repo douglasg14b/nimbalyst` lists it.
4. **Back up the private key** in your password manager, then delete the local copy if you like.
5. **Rotating or losing the key:** generate a new pair, repeat steps 2 and 3, mint a release, then re-run the install one-liner (section 7) on every runner. Updates never replace the pinned key, so runners keep refusing releases from the new key until reinstalled.

## 3. Minting a release

```
gh workflow run runner-release.yml -f version=0.1.0 --repo douglasg14b/nimbalyst
```

- Approve it: the run's page on GitHub shows "Review deployments" for `runner-release`; or `gh run list --workflow runner-release.yml --repo douglasg14b/nimbalyst` for the run id, then approve on its page.
- Each release needs a strictly higher `X.Y.Z` than every existing `runner-v*`.
- It publishes `runner-v<version>` and refreshes the rolling prerelease `runner-latest`, which the installer and every runner's updater read. Both are marked not-latest. Fork desktop builds use the inert updater (see [FORK.md](../../FORK.md)), so these releases never reach the desktop app.
- It then pushes the local runner images (README, "Local runner") to GHCR, `ghcr.io/<owner>/nimbalyst-runner-control:<version>` and `ghcr.io/<owner>/nimbalyst-runner:<version>` for amd64 and arm64, and uploads `local-images.json` (both refs by digest) to `runner-v<version>` and `runner-latest`. The arm64 builds run under QEMU, so this takes a while. After the first release, make both packages public once (the profile's Packages tab > the package > Package settings > Change visibility), or the desktop cannot pull them. A failed image step leaves the release without `local-images.json`, and the version check refuses a rerun of the same version: mint the next one.
- Merging upstream into the fork changes nothing on runners until you mint a release.
- Pinned versions (Node, Kata, Claude Code, the GitHub CLI) are in [versions.env](versions.env); see installer/README.md, "Releases and auto-update", for bumping them.
- The Node.js that runner sessions run (the LTS, with nvm and Corepack) is pinned in `src/protocol/claudeConfig.ts` (`RUNNER_NODE_VERSION`, `RUNNER_COREPACK_VERSION`, `RUNNER_DEV_CONTAINER_FEATURES`, and the default image's `RUNNER_DEFAULT_DEV_DOCKERFILE`), not in `versions.env`. It reaches a repo's dev container through the node and Corepack Dev Container Features, and the default image installs the same versions itself; see [docs/CLAUDE_CONFIG.md](docs/CLAUDE_CONFIG.md), "Bumping the pin".
  - Follow the order in "Upgrading" (section 9): a new pin changes every environment key the desktop sends, and a runner with the old pin would build old environments under the new keys.
  - Runner hosts need outbound access to `ghcr.io`, GitHub, `nodejs.org` and the npm registry for cold environment builds. Without it, sessions build without the Node runtime and the runner log says so once per environment.

## 4. Tokens

Two kinds of shared secret, both generated by you (plus a Claude token and a GitHub token, below). Nothing can read them back later, so keep each in your password manager.

- **Runner token**, one per runner. Goes in Coolify (`CONTROL_RUNNER_TOKENS`) and on that runner (the installer's `--token-file`).
- **Client token**, one or more for desktops. Goes in Coolify (`CONTROL_CLIENT_TOKENS`) and in Nimbalyst, Settings > Runners.

Only the control server checks both kinds: the runner VM holds just its runner token, the desktop just its client token, and neither talks to the other. Every client token has full access to every runner and session; there are no per-user accounts yet, so a token per device is for revoking one device, not for separating users.

Generate with `openssl rand -hex 32`, or a password manager generator of 32+ characters. Any characters work except: `,` (separates tokens), `$` (Docker Compose interpolation in Coolify mangles it), quotes, `\` and `#` (systemd's environment file parsing), and leading or trailing spaces (trimmed). Letters, digits and `-_.~@!%+*^:` are safe.

To replace a token, change it on both sides: Coolify plus the runner (re-run the installer with `--token-file`) or plus the app.

### Claude token

Runner sessions sign in to Claude with an OAuth token from `claude setup-token` (`sk-ant-oat...`), saved in Settings > Runners. An Anthropic API key is refused.

**Security risk:** every process that runs as the session user in the dev container can read this token, not only the agent's own Claude Code process. The runner writes it to Claude Code's credentials file so that a `claude` or Agent SDK script the agent starts is signed in too; the details are in [README.md](README.md), "Claude access in sessions". A malicious repository, dependency or install script could copy it and use your Claude account from anywhere. Limit the damage:

- Run only repositories and dependencies you trust on a runner.
- Create a token only for runners, not one you use elsewhere, so you can replace it without breaking anything else.
- If a session misbehaves, revoke the token in your Claude account and save a new one in Settings > Runners. Clearing it there only stops new turns: a copy that already left the session keeps working until the token is revoked or expires.

### GitHub token

A new runner session does not start without a GitHub token: the session's first turn is refused, and an agent's `spawn_session` or `create_session` onto a runner is refused. With it, the agent in a runner session can `git fetch` and `git push` to the project's GitHub remote and use the GitHub CLI (`gh`: pull requests, issues, workflow runs). The session branch comes back to your computer after every turn as well. Removing the token later does not stop sessions already running; their next turns run without GitHub access.

Create it on github.com, signed in as the account that should push:

1. Profile picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token.
2. **Token name**: e.g. `nimbalyst-runner`. **Expiration**: pick one (90 days is a sensible default); when it expires, sessions lose GitHub access until you set a new one.
3. **Resource owner**: the user or organization that owns the repositories. An organization may require an owner to approve the token before it works.
4. **Repository access**: "Only select repositories", then pick each repository you will run sessions on.
5. **Permissions** > Repository permissions, each "Read and write": Contents, Pull requests, Issues, Workflows. Metadata (read-only) is added automatically.
6. Generate, copy the token (`github_pat_...`); GitHub shows it only once.

Then in Nimbalyst: Settings > Runners > GitHub token, either "Paste the token" (stored encrypted on this computer) or "Read from a file" with the path of a file that holds only the token.

How it reaches a session: the desktop passes it with each Claude Code start on a runner as `GH_TOKEN` (which `gh` reads), plus a git credential helper for `https://github.com` that answers with `$GH_TOKEN` when git asks. The helper is set through git's environment configuration (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`, which needs git 2.31 or later in the dev container), so the token is never written into a git config file or onto the runner's disks; it lives only in that Claude Code process's environment and the commands it starts. When the project's `origin` is on GitHub (`https://github.com/...`, `git@github.com:...` or `ssh://git@github.com/...`), the session's workspace gets `origin` set to its https URL.

What a runaway agent could do with it: anything the token allows on the selected repositories, including pushing to any branch, `main` too, force-pushing, closing or merging pull requests, editing issues and changing workflow files (which then run in your Actions). Limit the damage:

- Select only the repositories runner sessions need.
- Protect `main` with a branch ruleset: the repository's Settings > Rules > Rulesets > New branch ruleset, enforcement "Active", target the default branch, enable "Restrict deletions", "Block force pushes" and "Require a pull request before merging". The token then cannot push to, rewrite or delete `main`. It can still open a pull request and merge it itself, because it has Pull requests write. Setting "Required approvals" to 1 stops that (the token's account cannot approve its own pull request), but it applies to you too: a token acts as your account, so on a repository where you are the only collaborator a ruleset cannot tell your merges from the agent's. In that case, leave approvals at 0 and rely on reviewing what sessions push.
- Revoke it on the same Fine-grained tokens page if a session misbehaves; Clear it in Settings > Runners to stop handing it to new sessions.

## 5. Control server (Coolify behind Caddy)

Full reference: [deploy/coolify/README.md](deploy/coolify/README.md).

1. **Coolify resource:** Docker Compose, repository `douglasg14b/nimbalyst`, branch `fork/main`, base directory `/packages/runner`, compose file `/docker-compose.coolify.yaml`. Give the service no Coolify domain; Caddy fronts it.
2. **Variables in Coolify:**
   - `CONTROL_CLIENT_TOKENS`: the client tokens, comma-separated.
   - `CONTROL_RUNNER_TOKENS`: `runnerId=token` pairs, comma-separated, e.g. `proxmox-1=<token>`. The runner id is what sessions and agents use to pick the runner.
   - Optional: `CONTROL_HOST_PORT` (default 8787), `LOG_LEVEL` (default info), and the lifecycle knobs listed in the compose file. For the runner's storage: `CONTROL_CLEANUP_START` (0.8) and `CONTROL_CLEANUP_STOP` (0.7), the shares of a runner's session storage at which cleanup starts and stops, and `CONTROL_BUDGET_BYTES` (48 GB), a budget that also starts it. Cleanup reads the real size of the storage, so the budget only matters to keep Nimbalyst below that; Settings > Runners says when it is larger than the storage and so does nothing.
   - Optional, for metrics (section 6): `CONTROL_OTLP_METRICS_URL`, the OpenObserve metrics endpoint `https://logs.moochermedia.co/api/<organization>/v1/metrics`, and `CONTROL_OTLP_AUTH`, the whole `Authorization` value (`Basic ...`, the same kind of value as the runner's `otlp.auth`). Leave the URL empty for no metrics. The value is never logged. `CONTROL_OTLP_AUTH_FILE` (a file in the container holding the value) and `CONTROL_OTLP_METRICS_INTERVAL_MS` (default 60000) also work but are not in the compose file.
   - Coolify's deploy logs print the whole environment in plain text; do not paste them anywhere.
3. **Deploy**, then on the Coolify host: `curl -k https://127.0.0.1:8787/healthz` prints `ok`. The port serves TLS with a self-signed certificate the container makes at each start.
4. **Firewall on the Coolify host:** allow port 8787 only from the Caddy machine.
5. **Caddy** (`/etc/caddy/Caddyfile` on the Caddy machine; see the homelab's `servers/caddyproxy.md`): add the block from [deploy/caddy/Caddyfile](deploy/caddy/Caddyfile), with `COOLIFY_HOST` replaced by the Coolify host's address and the runner VM's subnet in `remote_ip` if it is not `192.168.2.0/24` or `192.168.30.0/24`. Then `sudo systemctl restart caddy` and check `https://nimbalyst-runners.moochermedia.co/healthz` prints `ok`.
6. **State** is one SQLite file in the `control-state` volume: runners, sessions, prebuilt environments, the event log and the operations record (how long every session start, save, stop, slim, eviction, purge and prebuild took, and how it ended). Back up that volume. Without this file the control server relearns from each runner's report which sessions are there, but not which work the desktop has already copied, so it counts them as not saved and has the runners save them again.
7. **Logs** are one JSON object per line on stdout (`time`, `level`, `service`, `msg`, fields), collected by Coolify's log drain into OpenObserve.

## 6. OpenObserve (runner logs and metrics)

The control server's logs arrive through Coolify's log drain; nothing to set up for them here. The runner daemon ships its own logs over OTLP/HTTP:

1. **Organization:** the OpenObserve organization the logs go to (`default` unless you made another).
2. **Authorization value:** in OpenObserve, Data Sources > Custom > Logs > OTEL Collector shows `Authorization: Basic ...`. Prefer a dedicated ingestion-only user to your admin login. Save just the value (`Basic ...`), one line, in a file on the runner VM, e.g. `otlp.auth`.
3. **Stream:** `nimbalyst_runner` by default.
4. These go to the installer in section 7. Caddy's block for `logs.moochermedia.co` must admit the runner VM.

What arrives: the daemon posts standard OTLP/HTTP JSON (`ExportLogsServiceRequest`) straight to OpenObserve every 5 seconds or 200 records, with headers `authorization` and `stream-name`. It does not pass through Fluent Bit, so no parser is needed; OpenObserve's OTLP ingest flattens each record into one row.

- `body`: the readable message (the control server's lines call this `msg`).
- Record attributes: `level` (lowercase `debug`/`info`/`warn`/`error`, always present, the same as the control server's lines) plus the line's own fields, e.g. `sessionId`, `processId`, `channelId`, `baseId`, `runnerId`, `method`, `image`, `path`, `err` (objects arrive as JSON strings).
- `severityText` (`INFO`...) and `severityNumber` (5, 9, 13, 17).
- Resource attributes, the same on every record: `service.name` (`nimbalyst-runner`), `service.version`, `host.name`, `runner.name`. OpenObserve turns the dots into underscores (`service_name`...).
- Time: `timeUnixNano` becomes `_timestamp`.

To query both streams with the same names, add a transform on the `nimbalyst_runner` stream in OpenObserve, e.g. `.msg = .body` and `.service = .service_name`. If shipping fails, the daemon logs `log shipping failed: HTTP <status>` to its journal and retries, keeping up to 5000 records.

### Metrics

Both programs can also send OpenTelemetry metrics, OTLP/HTTP with JSON encoding, to OpenObserve's metrics endpoint `https://<host>/api/<organization>/v1/metrics` (the same credentials as the logs; no `stream-name` header, because OpenObserve stores each metric in its own metrics stream named after it).

- **Control server:** set `CONTROL_OTLP_METRICS_URL` and `CONTROL_OTLP_AUTH` in Coolify (section 5). Every 60 seconds it sends lifecycle durations and counts and its view of each runner (sessions and bases by state, disk budget and use, online), with resource `service.name=nimbalyst-control`.
- **Runner daemon:** on by default once a log endpoint is set: it sends to the log URL with `/v1/logs` replaced by `/v1/metrics`, every 30 seconds, with resource `service.name=nimbalyst-runner`. `--metrics-otlp-url` (section 7) sets another endpoint or `none`.
- Names start with `nimbalyst_runner_`; the full list with types, units and labels is in [README.md](README.md), "Metrics". Every series has a `runner` label (the runner id) and at most a few labels from small fixed sets (`kind`, `outcome`, `source`, `phase`, `state`, `direction`); session, base, repo and branch ids never appear in metrics. According to OpenObserve's source (not yet checked against this deployment), a histogram arrives as `<name>_bucket`, `<name>_count` and `<name>_sum` (plus `_min` and `_max`), queryable with PromQL, e.g. `histogram_quantile(0.95, sum by (le, source) (rate(nimbalyst_runner_session_start_duration_seconds_bucket[1h])))`. Expect resource attributes as labels too, probably with underscores (`service_name`, `host_name`) as for logs.
- Counters and histograms are cumulative since the process started; a restart starts them again from zero, which `rate()` handles.
- If an export fails, the program logs `metrics export failed: HTTP <status>` at most once a minute and `metrics export recovered` when it works again. Nothing is queued: the next export carries the same cumulative totals.
- Per-operation detail (each session start with its phases, errors and the session id) is not a metric: it is in the control server's operations record, `GET /v1/state/operations` and `/v1/state/operations/summary` (README, "Operations").

## 7. Runner VM

Requirements (Ubuntu Server 26.04, nested virtualization, outbound HTTPS) and everything the installer does: [installer/README.md](installer/README.md).

1. **Proxmox, before the first boot.** Kata runs each session as a microVM inside this VM, so the VM needs `/dev/kvm`:
   - On the Proxmox node: `cat /sys/module/kvm_intel/parameters/nested` (or `kvm_amd`) must print `Y` or `1`. If not: `echo "options kvm-intel nested=Y" > /etc/modprobe.d/kvm-intel.conf` (AMD: `echo "options kvm-amd nested=1" > /etc/modprobe.d/kvm-amd.conf`), then reboot the node.
   - The VM's CPU type: `host` (Hardware > Processors > Type, or `qm set <vmid> --cpu host`).
   - Stop and start the VM from Proxmox after changing either; a reboot from inside the guest keeps the old CPU.
   - Disk: the session storage is a sparse image file on the root disk, at most 56 GB, unless you add `--store-size` (another maximum) or `--store-device /dev/sdX` (a dedicated virtual disk, erased and formatted XFS) to the install command. The root disk also holds Docker's images, the project history and the sessions' saves, so leave it room beside the storage. To enlarge the storage later, see section 9.
2. **Check in the VM:** `ls /dev/kvm` must exist and `grep -cE 'vmx|svm' /proc/cpuinfo` must print more than 0. If the flag is there but `/dev/kvm` is not: `sudo modprobe kvm_intel` (or `kvm_amd`); if the module is missing, `sudo apt install linux-modules-extra-$(uname -r)` and reboot.
3. **Secret files**, created without the values landing in shell history:
   - `nano runner.token`: only the runner token, one line.
   - `nano otlp.auth`: only the OpenObserve authorization value (`Basic ...`, section 6), one line.
   - `chmod 600 runner.token otlp.auth`
4. **Install** (log flags optional):

   ```
   curl -fsSL https://github.com/douglasg14b/nimbalyst/releases/download/runner-latest/install.sh \
     | sudo bash -s -- \
       --control-url wss://nimbalyst-runners.moochermedia.co/v1/connect \
       --token-file ./runner.token \
       --name proxmox-1 \
       --log-otlp-url https://logs.moochermedia.co/api/<organization>/v1/logs \
       --log-otlp-auth-file ./otlp.auth
   ```

   With the log flags the runner also sends host metrics to `.../v1/metrics` (section 6, "Metrics"); add `--metrics-otlp-url https://logs.moochermedia.co/api/<organization>/v1/metrics` to name the endpoint yourself, or `--metrics-otlp-url none` to turn metrics off. Like the log settings, it is kept across re-runs and updates.

   `install.sh` verifies the release signature and the bundle's sha256 before running anything, and pins the release key on the runner. `--name` is the display name; the runner's id is the `proxmox-1=` part of `CONTROL_RUNNER_TOKENS`, so keep them the same. Expect `kata smoke test passed` with no "visible inside a Kata container" warning.

   If it stops partway (it ends with `[install] ERROR: ...`), fix the cause and run the same command again: finished steps are skipped. Until a run completes, the daemon, its configuration and the update timer are not installed, so nothing updates by itself.
5. **Delete** the secret files: `shred -u runner.token otlp.auth`. The installer copied them into root-only files under `/etc/nimbalyst-runner/`, and upgrades keep them.
6. **Verify:** `journalctl -u nimbalyst-runner -f` shows `connected to control server as proxmox-1`; then the checks under "Verify after installing" in installer/README.md (Kata isolation first).
7. **Updates** are automatic: every 15 minutes the runner checks `runner-latest` and applies a newer signed release only while idle (no Claude process, no save and no request running), rolling back if the new daemon does not reconnect within 2 minutes. Update the control server first when the release changes the protocol version (section 9).
   - Check now: "Update" in Settings > Runners, or `sudo systemctl start nimbalyst-runner-update.service`. "Force update" does not wait until nothing runs: running turns are stopped, saved, and continued after the update.
   - What it did: `journalctl -u nimbalyst-runner-update`. Installed version: `readlink /opt/nimbalyst-runner/current`.
   - Re-run the install command only to change settings (control URL, token, name, log endpoint) or after rotating the release key (section 2), never just to update.

## 8. Nimbalyst desktop

Settings > Runners: control server URL `wss://nimbalyst-runners.moochermedia.co/v1/connect` and a client token. The runner then appears in the composer's runner picker and in `list_runners` for agents.

Settings > Runners > GitHub token, required before a runner session starts; agents in runner sessions use it to push to GitHub and use `gh` (section 4, "GitHub token").

The same page shows what fills each runner's disks, where each session's work is, and lets you save a session, free its space or delete it from the runner.

## 9. Upgrading

The control server, the runners and the desktop must speak the same protocol version (`PROTOCOL_VERSION` in `src/protocol/messages.ts`). When a new version of the code changes it, update all three, in this order:

1. **Control server.** Redeploy it in Coolify. It marks every runner of another version as outdated and starts nothing on it. Turns that are running there go on.
2. **Runners.** Mint a release (section 3). Each runner updates itself at its next check with nothing running on it. To have it at once, use "Force update" in Settings > Runners. That needs a desktop of the control server's version, so without one run `node src/control/cli.ts update <runnerId> --force` in the control server's container. A runner of version 0.1.17 or older has to be updated by hand once (installer/README.md, "The updater").
3. **Desktop.** Install the new Nimbalyst. A desktop of another version does not connect, and says whether the control server has to be redeployed or Nimbalyst updated.

Runner sessions do not work between the first step and the last. Nothing is lost meanwhile: the sessions stay on the runners, and the desktop copies their work once it is updated.

Do not mint the release before the control server is redeployed: the runners would update themselves, and an older control server cannot drive them.

- **Session records without a turn count** become turn 1. Their work counts as copied when the desktop had confirmed its last copy after the session's last activity, and otherwise as not saved. The runner then saves it by itself and the desktop fetches it.
- **Sessions with a `nim-home` volume** keep it. Their Claude files stay on the system disk until the session is deleted. New sessions have theirs in the session storage.
- **The local runner** is updated by Nimbalyst itself.

**A larger session storage.** Run the install command again with `--store-size`, for example `--store-size 90G`. It also works while sessions run. It only ever enlarges the image, and it refuses a size that could leave the root disk with less than 15 GB free, naming the largest one that fits. It has no effect with `--store-device`.

## What to keep in a password manager

- The release signing private key (section 2).
- Every runner token and client token (section 4).
- The Claude token (section 4), or at least which account it belongs to so you can revoke it.
- The GitHub token (section 4), or at least where it is so you can revoke it.
- The OpenObserve ingestion credentials (section 6).
