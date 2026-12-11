# The user's Claude config in runner sessions

Status: design, decisions recorded 2026-12-10.
- **Built, unreleased:** stage 1 (settings `env` forwarding), the plain config copy, and the hook check (step 2). The first two were held, by decision, until the hook check was built; all three ship together. The Node runtime (step 3, through the Dev Container Feature) is built too, unreleased.
- **Proposed here:** skill dependencies (a new direction, not yet approved) and the Python runtime.

A runner session's CLI starts with an empty `~/.claude`. This subsystem makes it behave like the user's local CLI by delivering their config: settings, CLAUDE.md, rules, skills, hooks, agents, commands, Nimbalyst's extension plugins and the project's memory. It also gives that config what it needs to run there: hooks known to start, a runtime, installed dependencies.

## Rule: one subsystem, one place

All logic about the user's Claude config lives in two folders and one protocol file. Everything else calls in through one function and holds no knowledge of skills, hooks or runtimes.

| Where | What it owns |
| --- | --- |
| `packages/runner/src/protocol/claudeConfig.ts` | The contract: owned entries, container paths, the manifest and check-result types and their version, the runtime table. Imported by both sides. |
| `packages/electron/src/main/services/runner/claudeConfig/` | Everything on the desktop: collect, rewrite settings paths, detect dependency units, write the tar, decide when to send, report. |
| `packages/runner/src/daemon/claudeConfig/` | Everything on the runner: the `config.import` script, the hook check, dependency installs, the dependency cache and its cleanup. |

Call sites outside those folders, kept to one line each and listed here so they are never lost:

- `RunnerService` (in its turn start) calls `claudeConfig.sync(...)`, giving it a `runOp` that feeds stdin and hands stdout to a consumer. It passes the returned plugin paths into `RunnerExecution.plugins` and the settings env names into the CLI's env allowlist.
- `runnerRegistration.ts` gives it the config dir, memory dir and extension plugin loader.
- `sdkOptionsBuilder.ts` uses `remote.plugins`.
- The op name lists: `ChannelOp`, `CHANNEL_OPS` (control server), and `DATA_OPS` and `STDIN_OPS` (daemon).
- The `config.import` case in `ops.ts` runs the import script in the session host with the home path, the cwd key and `CLAUDE_CONFIG_ENTRIES`. After a good unpack it runs `checkHooks(dockerHookCheckIO(...))` with the session's `ExecTarget` and writes `hookCheckLine(...)` to stdout.
- `containers.ts` sets `CLAUDE_HOME_MOUNT` to `RUNNER_CLAUDE_HOME`. `buildSetupArg` passes the runtime table as the setup spec's `additionalFeatures`, a host fact a spec cannot override. The built-in default image is `node:<RUNNER_NODE_VERSION>-bookworm-slim` plus git, tagged `nim-default-dev:node<version>-git-1`. `runSetup` logs the setup result's `featuresFailed` as one warning.
- Session setup (`nim-session-setup.mjs`): `devcontainerUpArgs` adds `--additional-features <the table as JSON>`. `upWithFeatureFallback` retries `up` once without it and returns `featuresFailed`.
- `runnerGit.ts` (desktop): `RUNTIME_KEY`, a hash of the runtime table, ends every envKey. `formatEnvKey` (renderer, `runnerFormat.ts`) accepts that suffix when it names an environment in Settings > Runners.
- The exec prelude (`exec.ts`) is unchanged. `CLI_PATH_PRELUDE` appends the runner's tools to the container's own PATH, which already starts with the Feature's Node. The hook check runs under the same constant.

