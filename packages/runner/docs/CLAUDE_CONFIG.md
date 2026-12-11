# The user's Claude config in runner sessions

Status: design, decisions recorded 2026-12-10.
- **Built, unreleased:** stage 1 (settings `env` forwarding), the plain config copy, and the hook check (step 2). The first two were held, by decision, until the hook check was built; all three ship together.
- **Proposed here:** runtimes and skill dependencies.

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
- `containers.ts` sets `CLAUDE_HOME_MOUNT` to `RUNNER_CLAUDE_HOME`.
- Session setup (`nim-session-setup.mjs`, `binaryMounts`) mounts the runtimes and the dependency cache into dev containers. New mounts change how dev containers are created, so the envKey version is bumped (`dc2` to `dc3`, as for `gh`) and every prebuilt environment is rebuilt once.
- The exec prelude (`exec.ts`): `CLI_PATH_PRELUDE` is the CLI's PATH line. The hook check runs under the same constant, so it checks hooks against the PATH they will run with. Step 3 puts the runtime first in it.
- Pins: one `RUNTIME_*` block in `versions.env`, read generically by the installer and `build-bundle.mjs` (no per-runtime code there).

The current build follows this layout (steps 1 and 2 of the plan):
- **Desktop:** `claudeConfig/collect.ts` scans and fingerprints, `settings.ts` rewrites settings paths, `tar.ts` writes the tar, and `sync.ts` holds `ClaudeConfigSync`, the one entry point. `sync()` owns the fingerprint cache, the size cap and the settings env names. It also reads the hook check line, logs it and returns its results.
- **Runner:** `daemon/claudeConfig/importScript.ts` holds the `config.import` script. `hookCheck.ts` holds the hook check, covering both the TypeScript side (parse, plan, rewrite) and the in-container verdict script.
- **Protocol:** `protocol/claudeConfig.ts` holds the owned entries, the home path, and `HookCheckResult` and `HookCheckReport`.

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

### The supported set

A table in `protocol/claudeConfig.ts`, one entry per runtime. Adding a runtime is a new entry plus a pin. The first release has Node only (decided); Python is the planned second entry.

| Runtime | Provides | Pinned build | Installs with |
| --- | --- | --- | --- |
| `node` | `node`, `npm`, `npx`, `corepack` | The current Node.js LTS, official linux-x64 tarball (glibc). That is Node 26 (Lithium) as of 2026-12-10; the pin moves to each new LTS when it is released. It is pinned separately from the runner daemon's own Node 24. | `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` via corepack |
| `python` (later) | `python3`, `uv`, `uvx` | python-build-standalone `install_only` (glibc) plus a pinned `uv` | `uv sync --frozen`, or `uv pip install -r requirements.txt` |

### How they get there

Like `gh` today:
- **Download:** the installer downloads each pinned build with a checksum check.
- **Packaging:** the build goes into the session host image.
- **Mounting:** session setup mounts it read-only at `/opt/nimbalyst/runtimes/<id>` in every dev container.

The runtime lives on the runner, not in any image, so no dev container image grows. It goes first on PATH for dev container setup and the agent alike (decision 5), so hooks, skills and the project all run the pinned Node.

### Alpine dev containers

Glibc builds cannot run on musl.
- **Default image:** the runner's default dev container image (for repos without a dev container config) is Debian-based (`node:24` slim plus git), so this only arises when a repo's own config picks an Alpine image.
- **What happens then:** session setup detects musl and does not mount the runtimes. The hook check then disables hooks that need them, and dependency units are reported as "dev container uses musl".
- **Later:** musl builds can be added as a second build per runtime, chosen per session. That changes only the runner's disk, not image size.

### Native modules

A skill dependency with native code is built against the pinned runtime. Pure-JS and pure-Python dependencies load under any recent interpreter.

## Skill dependencies

### What the two real skills need

`fix-pr-feedback` and `local-review` hold about 465 MB of `node_modules` each.

- **What fills it:** about 380 MB is `@anthropic-ai/claude-agent-sdk`, which bundles a native Claude binary per platform. A Linux install fetches only the Linux one.
- **Node version:** both run `.ts` entry points directly (`node "${CLAUDE_SKILL_DIR}/scripts/bootstrap.ts"`), and `local-review` declares `engines.node >= 24`, so both need Node 24 or newer.
- **Accounts:** both start Claude through the Agent SDK. Whether the runner session's Claude token reaches the SDK from the agent's shell is untested. `local-review` also calls the Cursor SDK, whose key is in the skill's copied `.env` files.

Step 4 is accepted only when both skills complete a real run in a runner session.

### Dependency units

Detection is generic: any folder in the copy that holds a manifest is a unit, whether it is a skill, a hook folder or a plugin. A manifest is a `package.json` (Python's `requirements.txt` and `pyproject.toml` come with the Python runtime), with its lockfile when there is one. The copy never includes `node_modules`, `.venv` or `.git`.

A unit's key is a hash of four things: the runtime id and pinned version, the package manager, the manifest, and the lockfile. A unit without a lockfile is keyed on its manifest and reported as "no lockfile, versions may drift".

### Install once per runner

- **Inputs:** `deps.install` carries a tar of each missing unit's manifest and lockfile. It is a no-session stdin op, so a background warm-up works before any session exists.
- **Where:** a short-lived helper container with network, built from the runner's default dev container image (Debian, already present, so no new image pin). The pinned runtime is mounted at its usual path, and the unit is installed directly at its final cache path, so anything that embeds absolute paths matches what sessions see.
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
3. **The Node runtime:** LTS pin, session host image, mount, PATH first for setup and agent (decision 5), musl detection, envKey bump.
4. **Dependency units:**
   - First, the live-visibility test.
   - Desktop: detection and manifest.
   - Runner: `deps.install`, the cache volume, the install helper, links in `config.import`, cleanup, and the operations rows.
   - Accepted when both real skills complete a run remotely.
5. **Background warm-up and the Settings > Runners report.**
6. **Python runtime.**

Each step ships as runner release, then control server, then desktop. A desktop newer than its runner skips the parts the runner refuses and logs it, as the config copy does today.

## Decisions

1. **Unrunnable hooks:** checked before work starts; a hook that cannot start is disabled for the session and reported once. No run-time wrapper, no per-call errors.
2. **Runtimes in the first release:** Node only.
3. **Install timing:** warm up in the background; a session start waits up to 3 minutes for units still installing.
4. **Alpine dev containers:** the default image is already Debian; Alpine images a repo chooses get no runtimes, and what needs them is reported.
5. **Node for everything, setup included.** The pinned LTS goes first on PATH for both dev container setup and the agent.
   - **Why setup too:** compiled add-ons (`better-sqlite3`, for example) built by one Node major do not load in another. Setup builds them during `devcontainer up`, outside the agent's PATH, so setup has to use the pinned Node as well.
   - **Accepted cost:** every project runs the pinned Node on runners, even one whose image picked an older Node (this repo's image picks Node 24). A project that cannot run on the current LTS behaves differently on a runner than locally.
   - **Mechanism:**
     - `devcontainer up` gets `--remote-env PATH=/opt/nimbalyst/runtimes/node/bin:<the image's PATH>`, with the image's PATH read from its config at setup.
     - The exec prelude prepends the same folder for the agent.
     - The envKey bump rebuilds prebuilt environments under it.
   - **To verify in step 3:** that `--remote-env` PATH reaches lifecycle commands, and that this repo's `pnpm install` and `pnpm test` pass under it.
