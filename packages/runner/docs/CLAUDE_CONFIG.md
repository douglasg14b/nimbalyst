# The user's Claude config in runner sessions

Status: design, decisions recorded 2026-12-10 and 2026-12-12.
- **Built, unreleased:** stage 1 (settings `env` forwarding), the plain config copy, and the hook check (step 2). The first two were held, by decision, until the hook check was built; all three ship together. The Node runtime (step 3, through the Dev Container Feature) is built too, unreleased. Skill dependencies (step 4), in-session notices and Corepack in every dev container (through a Feature for a repo's config, in the default image itself otherwise) are built, unreleased.
- **Next:** the shared per-runner dependency cache, after runner 0.1.11 has run on the real Kata runner. Then the Python runtime.

A runner session's CLI starts with an empty `~/.claude`. This subsystem makes it behave like the user's local CLI by delivering their config: settings, CLAUDE.md, rules, skills, hooks, agents, commands, Nimbalyst's extension plugins and the project's memory. It also gives that config what it needs to run there: hooks known to start, a runtime, installed dependencies.

## Rule: one subsystem, one place

All logic about the user's Claude config lives in two folders and one protocol file. Everything else calls in through one function and holds no knowledge of skills, hooks or runtimes. How the copy crosses the link, as the difference from what the runner has, belongs to the transfer system ([TRANSFER.md](TRANSFER.md)).

| Where | What it owns |
| --- | --- |
| `packages/runner/src/protocol/claudeConfig.ts` | The contract: owned entries, container paths, the hook check and skill dependency report types, the install time limit, the runtime table. Imported by both sides. |
| `packages/electron/src/main/services/runner/claudeConfig/` | Everything on the desktop: collect, rewrite settings paths, write the copy as a commit (or a tar for an older runner), decide when to send, report, and the in-session notices. |
| `packages/runner/src/daemon/claudeConfig/` | Everything on the runner: the import (`config.apply`, and `config.import` for an older desktop), the hook check, skill dependency installs (and, later, the dependency cache). |

Call sites outside those folders, kept to one line each and listed here so they are never lost:

- `RunnerService` (in its turn start) calls `claudeConfig.sync(...)`, giving it a `send` that hands the copy to the transfer system and resolves with the report line, the session's `rememberNotices` (a `mergeMetadata`), and `environment`: the `featuresMissing` and `featuresFailed` of `session.ensure`'s session. It passes the returned plugin paths into `RunnerExecution.plugins`, the notices into `RunnerExecution.notices`, and the settings env names into the CLI's env allowlist.
- `runnerRegistration.ts` gives it the config dir, memory dir and extension plugin loader.
- `sdkOptionsBuilder.ts` uses `remote.plugins`. `turnPrologue.ts` writes `remote.notices` into the transcript after the turn's prompt.
- The transfer system: `transfer/config.ts` (desktop) uses `claudeConfig/commit.ts` and `tar.ts`, and `daemon/transfer/index.ts` starts `ClaudeConfigImport` (`daemon/claudeConfig/import.ts`) for `config.apply` and `config.import`.
- `ClaudeConfigImport` runs the import script in the session host with the home path, the cwd key and `CLAUDE_CONFIG_ENTRIES`. After a good unpack it runs `checkHooks(dockerHookCheckIO(...))`, then `installSkillDeps(dockerSkillDepsIO(...))`, with the session's `ExecTarget`, and writes `configImportLine(...)` to stdout.
- `containers.ts` sets `CLAUDE_HOME_MOUNT` to `RUNNER_CLAUDE_HOME`. `buildSetupArg` passes the runtime table as the setup spec's `additionalFeatures`, a host fact a spec cannot override. The built-in default image is built from `RUNNER_DEFAULT_DEV_DOCKERFILE` (protocol: `node:<RUNNER_NODE_VERSION>-bookworm-slim` plus git and Corepack `RUNNER_COREPACK_VERSION`), tagged `nim-default-dev:<12 hex of its sha256>`. `runSetup` logs the setup result's `featuresFailed` as one warning and returns `featuresMissing` and `featuresFailed`; `daemon.ts` puts them on `session.create`'s `SessionInfo`, which the control server passes through `session.ensure` unchanged.
- Session setup (`nim-session-setup.mjs`): `devcontainerUpArgs` adds `--additional-features <the table as JSON>`. `upWithFeatureFallback` retries `up` once without it and returns `featuresFailed`. After `up`, `missingFeatures` reads the dev container's `devcontainer.metadata` label and returns the table's Features it lacks.- `runnerGit.ts` (desktop): `RUNTIME_KEY`, a hash of the runtime table and the default image's Dockerfile, ends every envKey. `formatEnvKey` (renderer, `runnerFormat.ts`) accepts that suffix when it names an environment in Settings > Runners.
- The exec prelude (`exec.ts`) is unchanged. `CLI_PATH_PRELUDE` appends the runner's tools to the container's own PATH, which already starts with the Feature's Node. The hook check runs under the same constant.

The current build follows this layout (steps 1 to 4 of the plan):
- **Desktop:** `claudeConfig/collect.ts` scans and fingerprints, `settings.ts` rewrites settings paths, `tar.ts` writes the tar, and `sync.ts` holds `ClaudeConfigSync`, the one entry point. `sync()` owns the fingerprint cache, the size cap and the settings env names. It also reads the `config.import` line, logs it and returns its results and the notices. `notices.ts` words each notice and keeps the record of the ones a session has shown.
- **Runner:** `daemon/claudeConfig/importScript.ts` holds the `config.import` script and its stdout line. `hookCheck.ts` holds the hook check, covering both the TypeScript side (parse, plan, rewrite) and the in-container verdict script. `skillDeps.ts` holds the skill dependency installs: the lockfile listing, the plan, the in-container install script and the failure records.
- **Protocol:** `protocol/claudeConfig.ts` holds the owned entries, the home path, `HookCheckResult` and `HookCheckReport`, `SkillDepsResult` and `SkillDepsReport`, `SKILL_DEPS_TIMEOUT_SECONDS`, and the runtime pins: `RUNNER_NODE_VERSION`, `RUNNER_COREPACK_VERSION`, `RUNNER_DEV_CONTAINER_FEATURES` and `RUNNER_DEFAULT_DEV_DOCKERFILE`.
- **Runtimes:** no runner code beyond the table, the `--additional-features` argument, the fallback, the label read, the default image's Dockerfile and the envKey hash. The Features install Node and Corepack in a repo's config.

## The data flow

1. **Scan.** Before a turn, the desktop scans the config and computes a fingerprint (paths, sizes, mtimes). It sends nothing if nothing changed since the last copy to that session and the session was not rebuilt.
2. **Send.** It commits the copy and sends only what the runner does not have yet. The copy never includes `node_modules`, `.venv`, `.git` or `skills/.trash`.
3. **Import.** The runner unpacks the commit from its store (the `nim-config` volume, which no session mounts) into the session's home. "`config.import`" below means this step, whichever op started it. A complete skill dependency install in the old copy moves into the new one (below).
4. **Check and install.** It checks every hook inside the dev container and removes the hooks that cannot start. Then it installs the dependencies of each copied folder whose lockfile has none installed. It prints both results in one line.
5. **Report.** The desktop logs the results and returns the notices for problems the session has not been told about. The turn writes them into the transcript after its prompt. All of this happens before the turn's CLI starts.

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
- **The report:** `config.import` prints one stdout line, `{"hookCheck":{"hooks":[{file, event, command, ok, reason?}], "error"?},"skillDeps":{...}}` (`HookCheckReport` in the protocol). The desktop logs each disabled hook once per copy as a warning (event, command, file, reason), `sync()` returns the results, and the session gets a notice once per disabled hook (see "Reporting"). A runner older than the check prints nothing, which means no report.
- **Hooks that pass** run exactly as written (after the config-dir path rewrite).

Only user-level hooks are checked. Project hooks come with the repo and run against the project's own image, as they would for anyone who cloned it.

A hook can still start and then fail at run time, for example a missing environment variable. That is the user's hook behaving as it would locally, and it shows up as the CLI shows it locally.

## Runtimes

### The table

Node and Corepack get into a repo's own dev container through the standard Dev Container Feature mechanism, not runner plumbing; the default image carries the same versions itself (data flow, item 4). The runtime table is `RUNNER_DEV_CONTAINER_FEATURES` in `protocol/claudeConfig.ts`: Feature reference to options, everything pinned exactly. The first release has Node only (decided), with Corepack for pnpm; Python would be another row.

| Feature | Options | Gives |
| --- | --- | --- |
| `ghcr.io/devcontainers/features/node@sha256:20ac718cc67e7999a9d3fbb8387f1a3a5d53ecbd41fe7c075ebadb8e9b431b17` (tag `2.1.2`) | `version: RUNNER_NODE_VERSION` (26.15.0, the current LTS), `pnpmVersion: "none"`, `nvmVersion: 0.41.0`, `installYarnUsingApt: true`. `nodeGypDependencies` stays at its default (true), so native add-ons can be rebuilt against Node 26. | `node`, `npm`, `npx` and `nvm` under `/usr/local/share/nvm`. The Feature's `containerEnv` puts `/usr/local/share/nvm/current/bin` first on the container's PATH. It also installs `libatomic1`, which Node 25 and later need. |
| `ghcr.io/devcontainers-extra/features/corepack@sha256:5142e3f736841bf4cd1b9d8e6a2e51885cab510d5f014eac10be9b0627a9bf97` (tag `1.0.2`, community) | `version: RUNNER_COREPACK_VERSION` (0.37.0) | `corepack`, and its `pnpm`, `pnpx`, `yarn` and `yarnpkg` shims in Node 26's bin, so they exist without `corepack enable`. It declares `installsAfter` the node Feature, and the CLI honours that with the digest reference. |

`RUNNER_NODE_VERSION` is the single Node pin and `RUNNER_COREPACK_VERSION` the single Corepack pin; the table and the default image both read them. Node is pinned separately from the runner daemon's own Node 24.

### Corepack (built)

Decided 2026-12-12: Corepack is the only pnpm in a dev container, so a repo's or skill's `packageManager` pin decides its pnpm, as it does locally. Yarn is not supported (the user's decision: nothing uses it, and this is not a general-purpose feature).

- **Why `installYarnUsingApt: true`:** Node 25 and later no longer bundle corepack, so on an image without yarn the node Feature installs yarn 1 globally with npm into Node 26's bin. The Corepack Feature's `npm install -g corepack` then stops with `EEXIST ... /usr/local/share/nvm/versions/node/v26.15.0/bin/yarn`, and setup's fallback would rebuild without every Feature, Node 26 included. With `installYarnUsingApt` the node Feature puts yarn 1 in `/usr/bin` with apt instead, and Corepack's shims, first on PATH, win. The option exists only to avoid that clash. Its costs:
  - on Debian and Ubuntu images it adds the `dl.yarnpkg.com` apt repository (`/etc/apt/sources.list.d/yarn.list`) for good, so later `apt-get update` calls in that container depend on that repository and its signing key;
  - RHEL-family and other images take the npm path still, hit EEXIST, fail the Feature build and fall back without Features: no Node 26 and no Corepack there, with the one "built without the runner's Features" notice;
  - the Corepack Feature downloads `nanolayer` from GitHub at build time (it installs through the `npm-package` Feature).
- **pnpm for an unpinned folder (decided 2026-12-12):** Corepack's default, the newest pnpm on the npm registry. Corepack asks the registry on first use (12.29.0 on 2026-12-12), downloads it and keeps it as its last known good version. A repo or skill that sets `packageManager` gets exactly that version (verified: `pnpm@9.15.0` gives 9.15.0). `COREPACK_DEFAULT_TO_LATEST` stays unset, so Corepack 0.37.0's built-in pnpm (11.29.0) is never used, and the Corepack pin does not pin the pnpm of an unpinned folder.
- **Prompts:** without a TTY Corepack prints "Corepack is about to download ..." and goes on; with a TTY (`docker exec -t`) it waits at "Do you want to continue? [Y/n]". The skill installs set `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`. A lifecycle command run with a TTY is not tried.

### Data flow

1. **Table:** `buildSetupArg` (daemon) puts the table in the setup spec as `additionalFeatures`. That is a host fact, so a session's spec cannot override it. `validateSpec` (setup script) accepts only pinned references (a tag or `@sha256:` digest) with string or boolean options.
2. **Build:** for a repo with its own dev container config, setup runs `devcontainer up --additional-features <the table as JSON>`. The Features are applied on top of the repo's config. A repo that declares the node Feature itself (say version 22) gets both installed. Ours is applied last and is the default `node`, so Node 26 runs everything, setup included (decision 5). That holds only because ours is pinned by digest: the CLI skips an additional Feature whose reference the repo's config already uses, so a tag reference (`node:2.1.2`) would lose to a repo declaring `node:2.1.2` with version 22. Verified locally with CLI 0.92.0: repo `node:1` v22 and repo `node:2.1.2` v22 both end with `node -v` v26.15.0 and v22 still installed. To bump the Feature, take the new tag's digest from ghcr.io (`docker-content-digest` of the tag's manifest).
3. **No PATH handling of ours:** the Feature's `containerEnv` sets the PATH, and the lifecycle commands and the agent's `docker exec` both inherit it. A repo's own `remoteEnv.PATH` is respected as written: it applies to the lifecycle commands, as it would locally.
4. **Default image:** repos without a config get the runner's default image, started with `docker run` and no Features. It is `RUNNER_DEFAULT_DEV_DOCKERFILE` (protocol): `node:<RUNNER_NODE_VERSION>-bookworm-slim` plus git, then `npm install -g corepack@<RUNNER_COREPACK_VERSION>` and `corepack enable`. The Node 26 image ships no yarn, pnpm or corepack (checked 2026-12-12), so nothing clashes with Corepack's shims. So it has the same Node and Corepack as a repo's config, from the same two constants. The official image already has `libatomic.so.1`. Its tag is `nim-default-dev:<first 12 hex of the Dockerfile's sha256>`, so a new pin builds a new image; the session host builds it on first use. An operator's `DEFAULT_IMAGE` (or a spec's `defaultImage`) is used as is: it gets neither the Features nor the pinned Node.
5. **No separate prebuild path:** a prebuilt environment is a session's setup, snapshotted as a base. A session cloned from a base reuses the labelled dev container: `up` starts it and builds nothing (verified: 3 s, same container).

This adds about 365 MB to a repo's environment image and about a minute to a cold build.

### The envKey hash

The desktop (`runnerGit.ts`) ends every envKey with `RUNTIME_KEY`: the first 12 hex characters of the sha256 of the JSON of the table and the default image's Dockerfile. The keys are `dc2:<tree>:<RUNTIME_KEY>`, `dcj2:<blob>:<RUNTIME_KEY>` and `default2:<RUNTIME_KEY>`. So any pin change (Node, Corepack, a Feature digest, the default image's base) gives every repo new keys, and the control server builds new bases under them; old bases age out through the normal purge. No hand bump is needed for an LTS move. The layout digit (2) still marks mount changes.

The longest key, with a sha256 repository's 64-character tree id, is 82 characters, within the control server's `ENV_KEY` limit of 128.

### Bumping the pin

Change `RUNNER_NODE_VERSION`, `RUNNER_COREPACK_VERSION` (and `nvmVersion` or a Feature's digest as wanted) in `protocol/claudeConfig.ts`; the Features and the default image both read the two version constants. Check that `node:<version>-bookworm-slim` exists on Docker Hub. A Feature's digest is the `docker-content-digest` of its tag's manifest on ghcr.io. Update the runner before the desktop: the new keys come from the desktop, and a runner that is still old would build bases for them with the old table.

### Distros the Feature does not support

The Feature's install script needs bash and a Debian, Ubuntu, RHEL-family or similar base. On `node:24-alpine` the whole build fails: `./install.sh: not found`, exit 127.

- **Fallback (decided):** only when a Feature's install script failed (the output has the CLI's `ERROR: Feature "<name>" (<ref>) failed to install!` line) does setup run `up` once more without the Features (`upWithFeatureFallback`). Both attempts share `up`'s 40 minutes.
  - Any other failure is reported at once with no retry: the repo's own broken build fails once, and a Feature that could not be fetched (ghcr.io down) fails the session start instead of silently building without Node 26.
  - If the retry succeeds, the result carries `featuresFailed`: the Feature's error line and the one before it.
  - If the retry fails too, that failure is the one reported.
  - A failing `run-user-commands` never triggers a rebuild.
- **The daemon's report:** the daemon logs a single warning per environment build: "session <id>: the runner's runtimes are not available in this environment; its dev container was built without the runner's Dev Container Features, which failed: <reason>". A later setup that reuses that container (a clone of its base) starts it with no build, no retry and no warning.
- **The session's notice:** every setup also reads the dev container's `devcontainer.metadata` label, where the devcontainer CLI lists each Feature it applied by its exact reference, and reports the table's Features that are missing (`featuresMissing`), with this build's `featuresFailed` when it fell back. The label stays on the container, so a clone of a base built without the Features reports them missing too, only without the reason. A label that cannot be read reports nothing missing. The default image gets no Features and reports nothing. The facts travel on `session.create`'s `SessionInfo`, which the control server passes through `session.ensure` unchanged, and the desktop shows one notice per session (see "Reporting").
  - Verified in local Docker (2026-12-12): see step 4 in "Plan".
- **What runs there:** the image's own `node`, for setup and the agent alike, as before the runner had a runtime. The hook check judges hooks against it.
- **Sticky:** an outage of GitHub (the nvm installer) or nodejs.org fails inside the install script, so it looks like Alpine and still falls back. Such an environment is snapshotted as a base without Node 26 and stays so until the base is purged or the pin changes.

### Network needs

A cold build fetches:
- the Features from `ghcr.io`;
- nvm from GitHub (`github.com` for its tags, `raw.githubusercontent.com` for its installer), and `nanolayer` from GitHub releases for the Corepack Feature;
- Node from `nodejs.org`;
- yarn 1 from `dl.yarnpkg.com` (apt), on Debian and Ubuntu images;
- Corepack from the npm registry, and, on first use, each pnpm version Corepack picks.

The runner's registry mirror covers Docker Hub only, not ghcr.io. A runner that cannot reach these hosts fails the Feature, and so takes the fallback: no Node runtime, reported once per environment.

### Native modules

Native add-ons in a repo's `node_modules` are built during setup by Node 26, and the agent runs the same Node, so they load. A skill dependency with native code would be built against it too. Pure-JS dependencies load under any recent Node.

## Skill dependencies

### What the two real skills need

`fix-pr-feedback` and `local-review` hold about 465 MB of `node_modules` each.

- **What fills it:** about 380 MB is `@anthropic-ai/claude-agent-sdk`, which bundles a native Claude binary per platform. A Linux install fetches only the Linux one.
- **Node version:** both run `.ts` entry points directly (`node "${CLAUDE_SKILL_DIR}/scripts/bootstrap.ts"`), and `local-review` declares `engines.node >= 24`, so both need Node 24 or newer.
- **Accounts:** both start Claude through the Agent SDK. The CLI hides the session's Claude token from the agent's shell, so the SDK reads it from the credentials file the runner writes (README, "Claude access in sessions", with its security risk); a real run in a runner session is untested. `local-review` also calls the Cursor SDK, whose key is in the skill's copied `.env` files.

Step 4 is accepted only when both skills complete a real run in a runner session.

### Decision: install in the session, with the lockfile's own tool (built)

Decided 2026-12-12. It replaced an earlier design of custom dependency units installed once per runner into a shared volume and symlinked into sessions; the user rejected custom units and symlinked caches. `node_modules` is a real folder inside the skill.

How it is built (`daemon/claudeConfig/skillDeps.ts`), as part of `config.import`, after the hook check and before the turn:
- **Which folders:** every folder in the copied owned entries (skills, plugins, hooks and the rest) that holds a lockfile. `node_modules` is never searched, so a dependency's own lockfile is not a folder to install. The listing runs as root in the session host and prints each lockfile's sha256.
- **Which tool:** the lockfile's own, one per folder, picked in this order:
  - `npm-shrinkwrap.json` or `package-lock.json`: `npm ci --no-audit --no-fund`;
  - `pnpm-lock.yaml`: `pnpm install --frozen-lockfile`, through Corepack's pnpm, so the folder's `packageManager` pin picks the version.
  - Yarn is not supported: a folder whose only lockfile is `yarn.lock` is not listed, gets no install and no notice.
  - A `pnpm-lock.yaml` folder fails where the dev container has no pnpm: an environment that fell back without the Features (Alpine, RHEL-family), whose session already got the Features notice. The failed install gets its own notice.
  - Generic only: nothing knows a skill by name. A folder with a manifest but no lockfile gets nothing.
- **Where and as whom:** one `docker exec` into the dev container, as the session user, under `CLI_PATH_PRELUDE`, in the Claude home as the container sees it. So the Feature's Node runs it, and native add-ons are built against the Node the agent runs. The installs get `CI=true` (pnpm's non-TTY purge prompt) and `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`.
- **Reinstall only on a lockfile change:** a complete install writes `node_modules/.nimbalyst-lock-sha256` holding the lockfile's sha256. The marker is removed before an install starts and written only after the tool exits 0, so a killed install is never taken as done. A folder whose marker matches its lockfile is `kept`.
- **Kept across re-imports:** the import script replaces every owned entry whenever the desktop's fingerprint changes, and the fingerprint includes memory files. Before it removes an entry, it moves each marked `node_modules` into the same folder of the new copy, when that folder is still there. A skill removed on the desktop takes its install with it. An unmarked `node_modules` (a killed install) is dropped.
- **The time limit:** `SKILL_DEPS_TIMEOUT_SECONDS`, 180 s for all installs of one import (the user's decision). Each install runs under `timeout -k 10 <seconds left>` inside the container, so a slow one gets TERM there, and KILL 10 s later, not only its `docker exec` client. So the wait can reach about 190 s, plus the hook check. The daemon's own timeout (the limit plus 60 s) only backs it up. A folder not started when the time is used up is `pending`, gets a notice, and has no failure record: it is tried on the next copy, which the desktop sends after a config change, an app restart or a rebuild. Folders install in path order, so `nimbalyst-plugins/...` goes before `skills/...` (Nimbalyst's built-in plugins carry no lockfiles).
- **One import per session at a time:** the daemon runs a session's `config.import` ops one after another (`DockerOps`), so an import the desktop retries after a lost channel waits for the previous one, whose install the time limit bounds, instead of replacing the entries under a running `npm ci`. An import whose channel is gone by the time the hook check ends skips the installs.
- **No retry on every turn:** a failed or timed-out install leaves no marker and adds `<sha256>\t<folder>` to `.nimbalyst-skill-deps-failed` in the Claude home. That file is outside the owned entries, so re-imports keep it. A folder recorded with its current lockfile is `skipped`: it is tried again when the lockfile changes, or after a rebuild (a new home volume). Records of folders gone or with a new lockfile are dropped.
- **The report:** `skillDeps` in `config.import`'s one stdout line: `{installs: [{dir, tool, lockHash, state, reason?}], error?}` (`SkillDepsReport`). States: `installed`, `kept`, `failed`, `skipped`, `pending`. A failed install never changes `config.import`'s exit code. When the session's VM stopped during the import, there is no report and the exit code is `SESSION_STOPPED_EXIT`: the desktop ensures the session again, which starts the VM, and repeats the copy, once. A second stop fails the turn with that reason. The desktop logs every state and gives one notice per failed install (see "Reporting").

Cost: each session installs its own copy. The user's two skills are about 465 MB each, so a session with both holds about 930 MB in its home volume and downloads it once, until the shared cache below exists. Locally a cold install of the Agent SDK alone took 27 s (step 4 in "Plan"); on a real runner it is not measured yet.

### Next: the shared per-runner cache (not built)

It waits until runner 0.1.11 has run on the real Kata runner, because how Kata presents volumes to a session host decides the design.

- **Shape:** one runner volume mounted into every dev container. npm and pnpm are pointed at it through their standard settings, set by `containerEnv` or an npmrc: `npm_config_cache`, and pnpm's store dir (`npm_config_store_dir`, or `store-dir`). A second session's install of the same lockfile then mostly copies from the cache instead of downloading. `node_modules` stays a real folder in the skill.
- **pnpm copies across filesystems:** pnpm hard-links from its store only on the same filesystem. The cache volume is a different filesystem from the Claude home, so pnpm copies (`package-import-method` falls back to copy). That saves the download, not the disk.
- **Container users:** dev containers run as different users (root, `vscode`, `node`, the `nim` account), so files one session's user writes into the cache must be writable by the next one's, or installs fail with EACCES. Options to weigh: a group-writable cache with a fixed gid, or a per-uid subfolder.
- **Concurrent writers:** sessions on different VMs write the same cache at once. npm's cacache writes by content hash and renames atomically; pnpm's store has its own locking. Both need checking on the volume type Kata gives, which may not honour the same rename and lock semantics.
- **Cleanup:** a size cap and an age-based purge, still to be decided.

## Reporting

`sync()` returns per copy the hook check results, the skill dependency results and the notices. The desktop logs the copy (files, bytes, plugins, hooks checked and disabled, each skill dependency folder's state; names and counts only, never file contents).

### In-session notices (built)

A problem that does not stop the turn gets a one-line notice in the session's transcript, after the turn's prompt, where start failures already appear:
- a hook disabled by the check, with the reason;
- a failed or timed-out skill dependency install, with the tool's first error lines; an install the time limit left unstarted; an install step that could not run;
- a config copy that failed or was refused (over the size cap);
- a dev container built without the runner's Features (Alpine and the like), from `featuresMissing`, with the build's reason when this start built it.

How:
- **Once per problem:** each notice has a key (a hash of what identifies the problem: the hook and its reason, the folder and its lockfile hash, the copy error, the missing Features). The session's metadata keeps the keys it has shown under `runnerConfigNotices` (the newest 200), so a later turn, a re-copy or an app restart does not show it again. A problem that changes (a new lockfile that fails too) is a new notice.
- **The transcript row:** `turnPrologue.ts` writes each notice as a raw output row of the shape the CLI uses for its own warnings, `{"type":"system","subtype":"informational","level":"warning","content":...}`. `ClaudeCodeRawParser` already renders it as an error-styled system message. It is never hidden, because the host will not offer it again.
- **The protocol addition for the Features:** two optional fields on `SessionInfo`, `featuresMissing` and `featuresFailed`, set by `session.create` when setup ran. The control server passes `session.create`'s result through `session.ensure` unchanged, so it needed no change. An older daemon omits them, which means no notice.

A Settings > Runners view of the latest report per runner is step 5.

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
4. **Skill dependencies and in-session notices (built, unreleased):** see "Skill dependencies" and "Reporting".
   - Verified locally on 2026-12-12, through a session host image built from this tree (dind) running `nim-session-setup` with the real `buildSetupArg` spec, the daemon's real `DockerOps` `config.import` op, and the desktop's real `ClaudeConfigSync`, with a fixture skill whose npm lockfile pins `is-number`:
     - **`node:24-bookworm-slim` repo config:** built with the Features in 146 s, no `featuresMissing`; the dev container's `node` was v26.15.0.
     - **First copy:** `installed` in 3 s; `require("is-number")` worked from the skill folder as `node`, and the marker held the lockfile's sha256.
     - **Re-import, same lockfile (`SKILL.md` edited):** `kept`; the edit arrived, and `node_modules/is-number/package.json` had the same inode, so nothing was reinstalled.
     - **Changed lockfile (7.0.0 to 6.0.0):** `installed`, and 6.0.0 loaded.
     - **A broken lockfile (a package the registry answers 404 for):** `failed` with npm's error, one notice, and the copy and turn went on. The next copy reported it `skipped`, with no notice.
     - **The time limit (15 s for the test):** an install fetching from an unroutable address was stopped (`failed`, "did not finish within the time limit"), with no marker and no npm process left in the dev container. The run returned after 27 s with the 15 s limit, so TERM did not end npm at once and the KILL 10 s later probably did (inferred, not traced).
     - The failure reason's line selection (`grep -i -m 3 err`, else the last three lines) was changed after this run. It was checked by itself under `/bin/sh` in `node:26.15.0-bookworm-slim` (dash) and `node:24-alpine` (busybox), and by the unit test.
     - **`node:24-alpine` repo config:** the Features failed and the retry succeeded in 21 s, with `featuresMissing` (the node Feature) and `featuresFailed`. A second setup reused the container in 2 s and reported `featuresMissing` without `featuresFailed`. The session got one notice, and its skill installed with the image's Node 24.
   - A cold `npm ci` of a fixture depending only on `@anthropic-ai/claude-agent-sdk` (0.3.346, as a non-root user in `node:26.15.0-bookworm-slim` on Docker Desktop) took 27 s and 649 MB: npm installed both the glibc and the musl Linux binary (about 290 MB each).
   - **Corepack, verified locally on 2026-12-12** the same way (session host from this tree, real setup, real `config.import` and `ClaudeConfigSync`), with two fixture skills sharing one `pnpm-lock.yaml` (lockfile 9.0, `is-number` 7.0.0), one pinned to `pnpm@9.15.0` and one unpinned. Checks ran as the session user under plain `/bin/sh -c`, no TTY:
     - **`debian:bookworm-slim` repo config, no user** (setup creates `nim` after the build): built with both Features in 150 s, nothing missing. `node` v26.15.0 from `/usr/local/share/nvm/current/bin`, `corepack --version` 0.37.0, `corepack enable` exit 0. `pnpm -v` 9.15.0 in a folder pinned to it, 12.29.0 unpinned. Both skills `installed` (the unpinned one by pnpm 12.29.0), and `is-number` loaded from each. `nim` is not in the `nvm` group here (the Feature ran before the user existed), so `corepack enable` succeeds only because the shims it would link already exist. A global `npm install -g` by that user would presumably get EACCES (not tried).
     - **`mcr.microsoft.com/devcontainers/base:bookworm`, `remoteUser: vscode`:** 132 s, nothing missing, `vscode` in the `nvm` group; the same results.
     - **No config (the default image, Node and Corepack in its own Dockerfile, no Features):** a cold setup in a new session host (pulling `node:26.15.0-bookworm-slim` and building the image, 501 MB) took 120 s; a second setup reused the container in 1 s. The session user is `node` (uid 1000, the image's own). `node` v26.15.0 from `/usr/local/bin`, `corepack --version` 0.37.0, and Corepack's `pnpm`, `pnpx`, `yarn` and `yarnpkg` links in `/usr/local/bin`. `corepack enable` exit 0 as `node`. `pnpm -v` 9.15.0 pinned, 12.29.0 unpinned. Both skills `installed`, and `is-number` loaded from each. `node:26.15.0-bookworm-slim` itself ships no yarn, pnpm or corepack.
     - On all three `yarn` resolves to Corepack's shim (it fetched yarn 1.22.22), ahead of the apt yarn in `/usr/bin`.
   - Not yet verified: a real runner (Kata, its network to the npm registry, ghcr.io, GitHub and `dl.yarnpkg.com`, the install times there); a RHEL-family image (expected to fall back, per the Feature scripts); the two real skills.
   - Accepted when both real skills complete a run remotely.
5. **The shared per-runner dependency cache and the Settings > Runners report.**
6. **Python runtime.**

Each step ships as runner release, then control server, then desktop. A desktop newer than its runner skips the parts the runner refuses and logs it, as the config copy does today.

## Decisions

1. **Unrunnable hooks:** checked before work starts; a hook that cannot start is disabled for the session and reported once. No run-time wrapper, no per-call errors.
2. **Runtimes in the first release:** Node only.
3. **Install timing:** skill dependencies install during `config.import`, before the turn, for at most 3 minutes in all. On a failure or the timeout the install is stopped, leaves no marker, is reported once, and the turn goes on. It is not retried on every turn: only when its lockfile changes or the session is rebuilt. (This replaced a background warm-up into a shared cache.)
4. **Alpine and other distros the Feature does not support:** setup retries the build once without the Feature and reports once that the Node runtime is not available in that environment. The container then runs the image's own `node`, as before. The default image is Debian on the pinned Node and Corepack.
5. **Node for everything, setup included.** The pinned LTS is the container's default `node` for both dev container setup and the agent.
   - **Why setup too:** compiled add-ons (`better-sqlite3`, for example) built by one Node major do not load in another. Setup builds them during `devcontainer up`, so setup has to use the pinned Node as well.
   - **Accepted cost:** every project runs the pinned Node on runners, even one whose image or own node Feature picked an older Node (this repo's image picks Node 24). A project that cannot run on the current LTS behaves differently on a runner than locally.
   - **Mechanism:** the official node Feature, added with `--additional-features` from the one runtime table, version pinned exactly. Its `containerEnv` PATH reaches the lifecycle commands and the agent alike. A repo's own `remoteEnv.PATH` is respected, with no PATH injection by the runner.
   - **Rebuilds:** the envKey ends with a hash of the table, so a new pin rebuilds prebuilt environments with no hand bump.
6. **The default image needs no Feature:** it is built from the official `node:<pinned version>-bookworm-slim` and installs the pinned Corepack itself, from the same constants as the Features table (2026-12-12: chosen over running the default image through `devcontainer up` with the Features). An operator's `DEFAULT_IMAGE` is used as is.
7. **Pins:** `nvmVersion` and the Corepack version are pinned exactly too; `pnpmVersion` is `"none"`. `nodeGypDependencies` stays at its default (true), so native add-ons can be rebuilt against the pinned Node.
8. **Skill dependencies (2026-12-12):** each copied folder with an npm or pnpm lockfile is installed with that lockfile's own tool (`npm ci`, `pnpm install --frozen-lockfile`) inside the dev container, as the CLI's user. Yarn is not supported: a yarn-only folder is skipped without a notice. Generic: no knowledge of specific skills. No custom dependency units and no symlinked cache; `node_modules` is a real folder in the skill. Reinstall only when the folder's lockfile hash changes; the success marker is written only after a complete install.
9. **The shared per-runner cache waits** until runner 0.1.11 has run on the real Kata runner ("Next: the shared per-runner cache").
10. **In-session notices (2026-12-12):** a problem that does not stop the session (a disabled hook, a failed or timed-out install, a refused or failed copy, an environment built without the Features) is shown once per session as a one-line notice in its transcript.
11. **Corepack (2026-12-12):** Corepack in every dev container: in a repo's config through the community Corepack Feature, pinned by digest and version, with the node Feature's `pnpmVersion: "none"` and `installYarnUsingApt: true` (the only way its yarn does not clash with Corepack's; costs in "Corepack"); in the default image by its own Dockerfile, at the same version. Node stays on 26. An unpinned folder gets the newest pnpm from the npm registry (Corepack's default); `packageManager` pins it.