The current build follows this layout (steps 1 to 3 of the plan):
- **Desktop:** `claudeConfig/collect.ts` scans and fingerprints, `settings.ts` rewrites settings paths, `tar.ts` writes the tar, and `sync.ts` holds `ClaudeConfigSync`, the one entry point. `sync()` owns the fingerprint cache, the size cap and the settings env names. It also reads the hook check line, logs it and returns its results.
- **Runner:** `daemon/claudeConfig/importScript.ts` holds the `config.import` script. `hookCheck.ts` holds the hook check, covering both the TypeScript side (parse, plan, rewrite) and the in-container verdict script.
- **Protocol:** `protocol/claudeConfig.ts` holds the owned entries, the home path, `HookCheckResult` and `HookCheckReport`, and the runtime table: `RUNNER_NODE_VERSION` and `RUNNER_DEV_CONTAINER_FEATURES`.
- **Runtimes:** no runner code beyond the table, the `--additional-features` argument, the fallback and the envKey hash. The Feature installs Node.

## The data flow

1. **Scan.** Before a turn, the desktop scans the config and computes a fingerprint (paths, sizes, mtimes). It sends nothing if all three hold:
   - nothing changed since the last copy to that session;
   - the session was not rebuilt;
   - every dependency unit was ready at that copy.
2. **Bundle.** It builds the tar with a manifest, `.nimbalyst/manifest.json`, listing the hooks, the dependency units and the runtimes needed.
3. **Dependencies.** For units the runner lacks, the desktop sends their manifests and lockfiles with `deps.install`. This is a stdin op that needs no session, like `git.push`; installs run in the runner's shared cache.
4. **Import and check.** `config.import` unpacks the tar into the session's home, links each ready unit from the cache, and checks every hook inside the dev container (below). It removes the hooks that cannot start and prints the results.
5. **Report.** The desktop logs the results and shows them in Settings > Runners. All of this happens before the turn's CLI starts.

The manifest's version field lets either side refuse a manifest it does not understand, instead of half-applying it.

## Hooks

### How the CLI runs hooks (observed)

On Windows, with Claude Code 2.1.341 on 2026-12-10, a `UserPromptSubmit` hook whose command does not exist ran through Git Bash (`bash -c`). It exited 127, the CLI reported `outcome: "error"`, and the turn went on.

On Linux, the runner's pinned CLI (`@anthropic-ai/claude-agent-sdk-linux-x64` 0.3.329, probed in `node:24-bookworm-slim` on 2026-12-10) behaves as follows. The hooks reference agrees: "`sh -c` on macOS and Linux".
- **Shell form:** the command runs as `/bin/sh -c <command>`. That is dash on Debian and busybox ash on Alpine. It stays `/bin/sh` with `SHELL=/bin/bash`, with `SHELL=/usr/bin/zsh`, and with bash removed from the image.
- **Exec form:** a hook with `args` is spawned directly, with no shell.
- **`"shell": "powershell"`:** without PowerShell it fails with "no PowerShell executable (pwsh or powershell) was found on PATH".
- **A missing command:** it exits 127 and is reported as `outcome: "error"` without blocking.

A hook that cannot start never blocks (only exit code 2 does). But it adds an error on every matching event: every Bash call, for a `PreToolUse` Bash hook. Per the hooks reference (not probed here), a hook with `onFailure: "block"` can block the action instead.

A user-level hook copied from Windows or macOS can fail to start remotely in these ways:
- **Missing or old interpreter:** no `node` or `python3`, or a `node` too old for `.ts`.
- **Windows-only commands and paths:** `powershell`, `cmd`, `.exe`, and paths outside `~/.claude` such as `C:\tools\x.js`.
- **Bash in `/bin/sh`:** `[[ ]]` and other bash syntax in an inline command fail under dash, which is `/bin/sh` on Debian, though they work on Windows (Git Bash) and macOS. Bash matters only when a hook names it or a script's `#!` line asks for it, and Alpine has none.
- **Windows line endings:** a script whose `#!` line ends in CR cannot start.

### Decision: check before work starts, disable what cannot start

No wrapper runs at hook time, so there is nothing to spam a log. Instead, `config.import` checks each user-level `type: "command"` hook once, inside the dev container, as the session's user, in the workspace, with the CLI's PATH. Other hook types (`prompt`, `agent`, `http`, `mcp_tool`) start no process and are not checked. The check never runs the hook itself, because hooks can have side effects and expect an event on stdin.

How it is built (`daemon/claudeConfig/hookCheck.ts`):
- **The TypeScript side:** the daemon reads the copied settings files from the session host. It splits each command into words the way sh would, expanding only a leading `~`. Each distinct hook is checked once.
- **The verdict script:** one `docker exec` into the dev container runs it as `/bin/sh`, with the same user, workspace and `CLI_PATH_PRELUDE` as the CLI. Hook values travel only in `NIMHOOK_*` environment variables, never on argv. The script prints `<i> ok` or `<i> fail <reason>` per hook.

What it checks:
- **Windows paths:** a word that is a drive path (`C:\...`, or `C:/...` with a capital letter) or a UNC path fails without looking in the container.
- **The command parses:** `/bin/sh -n -c <command>`. `-n` never executes; a `$(...)` canary confirmed this in dash and busybox.
- **Compound commands:** a command with `;`, `&&`, `||`, `|`, `$(`, backticks, `<(` or redirections gets only that parse check and a lookup of its first word.
- **The program starts:** the first word after leading `VAR=value` assignments must resolve.
  - A path must exist, not be a directory, and be executable.
  - A name must resolve with `command -v` in `/bin/sh`, so `[[` fails under dash and passes under busybox, as at run time.
  - A script's `#!` line must name an interpreter that exists (`/usr/bin/env X` needs `X` on PATH), and must not end in CR.
- **The script exists:** this applies when the program is an interpreter (`node`, `python3`, `sh`, `bash` and the like) and its first argument is the script.
  - The script is expanded first: a leading `$HOME`, `${HOME}` or `$CLAUDE_PROJECT_DIR` (the workspace).
  - Other arguments are not tested, because they may name a file the hook creates (`--log /tmp/x.log`, `sed '/x/d'`).
  - A script after an option (`node --flag x.js`), or a command with a `NODE_OPTIONS=` assignment, gets only the program lookup, because the options change how the script loads. When the check is unsure, the hook stays.
- **The interpreter can load the script, syntax only:**
  - **Node, `.js`:** `node --check`.
  - **Node, `.ts`/`.mts`/`.cts`:** the hook fails if `process.features.typescript` is false ("node v20.20.2 cannot run TypeScript"). Otherwise the types are stripped with `module.stripTypeScriptTypes` and the result goes through `node --check` as a module or CommonJS. Plain `node --check x.ts` cannot be used: it fails on Node 24, which runs `.ts` fine.
  - **Python:** `python3 -I -c` with an `ast` parse, which writes no `__pycache__`.
  - **Shell:** `sh -n`, `bash -n` and the like.
- **PowerShell:** a `"shell": "powershell"` hook needs `pwsh` or `powershell` on PATH; nothing else is checked.
- **Exec form:** an `args` hook gets the program, file and script checks on `command` and `args`, without the sh parse.

What happens with the verdicts:
- **Removal:** a hook that fails is removed from the session's copied `settings.json` or `settings.local.json` before the CLI starts. A matcher group or event left empty by the removal goes too. A file with no failing hook is not rewritten. The rewrite truncates the file in place, so its owner stays.
- **Unknowns:** only a `fail` verdict removes a hook. A hook without a verdict stays: the exec failed, or a settings file could not be read. The report's `error` says why. The check never changes `config.import`'s exit code.
- **The report:** `config.import` prints one stdout line, `{"hookCheck":{"hooks":[{file, event, command, ok, reason?}], "error"?}}` (`HookCheckReport` in the protocol). The desktop logs each disabled hook once per copy as a warning (event, command, file, reason), and `sync()` returns the results. A runner older than the check prints nothing, which means no report.
- **Hooks that pass** run exactly as written (after the config-dir path rewrite).

Only user-level hooks are checked. Project hooks come with the repo and run against the project's own image, as they would for anyone who cloned it.

A hook can still start and then fail at run time, for example a missing environment variable. That is the user's hook behaving as it would locally, and it shows up as the CLI shows it locally.

## Runtimes

### The table

Node gets into dev containers through the standard Dev Container Feature mechanism, not runner plumbing. The runtime table is `RUNNER_DEV_CONTAINER_FEATURES` in `protocol/claudeConfig.ts`: Feature reference to options, everything pinned exactly. The first release has Node only (decided); Python would be a second row.

| Feature | Options | Gives |
| --- | --- | --- |
| `ghcr.io/devcontainers/features/node@sha256:20ac718c…` (tag `2.1.2`) | `version: RUNNER_NODE_VERSION` (26.15.0, the current LTS), `pnpmVersion: 12.29.0`, `nvmVersion: 0.41.0`. `nodeGypDependencies` stays at its default (true), so native add-ons can be rebuilt against Node 26. | `node`, `npm`, `npx`, `pnpm` and `nvm` under `/usr/local/share/nvm`. The Feature's `containerEnv` puts `/usr/local/share/nvm/current/bin` first on the container's PATH. It also installs `libatomic1`, which Node 25 and later need. |

`RUNNER_NODE_VERSION` is the single Node pin. The table and the default image both read it. It is pinned separately from the runner daemon's own Node 24.

Node 25 and later no longer bundle corepack. The Feature then installs yarn through npm.

### Data flow

1. **Table:** `buildSetupArg` (daemon) puts the table in the setup spec as `additionalFeatures`. That is a host fact, so a session's spec cannot override it. `validateSpec` (setup script) accepts only pinned references (a tag or `@sha256:` digest) with string or boolean options.
2. **Build:** for a repo with its own dev container config, setup runs `devcontainer up --additional-features <the table as JSON>`. The Features are applied on top of the repo's config. A repo that declares the node Feature itself (say version 22) gets both installed. Ours is applied last and is the default `node`, so Node 26 runs everything, setup included (decision 5). That holds only because ours is pinned by digest: the CLI skips an additional Feature whose reference the repo's config already uses, so a tag reference (`node:2.1.2`) would lose to a repo declaring `node:2.1.2` with version 22. Verified locally with CLI 0.92.0: repo `node:1` v22 and repo `node:2.1.2` v22 both end with `node -v` v26.15.0 and v22 still installed. To bump the Feature, take the new tag's digest from ghcr.io (`docker-content-digest` of the tag's manifest).
3. **No PATH handling of ours:** the Feature's `containerEnv` sets the PATH, and the lifecycle commands and the agent's `docker exec` both inherit it. A repo's own `remoteEnv.PATH` is respected as written: it applies to the lifecycle commands, as it would locally.
4. **Default image:** repos without a config get the runner's default image. It is `node:<RUNNER_NODE_VERSION>-bookworm-slim` plus git, tagged `nim-default-dev:node<version>-git-1`, and needs no Feature. The official image already has `libatomic.so.1`. An operator's `DEFAULT_IMAGE` (or a spec's `defaultImage`) is used as is: it gets neither the Feature nor the pinned Node.
5. **No separate prebuild path:** a prebuilt environment is a session's setup, snapshotted as a base. A session cloned from a base reuses the labelled dev container: `up` starts it and builds nothing (verified: 3 s, same container).

This adds about 365 MB to a repo's environment image and about a minute to a cold build.

### The envKey hash

The desktop (`runnerGit.ts`) ends every envKey with `RUNTIME_KEY`: the first 12 hex characters of the sha256 of the table's JSON. The keys are `dc2:<tree>:<RUNTIME_KEY>`, `dcj2:<blob>:<RUNTIME_KEY>` and `default2:<RUNTIME_KEY>`. The table carries the Node version, which the default image also follows. So any pin change gives every repo new keys, and the control server builds new bases under them; old bases age out through the normal purge. No hand bump is needed for an LTS move. The layout digit (2) still marks mount changes.

The longest key, with a sha256 repository's 64-character tree id, is 82 characters, within the control server's `ENV_KEY` limit of 128.

### Bumping the pin

Change `RUNNER_NODE_VERSION` (and `pnpmVersion`, `nvmVersion` or the Feature's own version as wanted) in `protocol/claudeConfig.ts`. Check that `node:<version>-bookworm-slim` exists on Docker Hub. Update the runner before the desktop: the new keys come from the desktop, and a runner that is still old would build bases for them with the old table.

### Distros the Feature does not support

The Feature's install script needs bash and a Debian, Ubuntu, RHEL-family or similar base. On `node:24-alpine` the whole build fails: `./install.sh: not found`, exit 127.

- **Fallback (decided):** only when a Feature's install script failed (the output has the CLI's `ERROR: Feature "<name>" (<ref>) failed to install!` line) does setup run `up` once more without the Features (`upWithFeatureFallback`). Both attempts share `up`'s 40 minutes.
  - Any other failure is reported at once with no retry: the repo's own broken build fails once, and a Feature that could not be fetched (ghcr.io down) fails the session start instead of silently building without Node 26.
  - If the retry succeeds, the result carries `featuresFailed`: the Feature's error line and the one before it.
  - If the retry fails too, that failure is the one reported.
  - A failing `run-user-commands` never triggers a rebuild.
- **The one report:** the daemon logs a single warning per environment build: "session <id>: the runner's Node runtime is not available in this environment; its dev container was built without the Node Feature, which failed: <reason>". A later setup that reuses that container (a clone of its base) starts it with no build, no retry and no report.
- **What runs there:** the image's own `node`, for setup and the agent alike, as before the runner had a runtime. The hook check judges hooks against it.
- **Sticky:** an outage of GitHub (the nvm installer) or nodejs.org fails inside the install script, so it looks like Alpine and still falls back. Such an environment is snapshotted as a base without Node 26 and stays so until the base is purged or the pin changes.

### Network needs

A cold build fetches:
- the Feature from `ghcr.io`;
- nvm from GitHub (`github.com` for its tags, `raw.githubusercontent.com` for its installer);
- Node from `nodejs.org`;
- pnpm and yarn from the npm registry.

The runner's registry mirror covers Docker Hub only, not ghcr.io. A runner that cannot reach these hosts fails the Feature, and so takes the fallback: no Node runtime, reported once per environment.

### Native modules

Native add-ons in a repo's `node_modules` are built during setup by Node 26, and the agent runs the same Node, so they load. A skill dependency with native code would be built against it too. Pure-JS dependencies load under any recent Node.

## Skill dependencies

### What the two real skills need

`fix-pr-feedback` and `local-review` hold about 465 MB of `node_modules` each.

- **What fills it:** about 380 MB is `@anthropic-ai/claude-agent-sdk`, which bundles a native Claude binary per platform. A Linux install fetches only the Linux one.
- **Node version:** both run `.ts` entry points directly (`node "${CLAUDE_SKILL_DIR}/scripts/bootstrap.ts"`), and `local-review` declares `engines.node >= 24`, so both need Node 24 or newer.
- **Accounts:** both start Claude through the Agent SDK. Whether the runner session's Claude token reaches the SDK from the agent's shell is untested. `local-review` also calls the Cursor SDK, whose key is in the skill's copied `.env` files.

Step 4 is accepted only when both skills complete a real run in a runner session.

### Proposed direction for step 4 (not yet approved)

Proposed after the Feature rework, to replace the unit and link design below. Nothing of it is built.

- **No custom units and no symlink cache:** no `deps.install` op, no install helper container, and no links from `config.import`.
- **Bare installs in the session:** a skill's dependencies are installed with plain `npm install` or `pnpm install` inside the session's dev container, by Node 26 from the Feature, as a user would locally.
- **A transparent per-runner cache:** one runner volume mounted into every dev container. npm and pnpm are pointed at it through their standard settings, `npm_config_cache` and pnpm's store dir (`npm_config_store_dir`, or `store-dir` in an npmrc). A second session's install of the same lockfile then mostly copies from the cache instead of downloading.
- **pnpm copies across filesystems:** pnpm hard-links from its store only on the same filesystem. The cache volume is a different filesystem from the workspace, so pnpm copies (`package-import-method` falls back to copy). That saves the download, not the disk.
- **Open:** the live-visibility risk below does not apply, because nothing is written to the volume from outside a running session. Cache cleanup and its size cap are still to be decided.

### Dependency units

The rest of this section is the earlier design, superseded if the proposal above is approved.

Detection is generic: any folder in the copy that holds a manifest is a unit, whether it is a skill, a hook folder or a plugin. A manifest is a `package.json` (Python's `requirements.txt` and `pyproject.toml` come with the Python runtime), with its lockfile when there is one. The copy never includes `node_modules`, `.venv` or `.git`.

A unit's key is a hash of four things: the runtime id and pinned version, the package manager, the manifest, and the lockfile. A unit without a lockfile is keyed on its manifest and reported as "no lockfile, versions may drift".

### Install once per runner

- **Inputs:** `deps.install` carries a tar of each missing unit's manifest and lockfile. It is a no-session stdin op, so a background warm-up works before any session exists.
- **Where:** a short-lived helper container with network, built from the runner's default dev container image (Debian with the pinned Node, already present, so no new image pin). The unit is installed directly at its final cache path, so anything that embeds absolute paths matches what sessions see.
- **Cache:** one runner volume, `nim-claude-deps`, at `<runtime>-<version>/<key>/`, shared by every session. A skill costs one install per lockfile change per runner, not per session.
- **Records:** each install is a row in the control server's `operations` table (`deps.install`, with duration and outcome) and feeds the `nimbalyst_runner_*` duration metric.
- **Cleanup:** units no copy has referenced for 30 days are removed by the daemon's cleanup.

### Into the session

- **Mount:** the cache volume is mounted read-only into the session host and the dev container at `/opt/nimbalyst/deps`.
- **Links:** `config.import` links each ready unit into place, so `skills/local-review/node_modules` points at `/opt/nimbalyst/deps/node-26.x/<key>/node_modules`. A unit that is not ready gets no link and is reported. The next turn sends the copy again, which makes the link once the unit is ready.
- **Existing sessions:** sessions created before the runner has this mount get dependencies after their next rebuild.

**Risk to settle before building the links.** No current path shows that a write to a runner volume becomes visible inside an already-running Kata session host: mirrors are always written before `session.ensure`. Step 4 starts with that test. If it fails, the fallback is to copy ready units into the session's home over a session op, which costs disk per session.

### When installs happen (decided)

When the config fingerprint changes, the desktop sends the missing units to every online runner in the background, the way prebuilt environments warm up. A session start whose units are still installing waits up to 3 minutes, then starts without them, and they are linked on a later turn.

## Reporting

`sync()` returns one report per copy:
- files and bytes copied;
- each hook disabled by the check, with its reason;
- each unit's state: ready, installing, failed (with the installer's last output lines), or unsupported.

The desktop logs it (names and counts only, never file contents) and shows the latest report per runner in Settings > Runners.

## Plan

1. **Consolidate.** Move the built pieces into the layout above with no behavior change; the existing tests move with them.
2. **The hook check (built):**
   - Runner: the check script, tested under `sh` with fixture hooks (missing command, missing script, `.ts` with no or an old `node`, a Windows path, a passing hook), and run against real `node:24-bookworm-slim`, `node:20-alpine` and `alpine:3` containers.
   - `config.import`: removes failing hooks and returns the results.
   - Desktop: report.
   - Release point: the held build ships with this step.
3. **The Node runtime (built, unreleased):** the official node Feature through `--additional-features`, the runtime table, the envKey hash, the retry without the Feature and its one report, and the default image on Node 26.
   - This replaced a first build that bundled a pinned Node tarball in the session host image. That build mounted it into every dev container with shims first on PATH, and injected PATH into the lifecycle commands. All of that is removed.
   - Verified locally on 2026-12-10, through a session host image built from this tree (dind) running `nim-session-setup` with the real `buildSetupArg` spec and `@devcontainers/cli` 0.92.0:
     - **`node:24-bookworm-slim` repo config:** built with the Feature in 147 s, and no `featuresFailed`. A `postCreateCommand` saw `/usr/local/share/nvm/current/bin/node v26.15.0`, `pnpm 12.29.0` and `NIMBALYST_RUNNER=1`. The agent's `docker exec` with `CLI_PATH_PRELUDE` got the same Node and pnpm, and `libatomic.so.1` was present. A second setup reused the container in 3 s.
     - **`node:24-alpine` repo config:** the Feature build failed and the retry without it succeeded, both attempts in 25 s from a cold session host. The result carried `featuresFailed: "./devcontainer-features-install.sh: line 34: ./install.sh: not found | ERROR: Feature \"Node.js (via nvm), yarn and pnpm.\" (ghcr.io/devcontainers/features/node) failed to install! ..."`. The postCreate and the agent ran the image's v24.24.0. A second setup reused the container in 2 s, with no retry and no report.
     - **No config:** built `nim-default-dev:node26.15.0-git-1`, and the agent ran v26.15.0 with git 2.39.5.
   - Not yet verified:
     - a real runner: Kata, and whether runner hosts reach ghcr.io, github.com and nodejs.org;
     - arm64;
     - this repo's own `pnpm install` and `pnpm test` under Node 26;
     - the daemon's warning on a real runner (it is covered by a unit test with the captured result).
4. **Skill dependencies:** see "Proposed direction for step 4". It is not yet approved, and nothing is planned until it is.
   - Accepted when both real skills complete a run remotely.
5. **Background warm-up and the Settings > Runners report.**
6. **Python runtime.**

Each step ships as runner release, then control server, then desktop. A desktop newer than its runner skips the parts the runner refuses and logs it, as the config copy does today.

## Decisions

1. **Unrunnable hooks:** checked before work starts; a hook that cannot start is disabled for the session and reported once. No run-time wrapper, no per-call errors.
2. **Runtimes in the first release:** Node only.
3. **Install timing:** warm up in the background; a session start waits up to 3 minutes for units still installing.
4. **Alpine and other distros the Feature does not support:** setup retries the build once without the Feature and reports once that the Node runtime is not available in that environment. The container then runs the image's own `node`, as before. The default image is Debian on the pinned Node.
5. **Node for everything, setup included.** The pinned LTS is the container's default `node` for both dev container setup and the agent.
   - **Why setup too:** compiled add-ons (`better-sqlite3`, for example) built by one Node major do not load in another. Setup builds them during `devcontainer up`, so setup has to use the pinned Node as well.
   - **Accepted cost:** every project runs the pinned Node on runners, even one whose image or own node Feature picked an older Node (this repo's image picks Node 24). A project that cannot run on the current LTS behaves differently on a runner than locally.
   - **Mechanism:** the official node Feature, added with `--additional-features` from the one runtime table, version pinned exactly. Its `containerEnv` PATH reaches the lifecycle commands and the agent alike. A repo's own `remoteEnv.PATH` is respected, with no PATH injection by the runner.
   - **Rebuilds:** the envKey ends with a hash of the table, so a new pin rebuilds prebuilt environments with no hand bump.
6. **The default image needs no Feature:** it is built from the official `node:<pinned version>-bookworm-slim`, and its tag follows the version.
7. **Pins:** `pnpmVersion` and `nvmVersion` are pinned exactly too. `nodeGypDependencies` stays at its default (true), so native add-ons can be rebuilt against the pinned Node.
