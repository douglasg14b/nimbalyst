# @nimbalyst/runner

Run Claude Code sessions in dev containers on runners (other machines), driven from the Nimbalyst desktop as if they were local.

Setting it all up from scratch (GitHub, signing key, tokens, Coolify, Caddy, OpenObserve, the runner VM, the app): [SETUP.md](SETUP.md).

```
desktop (Nimbalyst, SDK query)  --wss-->  control server  <--wss--  runner daemon  --docker-->  dev container (claude CLI)
```

- **Control server** (`src/control/`): the only thing anyone connects to. Authenticates desktops and runners, keeps a registry of runners, forwards RPCs, and forwards byte channels by channel id. No session logic, no transcript storage, no buffering beyond socket buffers.
- **Runner daemon** (`src/daemon/`): runs on each runner (a container host, such as an Ubuntu VM) and dials **out** to the control server. Owns the containers and the Claude Code processes, their stdio, and the replay buffer. Talks to the runner's Docker engine. Runners never accept inbound connections and are never reached over SSH.
- **Client** (`src/client/`): desktop-side library. A reconnecting control server connection, plus a `spawnClaudeCodeProcess` implementation whose `SpawnedProcess` is backed by a control server channel.

The session protocol is Claude Code's own stream-json control protocol (what the Agent SDK speaks over stdio): prompts, `can_use_tool`, hooks, `sdk` MCP servers, subagents, interrupts and reattach (`initialize` returns `pending_permission_requests` to a client joining a running CLI; `Query.reinitialize()` re-sends it after a gap). This package only moves those bytes and manages lifecycle. It never parses the stream.

Wire types: [src/protocol/messages.ts](src/protocol/messages.ts). Binary framing: [src/protocol/frames.ts](src/protocol/frames.ts).

## Connections

- One WebSocket per peer: `GET /v1/connect` with `Authorization: Bearer <token>`. Peers accept either a base URL (`ws://host:8787`), to which they append `/v1/connect`, or the full URL.
  - The control server maps the token to a role and, for runners, to a fixed `runnerId`.
  - A bad or missing token gets HTTP 401 before the upgrade.
- **Control server config** comes from a JSON file whose path is in `CONTROL_CONFIG`:

  ```json
  {
    "port": 8787,
    "clientTokens": ["..."],
    "runnerTokens": { "<token>": { "runnerId": "runner-1" } }
  }
  ```

- **Frames.**
  - Text frames carry one JSON control message each.
  - Binary frames carry process bytes: `[u32 channelId BE][u8 stream][payload]`, where stream is 0 stdin, 1 stdout, 2 stderr.
- **Handshake.**
  - The control server sends `welcome` first.
  - A runner then sends `hello` with its name, version, `protocolVersion` and the processes it is still running, so a control server that restarted relearns them.
- **Compression.** The control server compresses its desktop connections (`permessage-deflate`), except for the bytes of `save.fetch` and `blob.put`, which are compressed already.
- **Ping.** Both sides use WebSocket ping every 15 s. A peer from which nothing at all arrived for 45 s is dropped; any frame counts, so a slow link that is busy with a transfer stays.

### Protocol version

`welcome` and `hello` carry `PROTOCOL_VERSION` (5 now). All three parts must have the same one, and there are no fallbacks for another.

- **A runner of another version** stays connected. The control server marks it `outdated` (`state.runners`, `list_runners`, "outdated" in the CLI), and answers `session.ensure`, `env.observe` and saves on it with `bad_request`, so no session, prebuild or turn starts there. Its updater replaces it once nothing runs on it (see [installer/README.md](installer/README.md)).
- **A control server of another version** is refused by the desktop, which says what to do: "Redeploy the control server." when it is older, "Update Nimbalyst." when it is newer. If that happens to a desktop that was connected before, it keeps trying to connect and works again once the versions match.
- **A runner that meets an older control server** only logs a warning, so the control server has to be updated first. The order is in [SETUP.md](SETUP.md), "Upgrading".

## Channels

- **Opening.**
  - A client sends `open {id, runnerId, sessionId, args, env, cwd?, attachProcessId?}`.
  - The control server allocates a `channelId` (a u32 that is never reused while the control server process lives) and forwards `open {channelId, ...}` to the runner. For a new Claude process it adds `turn`, the session's turn count with this one, and `have`, the commits the desktop holds. See [docs/TRANSFER.md](docs/TRANSFER.md), "Turns and work states".
  - The runner answers `opened {channelId, processId, replayedBytes}` or `open_failed`, and the control server relays it to the client with the client's `id`.
- **Spawn vs attach.**
  - **Spawn** (no `attachProcessId`): the runner runs `claude <args>` inside the session's container, with exactly `env` (nothing inherited from the runner) and `cwd` (default: the session's workspace directory).
  - **Attach** (`attachProcessId`): the runner binds the channel to that live process.
    - **Replacement:** if another channel is already attached, the runner silently unbinds it and drops that channel's stdin frames. The control server infers the replacement when `opened` names a `processId` already bound to another live channel, sends that channel's client `detached {reason: 'replaced'}`, and removes it. There is no runner-side `detached` message.
    - **Ordering:** the runner sends `opened` before any replayed or live stdout frames for the new channel. The control server keeps per-socket order, so clients always see `opened` first.
    - **Replay:** the runner sends the stdout buffered while detached, then live output.
    - **Exit while detached:** the runner sends `exit {channelId: null}`, which the control server does not forward. It keeps the process's output and exit status for a while (see "Process lifetime"), and an attach in that time gets `opened`, the replay, then `exit`. After it, an attach gets `open_failed {code: 'not_found'}`.
- **Data.**
  - Stdin flows client to runner, and stdout and stderr flow runner to client.
  - The control server forwards binary frames by channel id without reading the payload. A frame for an unknown channel is dropped.

### The disconnect rule

These are three different events, and they must never be confused.

| Event | Trigger | Runner action |
| --- | --- | --- |
| Session ended | Client sends `eof` (the SDK closed stdin) | Close the process's stdin. The CLI exits by itself. |
| Client went away | Client socket closes, client sends `detach`, or the control server sends `detach` | Keep the process. Buffer its stdout. Only `port.forward`, `save.fetch` and `blob.put` end with their channel. |
| Kill | `process.kill` RPC | SIGTERM to the CLI's PID inside the container. SIGKILL after `graceMs` (default 5000). |

- **Control server disconnects.** When the control server loses a runner, every channel to that runner is removed, and each client gets `detached {reason: 'runner_offline'}`. When the control server loses a client, it sends `detach` to the runner for each of that client's channels.
- **Runner processes outlive the control server connection.** After reconnecting, the runner re-sends `hello` with its live processes, and clients reattach by `processId`.

### Replay and resume

There are no acknowledgements, so a socket drop can lose stdout that was in flight, or leave the client holding half a line. Offsets make reattach exact.

- **Runner: offsets and retention.** Each process counts its stdout bytes from 0. The runner always retains the most recent stdout, attached or not, capped at `REPLAY_BUFFER_BYTES` (default 8 MiB).
  - Eviction drops entries from the front.
  - A partial line that keeps growing is sealed into continuation chunks of at most cap/16 bytes, which can also be evicted, so memory stays bounded.
  - Each entry records whether it starts a line, and a gap replay starts at the oldest retained line start.
  - Known limitation: if everything retained is the tail of one line longer than the cap, a gap replay starts mid-line.
  - Stderr is neither counted nor retained.
- **Client: counting.** The client counts the stdout payload bytes it receives for each process. On reattach it sends `open {attachProcessId, resumeFromOffset: <bytes received>}`.
- **Runner: answering an attach.**

  | Request | Replay | `opened` reports |
  | --- | --- | --- |
  | `resumeFromOffset` still retained | exactly from that offset (may start mid-line), then live | `replayFromOffset` = the requested offset, `gap: false` |
  | `resumeFromOffset` already evicted | from the oldest retained line boundary, then live | `gap: true` |
  | no `resumeFromOffset` | the stdout produced since the last detach, starting at the beginning of the line in progress at detach, then live | `gap: true` only if part of that output was evicted |

  In every case, `replayedBytes` reports how much was replayed.
- **Client: line gating.** The client passes stdout to the SDK in complete lines only, holding a partial trailing line back until its newline arrives. On `gap: true` it drops any partial line it holds, so the SDK never sees a spliced line.
- **Recovery after a gap.** Evicted output is not an error for control flow, because the SDK's `reinitialize()` recovers pending prompts. Transcript messages inside the gap are lost.
- **Stdin has no resume.** Bytes written into a socket that has silently died, before the 45 s ping timeout notices, can be lost. A lost permission answer is recovered by `reinitialize()`, which re-asks.

### Process lifetime (runner)

- **Normal end:** the process ends when the CLI exits after `eof`, or through `process.kill` or a stop of its session. On exit the runner sends `exit {channelId|null, processId, code, signal}`. When it was the session's last Claude process, the runner saves the session (see [docs/TRANSFER.md](docs/TRANSFER.md), "Saves").
- **Kept results:** the runner keeps a process's replay buffer and exit status for 24 hours if nobody was attached when it ended, and for 10 minutes otherwise, at most 128 MB in all, the oldest going first. So a desktop that was away gets the end of the turn as if it had been there. Later than that, it takes the turn's work from the save and adds the messages it missed to the transcript.
- **The VM decides whether a process lives.** When a session's VM is gone, its processes end with signal SIGKILL, even if their `docker exec` does not return. Waiting for a killed process takes at most `graceMs` plus 10 s.
- **Detached reaper:** a process detached for longer than `DETACHED_TTL_MS` (default 24 hours) is killed. Until then it survives a desktop that sleeps, but does not work on: it waits at its next tool call and continues when the desktop is back (see the next point).
- **Forgotten processes:** the daemon reports each detached Claude process in its inventory (`leftovers`): how long it has had no client, whether a client ever wrote to it, whether the session started another process since, whether its turn is over with no background task running, and whether it waits for an answer from its client (`daemon/turnWatch.ts`). Output is no sign of life: a CLI whose client is gone waits at the next tool call, because the desktop answers its `PreToolUse` hook, and writes a heartbeat every 30 s meanwhile. The control server's policy tick decides which to end, with `process.kill { ifUnattachedMs }`, in one place (`leftoverReason` in `control/policy.ts`):
  1. A step on the session is in flight, or it had a client within 5 minutes: look again later.
  2. It never got any input: end it. This is an `open` whose client had stopped waiting for it.
  3. The session went on with another process after this one lost its client: end it. This is what a restart of Nimbalyst leaves behind.
  4. It had a client within `idleStopMs`: leave it.
  5. Its turn is over: end it. A client that comes back still gets its output.
  6. It waits for an answer, and its session is marked complete: end it.
  7. Otherwise it works, or waits for a desktop that is only asleep: leave it to the detached reaper.

  The end of the last process saves the session, and the ordinary rules then stop and free it. Archiving ends and saves a session by itself, whatever runs in it. A runner before 0.1.21 reports no leftovers, so nothing is ended on it.
- The two rules about a desktop that is away (the detached reaper and forgotten processes) are for sessions whose turns the desktop runs. The turn host is always there for its own (see "The turn host").
- **Killing:** the runner runs the CLI as `sh -c 'echo $$ > /tmp/nim-claude-<processId>.pid; exec claude "$@"' sh <args>` and kills that PID inside the container. Killing the local `docker exec` does not stop the process inside the container. This was measured: it kept running for over a minute.

### The turn host

The turn host (`packages/runner-host`) is one process per runner, a child of the daemon and outside every session VM. It drives the sessions that a desktop hands to it: it runs the Agent SDK, answers hooks and permission checks, and keeps each session's log, queue, open questions and timers in its own database. The desktop is a client of it, over a channel with `op: "host"` (`protocol/host.ts`): it sends commands with ids, each carried out once, and copies the log from the last sequence number it has.

- **What starts a turn** without a desktop:
  - a prompt that waits in the queue. Those that wait together go into one turn, by the desktop's rule (`coalesceQueuedPrompts.ts` in the runtime package);
  - a wakeup the agent scheduled, one per session, also one that came due while the runner was off;
  - background work that finished with news for the agent;
  - an answer to a question whose turn has ended;
  - a turn that a restart of the runner or the end of its VM cut off. It goes on once, with a prompt that says what happened;
  - the reset of the Claude usage limit, when the desktop's setting for it is on. The queue waits for it, and a new prompt from a person ends the wait.
- **Before a turn** the host asks the daemon for the session's VM. When it is not up, the daemon sends `ensure` to the control server, which starts it with what is on record and answers `ensured`, after the same waits as for a desktop. Stopping the turn sends `cancel_ensure`. The host tries again, with growing pauses, while the runner is full, restarting or offline. A session whose files are not on the runner fails with a message that says so: only a desktop can bring them back.
- **A turn that waits for a person** waits as long as needed. It can be *parked*: its Claude process ends and is saved, the question stays open, and the VM may stop. The answer then starts a new turn that carries it. The host parks a turn after 24 hours, and the control server parks one with `session.park` when another session needs the memory (see "Memory" under "State and lifecycle").
- **What the control server knows** comes with the inventory, in `hosted` (`HostedReport`): the turn number, whether it has work ahead (`ahead`: a turn, a waiting prompt, an open question or a wakeup), and how long the session has waited for a person (`waitingMs`). A session with work ahead is never evicted.
- **Nimbalyst's tools** for the agent are the host's own (`packages/runner-host/src/tools`), in groups the user picks in Settings > Runners; a session keeps the groups it was created with. What only the desktop can do (a port, a notification, an app setting) is an entry in the session's log, and the desktop does it when it copies that.
- **Sessions that a session starts** run on the same runner. The host makes them, with `session.make`: each starts from the commit its parent's checkout is at, which `session.putHead` puts into the runner's store for the repository, and gets the parent's Claude config. When one ends a turn, waits for an answer or fails, its parent gets an update as a prompt, and its branch arrives in the parent's checkout as `nimbalyst/<branch>`. The desktop adds these sessions to its list when it connects (`made` in the host's hello and events).
- **The browser** that the agent's tools drive is headless Chromium in the session's VM. The session host image carries it in `/opt/chromium`, with its own system files, so any dev container works (`docker/nim-browser.sh`). It has the dev container's network, so `localhost` is the agent's own dev server, and nothing else of it. It runs as an unprivileged user in its own mount and process namespaces. The daemon starts it with `browser.start`, the host speaks the DevTools protocol with it over stdin and stdout, and it ends with the turn. Files of the workspace are read by the host and handed to the page that asked for them. A screenshot is part of the call's result, at most about 1 MB, so every desktop that copies the log has it.
- **Settings.** Permissions, MCP servers with a web address, tool groups and the app settings an agent may read come from the desktop with `configure`, which sends what differs from the last confirmed version. The host works with that version while no desktop is there.
- **Secrets.** The Claude and GitHub tokens the desktop hands over, and those in the headers of the user's MCP servers, are in the host's database, a file only the host's user can read. They are never in a session's log, a save, the daemon's log or a command line.

## RPCs (client to control server to runner)

`rpc {id, runnerId, method, params}` is answered by `rpc_result {id, ok, result | error}`. The control server times out an unanswered RPC after 120 s with `timeout`, and answers `runner_offline` at once for a runner that is not connected.

| Method | Behavior |
| --- | --- |
| `session.create` | Start a session host and dev container for `sessionId`, or return the running one unchanged. See "Session host". |
| `session.get` / `session.list` | Report sessions and their processes. |
| `session.stop` | Kill the session's processes, wait for a running save, then stop the VM. |
| `session.slim` | Remove a stopped session's VM and Docker disk. |
| `session.save { turn, have, full? }` | Save the session's last turn, starting its VM when needed (a slimmed session gets one just for this). Returns the existing save when it is of that turn. `bad_request` while Claude runs. |
| `session.saveCopied { saveId }` | The desktop has this save: delete it. |
| `session.purge { keepSave?, evict? }` | Remove the session's VM and disks. With `keepSave` its save file stays, and it is refused while the last turn is not saved. The turn host forgets the session, unless it was only evicted for space (`evict`). |
| `session.destroy` | Kill the session's processes, then remove its session host. Its disks stay unless the daemon runs with `DESTROY_VOLUMES=1`. |
| `session.usage` | The up to 10 largest folders of the session (workspace, Docker, Claude files), read with low priority for at most 30 s while its VM runs. It is also read when the VM stops and remembered; `not_found` when it was never read. |
| `session.ports` | See "Ports". |
| `git.mirrorHas { repoId, shas }` | Which commits the runner's store for the project lacks. |
| `blob.have { blobId }` | How many bytes of an uploaded file the runner has. |
| `base.snapshot`, `base.delete` | See "Prebuilt environments". |
| `process.kill` | As in the table above. With `ifUnattachedMs`, only a process that has had no client for at least that long (else `killed: false`). |
| `runner.update { force? }` | Start the runner's updater. See "Restarts and updates". |

## State and lifecycle

Shapes: `RunnerRpcMethods`, `ControlRpcMethods`, `Control*Record`, `ChannelOp` and the `inventory`/`event` messages in [messages.ts](src/protocol/messages.ts).

**Who owns what.**
- **The desktop keeps the session for good.**
  - The transcript, in its database.
  - The conversation folder (`~/.claude/projects/<cwd-key>/`).
  - The session branch and the checkpoint ref, in the project repo.
- **The runner saves every turn itself** when the turn ends, in one file on its system disk, and the desktop copies that file when it can. [docs/TRANSFER.md](docs/TRANSFER.md) describes turns, work states, saves and copies.
- **The rest of the runner is a cache.** It holds the VM, the disks, the dev container image and the dependencies. A session whose disks were freed is rebuilt from what was saved, and the conversation continues with `--resume`.
- **The control server holds the authority and the record.**
  - It persists runners, sessions and an append-only event log in SQLite (`node:sqlite`), at the path given by `statePath` in its config.
  - It decides start, stop, slim, evict and purge, and asks for a save that is missing. A runner daemon executes and reports (`inventory` every 60 s and after changes, plus `event` and `save`). On its own it decides only what cannot wait: saving a turn that ended, pausing sessions when the storage is nearly full, repairing a disk, and ending processes nobody came back to.

[docs/how-it-works.html](docs/how-it-works.html) shows all of this in pictures; open it in a browser.

**Tiers and policy.** The control server ticks every 30 s, and also right after an inventory that shows a need for space, after a save was reported, after a stop, and when a session is marked complete.

| Tier | Meaning | Entered when |
| --- | --- | --- |
| running | VM up | `session.ensure` |
| stopped | VM down, all disks | No live process, and `lastActiveAt` older than `idleStopMs` (default 15 min). Earlier when complete, or when a session cannot start for lack of space or memory |
| slim | VM down, the session's own `docker.img` dropped. The next start clones it again from the prebuilt base, which is a separate file and stays | At once when complete, to make room, or stopped for `slimAfterMs` (default 24 h) |
| evicted | All of the session's disks dropped. A save the desktop has not fetched stays | Complete for 1 hour, to make room, or `session.free`. Only when the work state is `none`, `saved` or `copied` |
| purged | All disks dropped. A save the desktop has not fetched stays, unless forced | `session.purge` from the desktop (archive or delete) |

- **Cleanup has three measures.** It starts when one is exceeded and goes on until each exceeded one is back at its stop mark. A step that helps none of them is skipped.

  | Measure | Starts | Stops |
  | --- | --- | --- |
  | Session storage (`STORE_DIR`) | More than `cleanupStart` (0.8) of its real size used, or less than `storeFloor` (0.1) free | `cleanupStop` (0.7) used |
  | Budget | Nimbalyst's bytes (the storage's used bytes plus home volumes on the system disk) above `budgetBytes` (48 GB) | `lowWater` (0.85) × budget |
  | System disk | Less than 10% free | 10% free |

- **The order,** least recently used first within each step:
  1. Sessions marked complete in Nimbalyst: slim the stopped ones, then evict those whose work the desktop has (or that have none), then those saved on the runner only.
  2. Every other session, the same way.
  3. Prebuilt bases that a newer one has replaced (see "Base purge"). They go last because an evicted session is rebuilt from its base in seconds, while a deleted base has to be built again. A project's current base is never deleted for space.
- **When that is not enough** for a new session to start, running sessions that are idle for 2 minutes and whose work is safe are stopped, completed ones first, then the least recently used, and only as many as needed. The next ticks slim or evict them. A session that was just brought up and has no Claude yet is left alone.
- **Completed sessions.** The desktop compares each session's phase with `ControlSessionRecord.completed` on every state read (30 s) and sends `session.setCompleted` where they differ. Once its work is safe and nothing runs or is open in it, a completed session is stopped and slimmed at once, and evicted 1 hour after it was marked or last used. A new turn (`turn` above `completedTurn`) makes it like any other again, until it is unmarked and marked again.
- **Failed steps** are tried again after 1 minute, doubling to 30 minutes. Steps on different sessions run side by side, and the bytes they are about to free are counted.
- **Admission.** A new or rebuilt session needs the storage above `storeFloor` and Nimbalyst's bytes under the budget. When cleanup can make that room, `session.ensure` waits for it, up to 10 minutes (`spaceWaitMs`, config file only; events `session.waiting_for_space` and `session.waited_for_space`). It fails with `runner_full` when nothing is left to free or the time is up. The message names what is full, and how many sessions are working and how many are not saved yet. Restarting an existing session is never refused.
- **Memory.** Before it starts a session VM, new or stopped, the runner checks that its memory fits next to the VMs that run (see "Session VM size"). If not, it refuses with `runner_full`, having changed nothing, and the message says how much is left and how much the VM needs. The session then waits in the runner's memory queue:
  - **Order.** First come, first served, by when a session first asked. Only the first one tries, so a large VM is not overtaken by small ones for ever. A session that arrives while others wait goes behind them. One whose VM is up needs no new memory and never waits.
  - **What the first one gets.** Idle sessions are stopped for it one at a time (idle for more than 2 minutes or complete, with their work saved). When none is idle, the hosted session that has waited longest for a person, and for more than 2 minutes, is parked and then stopped. It tries again after each stop and each inventory.
  - **Getting in.** The runner refuses before it makes anything, so a `session.create` without an answer after 10 s got its memory: the session leaves the queue, and the next one tries while the first is still being set up. If the refusal comes later than that, the session goes back to its place.
  - **What the session is told.** A `runner.setup.progress` event with `waiting`, the number of sessions `ahead`, and `since`, again whenever its place changes. Then `session.waited_for_memory`, with `admitted`.
  - **Asking again.** After `spaceWaitMs` `session.ensure` ends with `queued`, which is not a failure: no `session.create_failed`, no operation record. The desktop asks again at once with `waitingSince`, the `since` it was told, and has its place back. The control server stores no queue: a place survives a lost connection and a restart of either side, and a desktop that does not come back drops out. A new `session.ensure` for the same session takes the place of the old one.
  - **Leaving.** `session.cancelStart` (the user stopped the turn) and `session.purge` end the wait. They do not wait for the session's lock, which the start holds.
  - **Prebuilds** wait in the same queue, and fail with `runner_full` after `spaceWaitMs`. A session that waits for a prebuild is not in the queue yet, since it would block the prebuild's own VM.
- **Pause.** The runner checks its session storage every 5 s. Under 2 GB free it pauses all session VMs, except those that are being saved or stopped, before a full disk can damage them. They continue at 10% free, and at least 3 GB (events `runner.storage.paused`, `runner.storage.resumed`; `pausedForSpace` in `state.runners`). A paused session's transcript says so. A new process in it is refused with `runner_full`. The pause outlives a daemon restart. The control server goes on asking for missing saves, for which the runner resumes one session at a time: only saved sessions can be freed.
- **Safety.** A session that is `working` or `unsaved` is never evicted, nor is a hosted one with work ahead. Archiving one saves it first. Only `session.purge { force: true }` removes work that is nowhere else.
- **Activity.** `lastActiveAt` comes from the channel opens, traffic and exits the control server already sees.

**Restarts and updates.**
- **A stop of the daemon is a clean one.** On SIGTERM or SIGINT the daemon refuses new work with `restarting`, and writes down which turns run (`interruptedTurn` in the session's `state.json`). It sends an inventory with `restarting: true` that names them, before it ends anything. Then it ends the processes, waits for the saves, and exits after 3 minutes at the latest. The session VMs keep running. A second signal exits at once.
- **`interruptedTurn`** goes into the session record on the control server and stays until a new turn starts. The turn host continues the turns it drives by itself. For any other, the desktop that has the session continues it, once: when the runner is back and the turn's work is copied, it queues a prompt that says what happened. It does not continue a turn whose answer was complete or that the user stopped, nor turns of the local runner. The transcript shows a notice, not an error.
- **Starts wait.** From the first `restarting` until the runner's first inventory after it is back, at most 5 minutes, the control server plans nothing on the runner and `session.ensure` waits (events `session.waiting_for_restart`, `session.waited_for_restart`). A `session.create` or a prebuild that the restart cut off runs again.
- **`runner.update { runnerId, force? }`** (control RPC, `node src/control/cli.ts update <runnerId> [--force]`, or Settings > Runners) has the runner start its own updater, also on an outdated runner. The updater installs only a newer release signed with the key pinned on the runner. Without `force` it waits until nothing runs. With `force` it restarts the daemon as soon as the release is downloaded and checked; when there is nothing newer, nothing is interrupted. What it did is in `update` of the runner record. A runner without an updater (local, simulation, source install) answers `bad_request`.

**What the desktop asks of the control server** (`control_rpc`, besides the introspection below).

| Method | Behavior |
| --- | --- |
| `session.ensure` | Make the session run, building or rebuilding it. `save_pending` when its disks are gone and the desktop has not fetched its save: fetch it first. |
| `session.copied { turn, saveId, checkpointSha? }` | The desktop has this save. The runner deletes it. Ignored for an older turn or a save that was replaced. |
| `session.save { full? }` | Save an `unsaved` session now. `full` when the desktop lacks what a save builds on. |
| `session.cancelStart` | Take a session whose start waits for memory out of the queue. |
| `session.free` | Evict now. `bad_request` unless the work state is `none`, `saved` or `copied`. |
| `session.purge { reason, force? }` | Archive: a working session is stopped, unsaved work is saved, then the disks go. If the save fails or the runner is offline nothing is removed, and the desktop asks again when it or the runner is next connected. `force` (delete) removes everything, the save too. |
| `session.setCompleted`, `runner.update`, `env.observe` | See above and "Prebuilt environments". |

**Introspection.**
- `control_rpc` methods `state.runners`, `state.sessions`, `state.events`, `state.environments`, `state.bases` and `state.memory` (see "Memory of session VMs").
  - A runner record has the session storage (`store`), the system disk (`disk`) and what fills it (`system`: the storage's file, Docker images, the Docker Hub cache, project history, saves, Claude files of older sessions), the marks at which cleanup of the storage starts and stops (`cleanup`), `nimBytes`, `budgetBytes`, `outdated`, `pausedForSpace`, `restarting`, and what its updater did last (`update`).
  - A session record has its bytes by disk (`ws`, `docker`, `home`), its work state (`work`), `turn`, `savedTurn`, `copiedTurn`, the save that waits to be fetched (`save`), the last failed save's reason (`saveError`), `completed` with its time and turn, and `interruptedTurn`.
- HTTP `GET /v1/state`, `/v1/state/sessions?state=` and `/v1/state/events?limit=`, all with a client bearer token (and `/v1/state/operations`, see "Operations").
- A CLI: `node src/control/cli.ts status|sessions|events|operations|summary`. `sessions` lists each session's state, sizes, work state with its turn (WORK, for example `saved #7`) and last error; `status` marks a runner that is outdated, paused or restarting, and shows its last update.
- `node src/control/cli.ts release-uploads` repairs a runner older than 0.1.15 from the control server. Such a runner cannot kill an interrupted upload, which then blocks its repo and keeps the runner too busy to update itself. The command ends the input of every process whose session is not up, as of the runner's last connect; restart the control server first to make that current. In the Coolify container's terminal:

  ```
  CONTROL_TOKEN="${CONTROL_CLIENT_TOKENS%%,*}" CONTROL_URL=https://127.0.0.1:8787 NODE_TLS_REJECT_UNAUTHORIZED=0 node src/control/cli.ts release-uploads
  ```

**Channel ops.** `open.op` selects what the channel runs. A non-`claude` op ends with `exit`: code 0 means success, and a failure is a non-zero code with the reason on stderr. Every op but `claude` and `port.forward` is a transfer: [docs/TRANSFER.md](docs/TRANSFER.md) describes how they work together, and `TRANSFERS` in [transfer.ts](src/protocol/transfer.ts) is the list. An op that reads an uploaded file names it in `opArgs.blobId` and has no stdin.
- **`claude`:** Claude Code itself (see "Channels").
- **`port.forward`:** see "Ports".
- **`save.fetch`:** stdout is the session's save `opArgs.saveId` from byte `opArgs.offset`.
- **`blob.put`:** stdin is a file from byte `opArgs.offset` to `opArgs.size`; `opArgs.blobId` is its SHA-256. The part that arrived is kept when the channel ends early.
- **`repo.fetch`:** the runner fetches `opArgs.shas` from GitHub (`opArgs.url`) into the mirror for `opArgs.repoId`, then sets the refs in `opArgs.tips` whose commits it has.
- **`git.push`:** fetches the uploaded bundle into the mirror for `opArgs.repoId`.
- **`config.apply`:** puts version `opArgs.commit` of the user's Claude config into the session, which the CLI then reads as its own `~/.claude`. The uploaded bundle holds it without what the runner kept; there is none when the runner has that version. The config holds the `CLAUDE_CONFIG_ENTRIES` of [claudeConfig.ts](src/protocol/claudeConfig.ts) (settings files, `CLAUDE.md`, `rules`, `skills`, `hooks`, `agents`, `commands`, `output-styles`, `nimbalyst-plugins`) plus an optional `memory/` folder. stdout is `{"stored":true}` once the runner holds the version, then one JSON line with `hookCheck` and `skillDeps`: what was checked, disabled and installed, and why (the types are in the same file).
- **`conversation.restore`:** replaces the session's conversation with the files of `opArgs.commit` from the uploaded bundle.

**Repo.**
- `repoId` is the root commit sha.
- Each runner keeps a bare mirror per repo at `/mirrors/<repoId>.git` in the daemon-owned Docker volume `nim-mirrors`. `repo.fetch`, `git.push`, `git.mirrorHas` and the daemon's own read of a repo's `devcontainer.json` (see "Session VM size") run in a short-lived helper container (the session host image, no network except for `repo.fetch`) with that volume, so they need no session and the daemon never runs git on the runner itself.
- The desktop asks `git.mirrorHas`, has the runner fetch what is on GitHub with `repo.fetch`, then sends only what is still missing with `git.push`: a bundle of named refs only, built incrementally as `<tip> ^<have>`, where the haves are the commits `git.mirrorHas` reported present. The refs are `refs/nimbalyst/bases/<sessionId>` (the `baseSha`) and, on a rebuild, also `refs/heads/<branch>` (the session branch as last fetched) and `refs/nimbalyst/checkpoints/<sessionId>`. `git.push` fetches every `refs/*` in the bundle into the mirror (a bundle whose only head is `HEAD` lands at `refs/nimbalyst/pushed-head`), after `git bundle verify` checks its prerequisites.
- `session.create {repo}` clones from the mirror, which every session host mounts read-only at `/mirrors`, and checks out `branch`, at the branch head in the mirror or at `baseSha` for a new branch. On a rebuild it starts at the parent of `checkpointSha` instead when that is further along: the mirror can have a session's last commits without its branch pointing at them. The clone copies the objects (no `objects/info/alternates`), so git inside the dev container never needs the mirror. Exit code 3 inside the clone means the mirror lacks a commit and is reported as `not_found`: `git.push` it first. A half-made clone is removed so the next create clones again.
- On a rebuild (only when the workspace was cloned just now) it restores `checkpointSha` into the worktree with `git restore --source=<cp> --worktree -- .`. HEAD stays at the branch head. An existing workspace is never overwritten.
- The clone runs as root in the session host and is then handed to the dev container user. A save reads the workspace as its uid:gid (from `stat`), with `safe.directory`. The runner never stores git credentials; the GitHub token lives only in a session's CLI process environment (see "GitHub access in sessions") and, during a `repo.fetch`, in that helper container's.
- The session branch is recorded in the workspace as `git config nimbalyst.branch`. A save contains that branch and a checkpoint of the uncommitted files (`add -A`, `write-tree`, `commit-tree` on the branch's head, with an index and objects of its own); the workspace's HEAD, branch and index don't move.

**Op details.**
- **`conversation.restore`:** writes the files into a temporary folder and swaps it in as `projects/` (the previous one is kept as `projects.prev`), then hands it to the home's owner. The CLI keys its conversation folder by cwd (`/workspaces/project` is `-workspaces-project`), so entries under another cwd's folder move into the session's folder unless the name is taken there.
- **`config.apply`:** extracts into a temporary folder in the session's Claude home and hands it to the home's owner. Each owned entry in the config then replaces the session's copy, and an owned entry missing from it is removed. `memory/` is copied over `projects/<cwd-key>/memory` file by file: the desktop's files win, and files only the session saved stay. The CLI's own state (conversations, todos, caches) is left alone.
  - **Hook check:** after a good unpack, every `type: "command"` hook in the copied `settings.json` and `settings.local.json` is checked once in the dev container, as the session user, in the workspace, with the CLI's PATH (`CLI_PATH_PRELUDE` in `exec.ts`). Nothing is run: the command is only parsed with `/bin/sh -n`, its program is looked up, and an interpreter's script is tested for existence and syntax-checked. When the check is unsure, the hook stays. A hook that cannot start is removed from the session's copy. A hook the check could not judge stays, and the report's `error` says why. The check never changes the op's exit code. See [CLAUDE_CONFIG.md](docs/CLAUDE_CONFIG.md#hooks).
  - **What the desktop sends:** `node_modules` and `.git` folders are left out; this machine's native builds can't load on Linux. Paths into the local config dir inside the settings files are rewritten to `/opt/nimbalyst/claude-home`, and the files' `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` env entries are removed. A config larger than 200 MB is not sent. Nimbalyst's extension plugins go under `nimbalyst-plugins/` and are passed to the CLI by their runner paths.
  - **When it sends it:** before a session's turn when the files changed since the last copy, and again after a rebuild (after `conversation.restore`, which replaces `projects/`).
  - **On failure,** the desktop logs a warning and the turn still runs.
- **Transfers on the client:** stdout is passed through raw, without line gating. When the channel of a `save.fetch` or `blob.put` drops, the `RunnerProcess` fails with `interrupted`, and the caller opens the op again from the offset it reached. The others reattach; if that reports `gap: true`, the `RunnerProcess` fails with `output_gap` and the op must be run again.
- An unknown `op` is refused with `bad_request` by the control server and by the daemon.
- `config.apply` and `conversation.restore` need the session's VM running (`not_found` otherwise): after an idle stop, call `session.ensure` first. The other transfers need no session.

**Control server.** `src/control/lifecycle.ts` holds the authority; `src/control/policy.ts` is the pure plan.
- **Config:** a key of the config file, or the environment variable, which wins.

  | Key | Variable | Default |
  | --- | --- | --- |
  | `statePath` | `CONTROL_STATE_PATH` | |
  | `idleStopMs` | `CONTROL_IDLE_STOP_MS` | 15 min |
  | `slimAfterMs` | `CONTROL_SLIM_AFTER_MS` | 24 h; 0: only to make room |
  | `tickIntervalMs` | `CONTROL_TICK_MS` | 30 s |
  | `defaultBudgetBytes`, and `budgetBytes` per entry of `runnerTokens` | `CONTROL_BUDGET_BYTES` | 48 GB |
  | `lowWater` | `CONTROL_LOW_WATER` | 0.85 |
  | `cleanupStart`, `cleanupStop` | `CONTROL_CLEANUP_START`, `CONTROL_CLEANUP_STOP` | 0.8, 0.7 |
  | `storeFloor` | `CONTROL_STORE_FLOOR` | 0.1 |
  | `baseUnusedTtlMs`, `baseIdleTtlMs` | `CONTROL_BASE_UNUSED_TTL_MS`, `CONTROL_BASE_IDLE_TTL_MS` | 24 h, 7 days |
  | `spaceWaitMs`, `createTimeoutMs` | | 10 min, 30 min |

- **Activity** counts only `claude` channels (open, bytes in either direction, exit) and `session.ensure`. It is written at most every 2 s per session.
- **`session.ensure`** holds a per-session lock, as does every policy step except a save. Admission applies when the session is new to the runner, was evicted or purged, or failed with no disks left. `rebuilt` is true once a session that had existed comes back with fresh disks (it was evicted, purged or lost, or the runner reports `freshWorkspace: true`), and it stays true on every later `session.ensure`, across a failed create, a lost reply or a retry, until a `conversation.restore` for the session exits 0 (event `conversation.restored`) or the turn host starts a turn in it. A desktop that runs its turns itself and has no conversation to restore keeps seeing `rebuilt: true`. A timed-out create stays `creating` until the inventory settles it; any other failure marks it `failed` with `lastError`.
- **Inventory reconciliation:** sessions the control server does not know (made with a raw `session.create`, or leftovers) are adopted as `unsaved`. Host states map to `running`, `stopped`, and, for a session with disks but no VM, `stopped` (Docker disk present) or `slim`. An evicted or purged record changes only when the session runs again. A session with disks recorded that disappears from the inventory becomes `failed` ("no longer on the runner"). The inventory also repeats each session's save and save error, also for sessions whose disks are gone, so a lost `save` message does no harm.
- **Policy safety:** a destructive step is planned only for an online runner whose inventory arrived after its last destructive step, for a session with no step in flight, and is re-checked under the session's lock right before it runs (still stopped or slim, no process, no open channel, for an eviction still `none`, `saved` or `copied`). The intent event (`session.stopping`, `session.slimming`, `session.evicting`, `session.purging`) is written before the runner RPC, the state changes only on success, and a failure writes `*_failed` and `lastError`.
- **Events:**
  - Runner: `runner.online` (with `outdated` in its detail), `runner.offline`, `runner.restarting`, `runner.update_requested`.
  - A forgotten Claude process was ended: `session.leftover_ended`.
  - Session start: `session.created`, `session.started`, `session.rebuilt`, `session.create_failed`, `session.waiting_for_restart`, `session.waited_for_restart`, `session.waiting_for_space`, `session.waited_for_space`, `session.waited_for_memory`, `session.waiting_for_base`, `session.waited_for_base`, `admission.refused`, `conversation.restored`.
  - Work: `session.saving`, `session.saved`, `session.save_failed`, `session.save_lost`, `session.copied`, `session.interrupted`.
  - Steps: `session.stopping`/`stopped`/`stop_failed`, `session.slimming`/`slimmed`/`slim_failed`, `session.evicting`/`evicted`/`evict_failed`, `session.purging`/`purged`/`purge_failed`.
  - Reconciliation: `session.adopted`, `session.observed`, `session.vanished`.
  - Marks: `session.completed`, `session.reopened`.
  - Bases: see "Prebuilt environments".
  - A runner's own `event` messages, as `runner.<kind>`: `runner.setup.progress`, `runner.storage.paused`, `runner.storage.resumed`, `runner.session.repaired`, `runner.session.repair_failed`.
- **Pushed to clients:** `runner_status` when a runner goes online or offline or its `pausedForSpace` or `restarting` changes, and `session_saved { session }` when a session was saved or could not be.
- **`GET /v1/state`** returns `{runners, sessions: {byState, openChannels, active}, totals: {purged, evicted, slimmed, stopped, admissionRefused}, recentEvents}`. `/v1/state/sessions` also takes `runnerId`, and `/v1/state/events` also takes `sessionId`. The CLI reads `CONTROL_URL` and `CONTROL_TOKEN` or `CONTROL_TOKEN_FILE`, and `--json` prints raw output.

**Runner daemon.**
- **Steps:** `session.slim` refuses a running VM or live processes. `session.stop`, `session.slim`, `session.purge` and `session.destroy` wait up to 3 minutes for a save of the session that is being written. Volume removal retries five times and verifies the volume is gone.
- **Inventory:** sessions are enumerated from the disk store, their volumes and session hosts, and the saves of sessions whose disks are gone. Sizes are cached for `SIZE_CACHE_MS` (60 s); what was removed is dropped at once. It is sent after `hello`, every `INVENTORY_INTERVAL_MS` (60 s), and 1 s after a lifecycle RPC or a process start or exit.
- **Locks:** one per session, so a session that will not stop holds up nobody else; one per base; and one gate that every step takes only while it adds or removes disks and volumes, and the inventory while it reads them, so an inventory never mixes sizes from before and after a removal.
- `REGISTRY_MIRROR` is passed to each session host as `NIM_REGISTRY_MIRROR`, which its entrypoint turns into `dockerd --registry-mirror` (plus `--insecure-registry` for an `http://` mirror), and to the setup script, which points a dev container's own `dockerd` at it (see "Docker Hub cache").

**Client API** (`ControlClient`):
- `controlRpc<M extends ControlRpcMethod>(method, params, options?: { timeoutMs?: number }): Promise<ControlRpcMethods[M]['result']>`. The default timeout is the client's `requestTimeoutMs` (130 s); pass a longer one for `session.ensure`, which may build a dev container (the control server allows 30 min).
- Stdin writes are sent in binary frames of at most 1 MiB (`STDIN_FRAME_BYTES`), so a large file never exceeds a peer's message size limit. The next write waits until the socket has caught up, and the runner reads a file it sends only as fast as its connection takes it.
- `openProcess({ ..., op?, opArgs? })`, where non-`claude` ops use the same `RunnerProcess` streams and `exit`. `args` and `env` are optional (default `[]` and `{}`) and are never sent for an op, except `env` for `repo.fetch`. `RunnerProcess.op` tells them apart.
- `rpc()` is typed by `RunnerRpcMethods`.

**Runner host.**
- Ubuntu Server 26.04 VM, with nested virtualization (`/dev/kvm`).
- The installer (`installer/`) sets up Docker, Kata, the daemon as a systemd service, and a pull-through registry mirror.
- Runners install and update from signed releases (`release/build-bundle.mjs`, `.github/workflows/runner-release.yml`). A systemd timer applies a newer release only while the daemon reports no running processes, and rolls back if the new daemon does not reconnect. The daemon reports its state for this in `STATUS_FILE` (`/run/nimbalyst-runner/status.json`, `src/daemon/status.ts`). See [installer/README.md](installer/README.md), "Releases and auto-update".
- Each session VM's dockerd uses `--registry-mirror` pointing at that mirror, and so does a dev container's own dockerd. The mirror saves pull time and bandwidth. It does not save disk, because each VM's dockerd still keeps its own copy, which is why the slim tier exists. See "Docker Hub cache".

## Disks and prebuilt environments

A base is a copy-on-write snapshot of a prebuilt session's disks (dev container built, images pulled, setup commands run, Claude config and its skills' dependencies installed). A new session is a clone of it, so `devcontainer up` starts the base's container instead of building one. The control server decides which bases exist and when sessions use them; the daemon knows nothing about repos or dev containers. Shapes: `SessionCreateParams`, `SessionSetupSpec`, `RunnerBaseInfo` and the `inventory` message in [messages.ts](src/protocol/messages.ts).

**Two file systems on the runner.** They are kept apart so that one that fills up cannot take the other with it.
- **The session storage** (`STORE_DIR`) holds the disks of sessions and bases.
- **The system disk** holds Docker's data (`DISK_PATH`: images, the project stores, the Docker Hub cache) and `DATA_DIR` (saves and uploaded files). When the storage is an image file (`STORE_IMAGE`), that file is on it too. The daemon runs `fstrim` on the storage when it starts and every hour, so that space freed in the image goes back to the system disk.

**Disk store.**
- `STORE_DIR` (default `/var/lib/nimbalyst-runner/store`) on XFS with `reflink=1` (or btrfs). Each session has three sparse raw files with ext4 inside, in `sessions/<sessionId>/`; `bases/<baseId>/` holds the same files plus `meta.json` (`{ baseId, createdAt, fromSessionId }`).

  | File | Mounted at | Apparent size |
  | --- | --- | --- |
  | `docker.img` | `/var/lib/docker` | `DOCKER_DISK_BYTES` (64 GiB) |
  | `ws.img` | `/workspaces` | `WS_DISK_BYTES` (32 GiB) |
  | `home.img` | `/nim/claude-home` (Claude's files) | `HOME_DISK_BYTES` (32 GiB) |

- A disk is formatted on first use with a 64 MB ext4 journal, because a journal is rewritten all the time and none of it stays shared with a base. It is formatted beside its place and then renamed, so an image is empty or complete. An image that holds data but no readable ext4 is left as it is, and the session does not start.
- **Older sessions** have their Claude files in the Docker volume `nim-home-<id>` on the system disk instead of `home.img`. They keep it for as long as they exist, and it is removed with them. Their record has `homeInStore: false`. A base without `home.img` gives its clones an empty one.
- Clones use `FICLONE` (`copyFile` with `COPYFILE_FICLONE_FORCE`) and never fall back to a byte copy. The daemon probes reflink at startup with a small temp file; without it the inventory says `store.reflink: false` and `fromBase` and `base.snapshot` fail with `bad_request`.
- Sizes: exclusive bytes per image from `filefrag -v -b1` (extents flagged `shared` excluded, `unwritten` counted), else allocated bytes; cached for `SIZE_CACHE_MS`. Store totals from `statfs(STORE_DIR)`.

**Session host.**
- Mounts: `nim-disk-<id>` (a labelled local volume binding `sessions/<id>/`) at `/nim/disks`, and `nim-mirrors` read-only at `/mirrors`. An older session also mounts its `nim-home-<id>` at `/nim/claude-home`. Labels `nimbalyst.session`, `nimbalyst.managed`, `nimbalyst.layout=disk1`. Removed with `docker rm -f -v` (docker:dind declares an anonymous `/var/lib/docker` volume).
- Entrypoint: creates loop nodes 0..63, checks each disk with `e2fsck -p` (or formats a new one), mounts them with `-o loop,discard`, then starts dockerd. On TERM it stops the inner containers, stops dockerd and waits, syncs and unmounts the disks, so a stopped host's disks are clean. `session.stop` uses `docker stop -t 30`. A custom `SESSION_HOST_IMAGE` must mount `home.img` as well; the daemon refuses to create a session with one that does not.
- Setup: the daemon runs `nim-session-setup '<json>'` ([docker/nim-session-setup.mjs](docker/nim-session-setup.mjs)) in the host. The JSON is the control server's `setup` spec with the daemon's defaults (`defaultImage` from `DEFAULT_IMAGE`, the built-in Dockerfile for the built-in image) and host facts that the spec cannot override: `workspaceDir` `/workspaces/project`, `mirrorsDir`, `claudeHome`, `claudeHomeMount`, `cliBinary`, `cliInContainer`, `ghBinary`, `ghInContainer`, `additionalFeatures` (the runtime table), `idLabel` `nimbalyst.devcontainer=1`, `retarget`, `registryMirror` (`REGISTRY_MIRROR`, or empty). The script validates repoId, shas, branch and the Feature references (pinned only), runs every child with an argv array, and prints `{"devId","user","workspaceDir"}` last, plus `featuresFailed` when the Features had to be dropped. Exit 2 is `bad_request`, exit 3 `not_found` (the mirror lacks a commit).
- Setup progress: the script writes the step a build is at to stderr as `[nim-session-setup] progress: <step>` (an image build step, the image export, or a lifecycle command; never command output). The daemon sends the latest one, at most every 3 s, as an `event` of kind `setup.progress` with `detail.text`, so a setup under 3 s sends none. A session create that waits more than 3 s for the session host image itself sends one too. The control server stores it as `runner.setup.progress` under the session, or under the builder `pb-<baseId>` for a prebuild. While `session.ensure` is pending, the desktop polls `state.events` for both and writes the changes to the session's transcript (`runnerStartProgress.ts`).
  - Workspace missing: the clone described under "Repo" (mirror branch head, else `baseSha`; checkpoint restored into the worktree).
  - `retarget` (a workspace cloned from a base, not yet set up): fetch every mirror ref into `refs/nim-mirror/*`, `checkout -f -B <branch>` at the mirror's branch head or `baseSha` (the clone's rule), `reset --hard`, `clean -fd` (ignored files such as `node_modules` stay), record the branch, delete the base's own branch, apply the checkpoint, then delete `refs/nim-mirror/*`. The daemon keeps a `retarget` marker in the session directory from the clone until setup succeeds, so a failed or interrupted create retargets on the retry.
  - Dev container: `devcontainer up --id-label nimbalyst.devcontainer=1 --additional-features <the runtime table> --skip-post-create` for `.devcontainer/devcontainer.json` or `.devcontainer.json` (see "The Node runtime" below; when that build fails, once more without `--additional-features`), then the registry mirror step (see "Docker Hub cache"), then `devcontainer run-user-commands --container-id <dev> --remote-env NIMBALYST_RUNNER=1` for the lifecycle commands (the CLI's markers in the container still run `postCreateCommand` once per container and `postStartCommand` once per start; checked against `@devcontainers/cli` 0.92.0, which the session host image installs unpinned). Otherwise the default image (built from `defaultDockerfile` when missing) as `nim-dev` with the same label, then the mirror step. An existing container with the label is reused either way, then the prepare step picks the non-root user and links `~/.claude`.
  - **`NIMBALYST_RUNNER=1`** is set for the dev container's lifecycle commands (`onCreateCommand`, `updateContentCommand`, `postCreateCommand`, `postStartCommand`; the CLI adds `--remote-env` to each) and for every process of the agent (the CLI wrapper exports it). A repo's scripts can use it to skip host-only steps, such as protecting a host checkout's `node_modules`. On a runner the workspace is a clone inside the session's VM, owned by root until the prepare step, and lifecycle commands run as the dev container's user (often non-root), so a script that writes to the workspace may need `sudo chown` first; this repo's `.devcontainer/post-create.sh` does both.
  - Failure: the script's last stdout line is `{"error": "<reason>"}` and the daemon fails `session.create` with that whole reason. For `devcontainer up` (and `run-user-commands`, reported the same way) the reason is the CLI's outcome line (`postCreateCommand from devcontainer.json failed. Command failed: ...`) plus the last 8000 characters of the failing command's output, which the CLI logs as JSON records on stderr; the control server passes it to `session.ensure` unchanged (a failed prebuild falls back to a cold create, whose own reason is the one returned), and the desktop shows it in the session's transcript as the turn's error, below the prompt.
- The daemon finds the dev container by the label `nimbalyst.devcontainer=1`.

**RPCs.**
- `session.create { sessionId, setup?, fromBase?, config? }`: a new session host is sized from the repo's `devcontainer.json` (see "Session VM size"). An existing host is restarted and `fromBase` is ignored. Otherwise the missing disks are made: cloned from `fromBase` (all of them for a new session, only `docker.img` for a slim one), else created empty. `fromBase` is checked only when a disk will be cloned. The result adds `fromBase` (the base actually cloned from) and `freshWorkspace` (`ws.img` did not exist before the call). `config` is for a prebuild (below).
- `session.slim`: host stopped; removes the host and `docker.img`; returns its exclusive bytes.
- `session.purge`: removes the host, the session directory and `nim-disk-<id>`, and the volumes `nim-home-<id>`, `nim-ws-<id>` and `nim-docker-<id>` of older sessions when present.
- `base.snapshot { sessionId, baseId }`: the host must be stopped and the session must have no live process; refused unless the store has reflink, the session's disks exist, none is attached to a loop device (inode match in `losetup -a`, which needs util-linux) and no ext4 journal has `needs_recovery` (`dumpe2fs -h`). Built in a temp directory and renamed. Result `{ bytes }`: allocated bytes of the base (shared with the session at that moment). `baseId` follows the session id rule.
- `base.delete { baseId }`: removes the base; `{ freedBytes }` is its exclusive bytes. Clones are independent files.
- Inventory adds `store { total, free, used, reflink }` and `bases [{ baseId, createdAt, bytes }]` (exclusive bytes). A session's `ws`, `docker` and `home` are the images' exclusive bytes; for an older session `home` is its volume. A session that has only `nim-ws`/`nim-docker` volumes, or a host without the layout label, is reported `absent` with zero bytes; `session.create` replaces such a host and leaves the volumes for purge.

**Prebuilt environments (control server).** It is the brain: environment registry, prebuild scheduling, placement on bases, and base purge. Shapes: `ControlEnvironmentRecord`, `ControlBaseRecord`, the `env.observe`, `state.environments` and `state.bases` entries of `ControlRpcMethods`, and `SessionRepoSpec.envKey` in [messages.ts](src/protocol/messages.ts).
- **State.** SQLite tables `environments (repoId, envKey, lastCommit, firstSeenAt, lastSeenAt)` and `bases (baseId, runnerId, repoId, envKey, commit, state, createdAt, readyAt, lastUsedAt, useCount, bytes, exclusiveBytes, lastError, failedAt, deletedAt)`, base state `building | ready | failed | deleted`. Session records add `envKey` and `baseId`; runner records add `store { total, free, used, reflink }`. Columns are added to an older state file on start.
- **`env.observe { runnerId, repoId, envKey, commit, config? }`** upserts the environment and returns `{ base }`: the runner's ready base for it, else the one building, else a new prebuild. A failed one is returned as is (no new build) for the same commit within an hour of `failedAt`; one without `failedAt` (there was no space for it, or a restart of the runner cut it off) is built again at once. No prebuild starts unless the runner is online and its store has reflink; then `base` is null (or the failed one). The mirror must already hold `commit`. `config { storeId, commit }` names the version of this desktop's Claude config that the runner already holds; the control server remembers it in memory for the environment's next prebuild.
- **Prebuild.** One at a time per runner; others queue (each is `building` from the start). It waits for space like a session does (see "Admission"). `baseId` is `b-<12 hex>`, the builder session `pb-<baseId>`: `session.create { setup: { repo: { repoId, baseSha: commit, branch: "nimbalyst/prebuild" } }, config }` (create timeout), `session.stop`, `base.snapshot`, then `session.purge` of the builder whatever happened. Success: `ready` with `readyAt` and `bytes` (allocated bytes from the snapshot: the environment's size), event `base.ready`. Failure: `failed` with `lastError` and `failedAt`, event `base.failed`. The snapshot is never retried. Builders get no session record, never appear in `state.sessions`, and are exempt from idle stop, slim and eviction; `session.ensure` refuses ids starting with `pb-`. With `config`, the builder also gets the Claude config, its hooks checked and its skills' dependencies installed, so every clone starts with them (phase `claude_config`; [docs/CLAUDE_CONFIG.md](docs/CLAUDE_CONFIG.md), "In a prebuilt environment"). A problem with that is logged and never fails the prebuild.
- **`session.ensure` with `repo.envKey`.** The control server sends `setup` (`repo` without `envKey`; the desktop's `image` as `setup.defaultImage`). When the runner has a ready base for (repoId, envKey) it passes `fromBase`, which the daemon uses only for missing disks (all of a new session, `docker.img` of a slim one). A session that needs a disk from it, which is a new one (no record, evicted, purged, or failed with nothing left) or a slim one, with no ready base observes the environment at `baseSha` (starting a prebuild if needed) and waits for a base in `building`, up to the create timeout, then clones from it if it became ready, else creates cold (its disks then share nothing). A session that has all its disks never waits. Admission is checked before any wait. When the result's `fromBase` is set the record gets `baseId` and the base `lastUsedAt` and `useCount + 1`. A base is pinned while an ensure is about to clone from it, so the policy cannot delete it underneath. Events `session.waiting_for_base`, `session.waited_for_base`; `session.created` carries `fromBase`.
- **Usage.** `nimBytes` = `store.used` + the home volumes on the system disk (extents that disks share are in nobody's exclusive count). For what cleanup and admission do with it, see "Tiers and policy".
- **Base purge** (policy tick, pure rules in `policy.ts`), ready bases only, never one that is building or pinned. A base is superseded when a newer ready one of the same repo is on the same runner and nothing was cloned from this one since that was ready. Of two dev containers in use side by side both stay current; when they are used in turn with long pauses, the one that was left counts as superseded, and is built again when it is used again. Any other base is current. A current base is deleted when nothing was cloned from it for `baseIdleTtlMs` (7 days, counted from `readyAt` if nothing ever was), and never to make room. A superseded one is deleted after `baseUnusedTtlMs` (24 h) without use, or after 1 hour when space is short and no session is left to slim or evict. For space, a base is deleted only when its exclusive bytes are at least half its size: the rest is shared with its clones and would stay on disk, while the next prebuild writes a whole new copy. Executed with `base.delete`: event `base.deleting` before the RPC, then the base is `deleted` with `deletedAt` and event `base.deleted { reason, freedBytes }`, or `base.delete_failed`.
- **Reconciliation** against each inventory, skipping bases this process is building, queuing or deleting: a `building` base becomes `ready` if `bases[]` lists it, else `failed` (the control server restarted mid-prebuild); a `failed` base listed in `bases[]` becomes `ready` (a lost snapshot reply); a `ready` base missing for more than 5 min after `readyAt` becomes `deleted` (`base.vanished`); `exclusiveBytes` follows the inventory. Unknown bases named like the control server's own (`b-<12 hex>`) are deleted, and leftover builders (`pb-b-<12 hex>`) purged; other ids are left alone.
- **Events.** `env.registered`, `base.queued`, `base.building`, `base.ready`, `base.failed`, `base.deleting`, `base.deleted`, `base.delete_failed`, `base.vanished`, `base.orphan_deleting`/`orphan_deleted`, `base.builder_purging`/`builder_purged`/`builder_purge_failed`.
- **Introspection.** `state.environments { repoId? }`, `state.bases { runnerId?, includeDeleted? }`; HTTP `/v1/state/bases?runnerId=&includeDeleted=1` and `/v1/state/environments?repoId=`; `/v1/state` adds `bases.byState` and `basesReady`/`basesFailed`/`basesDeleted` totals. CLI `bases [runnerId] [--all]` and `environments`; `status` shows each runner's store.

**The storage on a runner host.** The installer formats `--store-device` as XFS with reflink and mounts it through fstab, or creates a sparse XFS image (`--store-size`, default 56G) mounted by a systemd mount unit ordered before docker. Running it again with a larger `--store-size` enlarges the image, also while sessions run (see [installer/README.md](installer/README.md), "Session storage"). It installs xfsprogs and e2fsprogs and writes `STORE_DIR`. The runner image (sim and local runner) mounts a sparse XFS file (`STORE_IMAGE`, default `/var/lib/nimbalyst-runner/store.img`; `STORE_BYTES`, its apparent size, default 200G; a larger value grows an existing file and its XFS on start, a smaller one never shrinks it) at `STORE_DIR` before dockerd starts; see `sim/compose.bases.yaml`.

## Claude access in sessions

> **Security risk: everything that runs as the session user can read your Claude token.** That includes the repo's own scripts, its dependencies' install scripts, dev servers, and any command the agent runs. Dev containers have network access, so malicious code in a session could send the token elsewhere and use your Claude account until the token expires or you revoke it. Run only repositories and dependencies you trust with that token. See [SETUP.md](SETUP.md), "Claude token", for how to limit the damage.

The desktop passes the Claude token to the session's CLI as `CLAUDE_CODE_OAUTH_TOKEN`. Claude Code removes that variable from the environment of every command and hook it starts, so on its own a `claude` or Agent SDK script started by the agent (a review skill, for example) says "Not logged in". The runner deliberately undoes that protection:

- **What it does.** At each CLI start the wrapper (`CREDENTIALS_STEP` in [exec.ts](src/daemon/exec.ts)) writes the token to `/dev/shm/nim-claude-credentials.json` in the dev container, mode 0600, and links `~/.claude/.credentials.json` to it. The session's own CLI keeps using its environment variable, which wins over the file.
- **Where the token is.** In the container's memory, so it is gone when the dev container stops. The session's Claude files hold only the link. A changed token in Settings > Runners replaces it at the session's next CLI start.
- **The exception.** When a session's CLI saves a login or an MCP server's credentials, it replaces the link with a real file on the session's home disk. That file includes the Claude token and stays until the session's disks are removed. The runner never overwrites a real file, so from then on a changed token does not reach nested sessions there.
- **Who does not get it.** Processes of another user (root included, unless it reads the file itself), containers started inside the session, and dev container lifecycle commands that run before the first CLI start.
- **When it cannot be written** (no `/dev/shm`), the session starts as usual and nested sessions have no login.
- **Unverified.** Checked with a fake token against a fake API: nested CLIs 2.1.354 and 2.1.358 use the file. Not yet run in a real runner session or with a real token.

## GitHub access in sessions

Optional, set up in Settings > Runners > GitHub token (a fine-grained personal access token; see [SETUP.md](SETUP.md), "GitHub token"). It lets the agent talk to GitHub, and lets the runner fetch the project's pushed commits itself (`repo.fetch`). The session branch comes back to the desktop after every turn with or without it.

- **The GitHub CLI.** `versions.env` pins it (`GH_VERSION`, `GH_SHA256`: the official `gh_<version>_linux_amd64.tar.gz`, checked against the release's checksums file; `GH_SHA256_ARM64`, the same release's `linux_arm64` tarball, for the arm64 runner image only; `release/build-bundle.mjs --verify-pins` re-checks both and the `runner.Dockerfile` build args). It follows the Claude binary's path: the installer (or the sim's `runner.Dockerfile`) puts it in the session host build context, the session host image carries it at `/opt/gh/gh`, and `nim-session-setup` mounts it into every dev container at `/opt/nimbalyst/bin/gh` (read-only for the default image; the `devcontainer up --mount` flag has no read-only option, so there it is a root-owned 0755 file, like the Claude binary). The CLI wrapper appends `/opt/nimbalyst/bin` to the end of `PATH`, so a `gh` the dev container image already has wins.
- **Existing dev containers.** A container keeps the mounts it was created with. The desktop's environment keys carry a layout digit (`dc2:`, `dcj2:`, `default2`), which changes with the mounts, and end with `:<runtime key>` (see "The Node runtime"), so a prebuilt environment with other mounts or another runtime is not used and a new one is built; the old one ages out through the normal base purge. A session keeps the dev container it has until the runner rebuilds it (slim, eviction or purge).
- **Origin.** The desktop sends `NIM_GIT_ORIGIN`, the https URL of the local repo's `origin` when it is on GitHub (`https://github.com/o/r`, `git@github.com:o/r` or `ssh://git@github.com/o/r`, rebuilt as `https://github.com/o/r.git`, so credentials embedded in the local URL never travel). The setup script removes `origin` from the clone; the CLI wrapper adds `origin` back as that URL when the cwd is a git work tree without one, silently and never failing the CLI start. Without `NIM_GIT_ORIGIN` the wrapper does not touch git.
- **Credentials.** With a token, the desktop adds `GH_TOKEN` (read by `gh`) and a git credential helper for `https://github.com` through git's environment config (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, appended after any entries already there; git 2.31 or later). On `get` the helper prints `username=x-access-token` and `password=$GH_TOKEN`, read from the environment when git calls it, so no config file and no disk on the runner ever holds the token. Like every client variable it travels as `NIMENV_<NAME>` and never on argv. Without a token none of these variables is sent.

## Ports (dev servers on the desktop's localhost)

A dev server, API or prototype the agent starts inside a session's dev container can be opened on the desktop at `http://localhost:<port>/`, the way `kubectl port-forward` or VS Code's port forwarding works. Nothing new listens on the control server or the runner, and nothing is exposed to the network: the bytes ride the desktop's existing authenticated WebSocket to the control server and the runner's to it, on one channel per session. The feature as a whole (UI, desktop wiring, security model, design choices, open questions) is in [docs/RUNNER_PORT_FORWARDING.md](../../docs/RUNNER_PORT_FORWARDING.md); this section is the protocol reference.

```
browser --> 127.0.0.1/::1:<local port> (desktop) == port.forward channel ==> control server ==> daemon --docker exec--> session host: nsenter -n into the dev container --> 127.0.0.1/::1:<port>
```

- **`session.ports { sessionId }`** (runner RPC, through `rpc`): `{ ports: [{ port, address, process? }] }`, the LISTEN sockets of the dev container's network namespace (from `/proc/<pid>/net/tcp` and `tcp6` read in the session host), sorted by port. `process` is a short name (program and first argument by basename, `node vite`), never a full command line, which can carry secrets. `not_found` unless the session's VM is running.
- **`port.forward`** (channel op, no `opArgs`): the daemon runs `docker exec -i <session host> sh -c '... nsenter -t <dev container pid> -n node -e <helper> nim-mux'`. The helper is `PORT_HELPER_SCRIPT` in [src/daemon/ports.ts](src/daemon/ports.ts): plain node, run by the session host's node, so the dev container needs no tools and existing session hosts need no image change. Inside the namespace it connects only to `127.0.0.1:<port>`, else `[::1]:<port>`: a forward can reach the session's own loopback (which also covers servers bound to all interfaces, and ports a DinD `docker run -p` publishes there), never the runner, its network or another session. A dev container whose `runArgs` put it on the session host's network (`--network=host`) shares that VM's loopback instead, which is still inside the session's VM.
- **The port mux** ([src/protocol/portMux.ts](src/protocol/portMux.ts)): frames `[u8 type][u32 streamId][u32 length][payload]` both ways on the channel's stdin and stdout. The desktop opens streams (`OPEN` with a u16 port; the helper answers `OPENED` or `RESET` with the reason, such as `port 4999: connect ECONNREFUSED`), then `DATA`, `FIN` (half-close), `RESET`. Each side sends at most 256 KiB per stream before `CREDIT` comes back, and credit is returned only once the bytes reached the far socket, so a stalled browser makes the relays hold at most a window per stream (the channel layer itself has no flow control). At most 256 streams per channel; frames carry at most 64 KiB; a malformed frame ends the helper (exit 2).
- **Lifecycle.** The op runs until the desktop ends stdin. It is killed when its channel detaches (a TCP stream cannot resume), and it keeps only a 64 KiB replay buffer. While open it counts as an open channel and a live process, so the session's VM is not idle-stopped under a preview in use. The desktop closes the channel after 60 s without connections and traffic, or 15 min without traffic at all, and the next connection opens a new one (about 150 ms on the sim). A tab that keeps reconnecting (Vite's HMR client polls after its socket closes) or a server that sends heartbeats reopens or keeps the channel, so an open preview tab keeps the VM running. Activity on it does not touch `lastActiveAt` and does not count as a turn.
- **Desktop** ([src/client/portForward.ts](src/client/portForward.ts), `SessionPortTunnel`): listeners on `127.0.0.1` and `::1` on the same port, the remote port's number when it is free on both (a port another program holds on `::1` alone is not free: a browser may try `::1` first for `localhost`), else one the OS picks. Any local process can connect to a forward, as with `kubectl port-forward`.
- **Measured on the sim** (`node sim/up.mjs --ports`, then `node sim/e2e-ports.mjs` and `node sim/e2e-ports-vite.mjs`; runc, Docker Desktop): first request 140-263 ms including the channel open, each new connection on an open channel about 5 ms, 41-66 MiB/s down, 8 MiB up, 50 parallel connections, server-sent events, an upgraded connection both ways, a reader stalled for 3 s, a port nobody listens on, the idle close and the kill on detach; and Vite 7 in headless Chromium through the tunnel, where a CSS edit repainted over the HMR WebSocket without a reload. Kata is untested; its `docker exec` cost is paid once per channel, not per connection.
- **Keeping a dev server running.** Claude Code 2.1.329 left servers started with `run_in_background` and with `nohup setsid ... &` running when its CLI got SIGTERM, but a `run_in_background` task keeps the CLI alive (the turn-end copy then waits its 15 s), and the daemon kills a signalled CLI's remaining descendants. Detached (`nohup setsid`) servers live until the VM stops. The `forward_port` tool description tells agents so.

## Isolation: one microVM per session

Each session runs in its own throwaway VM, which is the GitHub Codespaces model. The runner is an Ubuntu VM with nested virtualization, and it hands out microVMs through [Kata Containers](https://katacontainers.io/), so the daemon keeps driving Docker.

- **Two layers per session.**
  - **Session host:** a container started by the daemon with `--runtime` set by `ISOLATION` (`kata` in production). It runs its own `dockerd`. Under Kata it is a microVM started without `--privileged`: Docker would pass every runner device into a privileged container (it ignores containerd's `privileged_without_host_devices`), and Kata refuses that anyway (`EEXIST` on `/dev/full`). Instead it gets all capabilities, unconfined seccomp, AppArmor and system paths, and device-cgroup access (`KATA_HOST_PRIVILEGES` in `containers.ts`), all of which act only on the VM's own kernel; its entrypoint remounts the VM's cgroup tree writable for the inner `dockerd`. Nothing from the runner filesystem is mounted into it except daemon-owned named volumes.
  - **Dev container:** created by `devcontainer up` inside the session host, against the session host's `dockerd`. Every `devcontainer.json` option (`initializeCommand`, `runArgs`, `privileged`, mounts, features, Docker-in-Docker for builds and tests) acts only inside the session's VM, so no `devcontainer.json` option is refused.
- **Where things run.**
  - **Claude Code:** runs in the dev container, through two levels of exec: `docker exec <session-host> docker exec <devcontainer> sh -c '<pidfile wrapper>'`.
  - **Kill and descendant cleanup:** run at the innermost level.
  - **Without a `.devcontainer`:** the dev container is the default image, still started inside the session host.
- **`ISOLATION` values.**
  - **`kata`:** production. It needs `/dev/kvm` on the runner, so a Proxmox VM must have CPU type `host` and nesting enabled.
  - **`runc`:** local development only. The session host is a plain privileged container, which is root on the runner, so `runc` must never face untrusted code. This PC has no `/dev/kvm`, so the local simulation uses `runc` and exercises the same daemon code paths. The local runner uses it too, for the user's own repos on their own machine; see "Local runner".
- **Persistence.** The session host mounts the session's three disks (see "Disks and prebuilt environments"): the workspace, Claude Code's files and the inner `/var/lib/docker`. Inside the session host the first two are bind-mounted into the dev container, which is safe because those are VM paths.
- **Known cost.** Each session's inner `dockerd`, and a dev container's own `dockerd`, pulls and stores its own images. The runner's pull-through registry mirror (set up by the installer) saves the Docker Hub download for both, not the disk; the slim tier reclaims the disk. See "Docker Hub cache".

### Session VM size

- **Where it comes from.** A repo states what it needs in `devcontainer.json` `hostRequirements`: `cpus` and `memory` (`"6gb"`, `"512mb"`; `storage` and `gpu` are ignored). The VM is sized before it boots, so the daemon reads the file from the repo's mirror on the runner (which the desktop fills before `session.ensure`) right before it creates the session host. It reads the commit the setup script builds: the checkpoint when `setup.repo.checkpointSha` is set, else the session branch's head in the mirror, else `baseSha`; and in it `.devcontainer/devcontainer.json`, else `.devcontainer.json`, as `nim-session-setup` does. The read runs in a helper container like `git.mirrorHas` (read-only mirror, no network). The desktop and the control server are not involved.
- **Default and maximum.** Runner settings: `SESSION_VM_CPUS` (2) and `SESSION_VM_MEMORY_MB` (4096) when the repo asks for nothing, and `SESSION_VM_MAX_CPUS` (6) and `SESSION_VM_MAX_MEMORY_MB` (12288) cap what it asks for, per dimension. Every VM has at least 1 CPU and 2048 MiB (`MIN_SESSION_VM`): a smaller request is raised to that. A request above the maximum is capped and logged, never refused; a malformed one is dropped. A config that cannot be read (no repo in the setup, the mirror lacks the commit, bad JSON, a helper failure) means the default size and a log line with the reason; it never fails the create. The installer sets them with `--vm-cpus`, `--vm-memory-mb`, `--vm-max-cpus` and `--vm-max-memory-mb`.
- **Exact, Kata only.** The size is the VM's own size: the session host gets `docker run --annotation io.katacontainers.config.hypervisor.default_vcpus=<n> --annotation io.katacontainers.config.hypervisor.default_memory=<MiB>`, only under `ISOLATION=kata`. A 3 CPU / 7 GB request is a VM with 3 vCPUs and 7168 MiB (`nproc` 3, and `MemTotal` a little under 7168 MiB because the guest kernel keeps some), and its whole size is available to the session host and its dev container. Under `runc` the session host is a container on the runner itself, where a size would only restrict it, so by default the file is not read. With `SESSION_LIMITS_RUNC=1` (the local runner) the same size is applied as the session host's `docker run --cpus <n> --memory <MiB>m`, a cgroup limit: `nproc` and `MemTotal` inside still show the engine's values. There `SESSION_VM_MAX_CPUS` and `SESSION_VM_MAX_MEMORY_MB` default to the engine's capacity (its CPUs and memory, as the daemon reports them) instead of 6 and 12288, and the CPU maximum never exceeds the engine's CPUs (Docker refuses a larger `--cpus`).
- **Fixed at creation.** A stopped session host restarted with `docker start` keeps the size it was created with. A new size applies when the host is created again (slim, evicted or purged sessions, and new ones).
- **Prebuilds.** A prebuild's builder session is created the same way, from its `setup.repo` at the environment's commit, so a build gets the size its sessions get and does not run out of memory at the default size.
- **All VMs together, Kata only.** Because the session host uses virtio-fs, Kata keeps every VM's memory in files in the runner's `/dev/shm`. Linux limits that file system to half of the RAM, and a VM that touches a new page when it is full dies, usually one that has just started, while the runner still has free memory. The service raises the limit to 90% of the RAM each time the daemon starts (`ExecStartPre` in the unit): about 57 GB of 64, with the rest for the runner itself. It is a limit, not a reservation. If the VMs and the runner together need more than the RAM, Linux ends a process to free some, and that can be a VM in the middle of a turn. So before a VM starts, the daemon adds up what is set aside for the running and starting VMs, also paused ones, and refuses one that does not fit into what is left of `/dev/shm`, or into the memory that is free at that moment. A VM is always started when no other runs, and when the memory cannot be read. How much is set aside for each is in "Memory of session VMs". In the metrics, compare `nimbalyst_runner_host_memory_bytes` `shmem` with 90% of `total`. The memory path is read from Kata 3.32.0's source; the full `/dev/shm` and the raised limit are unverified on a real Kata runner.
- **Why annotations, not `--cpus`/`--memory`.** Kata boots every VM at its configured default size (1 vCPU and 2048 MiB in Kata 3.x) and hot-plugs a container's `--cpus` and `--memory` on top of it (`updateResources` in Kata's `sandbox.go`). With those flags a 3 CPU / 7 GB request would boot a VM with 4 vCPUs and 9 GB and cap the session host at 3 CPUs and 7 GB with cgroups inside the guest. The annotations replace the default size for that VM, and no limits are hot-plugged. Kata refuses annotations its configuration does not enable, so the installer enables these two in a drop-in (`config.d/50-nimbalyst-session-size.toml` next to the Kata configuration) and its smoke test fails unless a VM sized 2 vCPUs and 1024 MiB comes up exactly that size. Unverified on a real Kata runner so far.

### Memory of session VMs

Kata only. Code: [vmMemory.ts](src/daemon/vmMemory.ts) (readings, file caches), `withMemory` in [containers.ts](src/daemon/containers.ts) (admission), [memory.ts](src/control/memory.ts) (the record).

- **Giving memory back.** By default a VM keeps every page it once touched until it stops. The installer turns on Kata's `reclaim_guest_freed_memory` in the drop-in `config.d/60-nimbalyst-give-back.toml`: the VM gets a balloon device, and its kernel reports free pages, which QEMU returns to the runner. The installer then tries it: a VM fills 400 MB, frees it, and its QEMU process has to hold at least 200 MB less within 30 s. If not, the drop-in is removed again and the install goes on. When it works, `runner.env` gets `SESSION_VM_GIVES_BACK_SINCE`, the time from which on every VM starts with it.
- **Overbooking.** Only for VMs started since then. Each has half of its limit set aside, or what it holds when that is more, and room is always left for one VM to grow to its full limit: the one that can still grow most. `SESSION_MEMORY_RESERVE_PERCENT` in `runner.env` changes the half (default 50; 100 turns overbooking off). Older VMs, and all of them on a runner that failed the check, count with their full limit. If several VMs grow to their limits at the same time, the runner can still run out of memory, and a VM dies.
- **File caches.** Free page reporting returns free pages only, not the files a VM's kernel keeps in memory after reading them. When a session is refused for lack of memory, or less than 15% is free, the daemon has VMs with at least 1 GB of such files drop them (`/proc/sys/vm/drop_caches`, clean pages only, at most every 2 minutes per VM). When a session is refused because too much is set aside, only VMs that hold more than their minimum do. If that freed memory, it sends an inventory, which is what the memory queue waits for.
- **Readings.** Every 15 s, for each VM: `held`, the resident memory of its QEMU process, and `used`, `MemTotal - MemAvailable` as the VM's own kernel says. They stay in the daemon's memory, with the peak and average since the VM started. Every inventory carries them per session (`memory`), for 10 minutes after the VM ended too, and the sums for the runner.
- **The record.** The control server keeps one row per VM run in the table `session_memory`: session, repo, environment, runner, start, size, number of readings, and peak and average of both numbers. It is written when the run is first seen, in place every 15 minutes, and at its end, never per reading. It is not cleaned up. At the end there is also a log line with the same fields, and two histograms (see "Metrics"). A session has one run per start of its VM. After a restart of the daemon the peak of the row stands, and the average with more readings.
- **Reading it.** `state.memory { runnerId?, repoId?, sessionId? }` returns `repos` (per repo and VM size: sessions, runs, and p50, p95 and maximum of the peaks) and `runs` (newest first, at most 500). HTTP `GET /v1/state/memory` takes the same names, and the CLI has `memory [repoId]`. The desktop shows it in Settings > Runners.
- **Unverified.** Giving memory back, dropping file caches and overbooking have not run on a real Kata runner yet.

### Docker Hub cache

Every Docker Hub pull in a session goes through the runner's pull-through registry mirror (the installer's `registry:2` container `nim-registry-mirror`, `REGISTRY_MIRROR`), with nothing to configure in the repo.

- **Which dockerd.** The session VM's dockerd gets the mirror as `--registry-mirror`, so a dev container that uses it (docker-outside-of-docker, or the default image) and the dev container's own image are covered. A dev container that runs its own dockerd (the `docker-in-docker` feature, used to start Postgres or RabbitMQ for tests) is pointed at it by `nim-session-setup`: after `devcontainer up --skip-post-create` and before any lifecycle command runs (`run-user-commands` comes after), it merges the mirror into the dev container's `/etc/docker/daemon.json` (`registry-mirrors`, plus `insecure-registries` for an `http://` mirror; every other key and entry kept, written atomically) and sends a running dockerd SIGHUP once it answers (both keys reload live); a dockerd started later reads the file. Reused containers (a base's, a restarted one) go through the same idempotent merge; a plain VM restart keeps the file. A missing dockerd, a `daemon.json` that is not valid JSON, a dockerd started with registry flags of its own, or any error leaves the dev container as it was, with one log line; the session never fails because of the mirror.
- **The relay.** The mirror listens on the runner's docker0 address (`172.17.0.1`). A dockerd two levels down takes that same subnet for its own bridge (measured in the sim: the session VM's bridge is 172.18.0.0/16, the dev container's own one 172.17.0.0/16), so it cannot reach the mirror there. The session VM's entrypoint therefore relays port 47500 on all its addresses to an `http://` mirror (`nim-session-setup --mirror-relay`), and the dev container's dockerd uses `http://<its default gateway>:47500`, an address of the session VM. A dev container on the session VM's own network (`--network=host`) or an `https://` mirror gets the URL as is. When the relay cannot reach the mirror within 3 s (`MIRROR_CONNECT_TIMEOUT_MS`), it drops the dev container's connection and logs one line to `/var/log/nim-mirror-relay.log`, so the nested dockerd falls back to Docker Hub at once instead of waiting minutes per request. Existing session VMs get the relay when they are created again (slim, eviction, purge).
- **Firewall.** A container's connection to the runner's docker0 address is local delivery, not forwarded, so a host firewall's inbound policy applies to it. With UFW on and no rule for it, a session's TCP connect to `172.17.0.1:5000` never completes, and pulls wait minutes per request. The installer allows exactly docker0 to the mirror's address and port when UFW is active, also on `--upgrade` (reproduced in a docker-in-docker engine with UFW: blocked without the rule, answered in 1 s with it); see installer/README.md, step 5.
- **Only Docker Hub.** The mirror proxies `registry-1.docker.io`; images from `ghcr.io`, `mcr.microsoft.com` and other registries are pulled directly.
- **Expiry.** registry:2's proxy keeps a blob for its default TTL, 168 hours after it was cached, then deletes it; a later pull fetches it again. That stays as is.
- **Size cap.** Shortly after start (1 minute), then every `REGISTRY_CACHE_INTERVAL_MS` (1 h), the daemon measures the blobs (`/var/lib/registry/docker/registry/v2/blobs/sha256/<xx>/<digest>/data` in the `nim-registry-mirror` volume, read by node in a short-lived helper container from the session host image, no network). Above `REGISTRY_CACHE_MAX_GB` (default 30, decimals allowed; installer `--registry-cache-max-gb`), or while `DISK_PATH` has less than 10% free (statfs), it deletes the oldest blobs by the time they were cached until the cache is under the cap and free space is back above 10%, or the cache is empty. The mirror is stopped while it deletes and started again afterwards (dockerd falls back to Docker Hub meanwhile); the next pull of an evicted blob fetches it from Docker Hub again. Each eviction is logged at info with the bytes freed and the reason (`over_cap` or `low_disk`).
- **Metrics.** `nimbalyst_runner_registry_cache_bytes` and `_blobs` (gauges) and `nimbalyst_runner_registry_cache_evicted_bytes_total` and `_evicted_blobs_total` (counters); see "Metrics".
- **Measured in the sim** (`node sim/up.mjs --cache`, `node sim/e2e-docker-cache.mjs`; runc on Docker Desktop): a docker-in-docker dev container (`mcr.microsoft.com/devcontainers/base:bookworm` with the `docker-in-docker:2` feature) got the relay in `daemon.json` and `docker info`; `docker pull postgres:17-alpine` (13 blobs, 121 MB) in it took 27 to 49 s cold (through the relay and the mirror to Docker Hub; the mirror logged each blob request with the relay's address as host) and 6 to 8 s in a second, fresh session served from the cache (same blobs, none new), over five runs. The session VM's own dockerd pulled `alpine:3` through the mirror as well. With the cap set to exactly the bytes of the newer half of the cache's 23 blobs, one pass evicted exactly the 11 oldest (4.8 MB, `over_cap`) and stopped at the cap; the mirror ran again, and a later pull of the image (11 s) made it fetch the 8 evicted postgres blobs again. A dev container without dockerd started as before (no `daemon.json`), `postCreateCommand` ran once, also after a stop and restart, and a dev container restarted with its VM kept the mirror. The `low_disk` trigger and the metrics export are covered by unit tests only.
- **Unverified.** Under Kata the relay path (dev container to session VM to the runner's docker0) is the same as in the sim but has not run on a real Kata runner. The setup re-running on an existing dev container (a base's clone) is unit-level only: the merge is idempotent by test, but the e2e's restarts never re-run the setup.

## Dev containers

- **Workspace.** `/workspaces/project` in every session, so a dev container built for a base fits all its clones. With `repo`, it is cloned from the runner's mirror (see "Repo" under "State and lifecycle").
- **Container start,** inside the session host:
  - **With `.devcontainer/devcontainer.json` or `.devcontainer.json`:** `devcontainer up` (`@devcontainers/cli`).
  - **Otherwise:** `docker run -d` with the default image (`node:<RUNNER_NODE_VERSION>-bookworm-slim` plus git and Corepack, `RUNNER_DEFAULT_DEV_DOCKERFILE`). An operator's `DEFAULT_IMAGE`, or a spec's `defaultImage`, is used as is and gets no Features.
  - **Labels:** both get `nimbalyst.devcontainer=1`. The session host carries `nimbalyst.session=<sessionId>` and `nimbalyst.managed=1`, so a restarted daemon can rediscover it.
- **Claude Code state.** The session's home disk is mounted at `/opt/nimbalyst/claude-home`, and the container user's `~/.claude` is a symlink to it. The user is only known once the container is running. This keeps `resume` working across process and daemon restarts.
- **The CLI.** The session host image carries the pinned native binary (`@anthropic-ai/claude-agent-sdk-linux-x64`, or `-linux-arm64` in the arm64 runner image, at the version in [versions.env](versions.env)), and setup mounts it into the dev container, instead of installing it per session.
- **The GitHub CLI.** Mounted the same way, at `/opt/nimbalyst/bin/gh`; see "GitHub access in sessions".
- **The Node runtime.** Every session runs the current Node.js LTS (`RUNNER_NODE_VERSION` in `src/protocol/claudeConfig.ts`, 26.15.0 now), setup included. See [docs/CLAUDE_CONFIG.md](docs/CLAUDE_CONFIG.md), "Runtimes".
  - **A repo's own dev container** gets it through the official Dev Container Feature `ghcr.io/devcontainers/features/node` (with nvm), plus Corepack through the community Feature `ghcr.io/devcontainers-extra/features/corepack` as the only pnpm. Both are pinned by digest in `RUNNER_DEV_CONTAINER_FEATURES` and added with `devcontainer up --additional-features`. The node Feature's `containerEnv` puts Node first on PATH.
  - **The default image** is built from `node:<version>-bookworm-slim` and installs Corepack itself, at the same `RUNNER_COREPACK_VERSION`.
  - **Rebuilds:** the desktop ends every environment key with a hash of that table and the default image's Dockerfile, so a new pin builds new prebuilt environments.
  - **Unsupported distros:** where the Features cannot build (Alpine, RHEL-family), setup builds once more without them, and the daemon logs one warning that the Node runtime is not available in that environment.
  - **Network:** a cold build fetches from `ghcr.io`, GitHub (nvm, nanolayer), `nodejs.org`, `dl.yarnpkg.com` (apt, Debian and Ubuntu) and the npm registry. The registry mirror does not cover these.
- **Environment.** It is only what the client sent in `open.env`, plus `PATH` ending in `/opt/nimbalyst/bin`, `DISABLE_AUTOUPDATER=1` and `NIMBALYST_RUNNER=1`. The desktop is responsible for the allowlist and for passing `CLAUDE_CODE_OAUTH_TOKEN` (which the wrapper also writes to a file, see "Claude access in sessions"; and, optionally, `GH_TOKEN`, the credential helper and `NIM_GIT_ORIGIN`).

## Client

- **Connection.**
  - `ControlClient` keeps one reconnecting socket, with backoff from 0.5 s doubling to a 10 s cap.
  - It exposes `listRunners()`, `rpc()` and `openProcess()`, and emits `runner_status`.
- **The process object.**
  - `openProcess()` returns a `RunnerProcess` that satisfies the SDK's `SpawnedProcess`: `stdin` (Writable), `stdout` (Readable), `killed`, `exitCode`, `signalCode`, `kill(signal)`, and `on`/`once`/`off` for `exit` and `error`.
  - Writes to stdin while the channel is down are queued, and flushed after reattach.
  - **Ending stdin** sends `eof`.
  - **`kill()`** sends the `process.kill` RPC and marks the process killed. It does not wait for the RPC to finish.
- **Reattach.** When the socket drops, or the control server reports `detached` (`runner_offline`), the `RunnerProcess` stays alive. After reconnecting, the client reopens with `attachProcessId` and emits `reattached {replayedBytes}`, which the caller uses to run `query.reinitialize()`. `exit` from the runner ends the `RunnerProcess`.
- **The spawner.** `createRunnerSpawner({ client, runnerId, sessionId, envAllowlist, extraEnv, cwd })` returns a `spawnClaudeCodeProcess` function.
  - **Ignores** the SDK's local `command`.
  - **Passes** the SDK's `args` unchanged.
  - **Builds the environment** from only the allowlisted variables in the SDK's `env`, plus `extraEnv`.
  - **Wires the abort:** when the SDK's forwarded `signal` aborts, it calls `kill()`.

## Logging

Both programs log through one module, `src/log/logger.ts`: `logger.debug|info|warn|error(msg, fields)` and `logger.child(fields)`. Components take an optional `logger` and default to a no-op one. Failures carry the error message in an `err` field; identifiers in scope (`sessionId`, `processId`, `channelId`, `runnerId`, `baseId`, `method`, `signal`, `code`, byte counts, durations) are fields as well as part of the message.

- **`LOG_LEVEL`** (both programs): `debug`, `info` (default), `warn` or `error`. An unknown value logs a warning and uses `info`.
- **Control server: JSON lines on stdout.** Every line is one JSON object, for Coolify's log drain: `{"time":"<ISO>","level":"info","service":"nimbalyst-control","msg":"runner proxmox-1 hello (proxmox-1)","runnerId":"proxmox-1",...}`. A field named `time`, `level`, `service` or `msg` is written as `_<name>`. Startup errors, Node's own warnings (the `node:sqlite` ExperimentalWarning) and uncaught exceptions use the same format.
- **Daemon: readable lines on stdout** (journald, `docker logs` in the sim): `2026-12-06T20:30:39.439Z INFO  connected to control server as proxmox-1 runnerId=proxmox-1`.
- **Daemon: OTLP shipping.** With `LOG_OTLP_URL` set, every record is also sent to that OTLP/HTTP logs endpoint, JSON encoded, in batches (every 5 s or 200 records). For OpenObserve the URL is `https://<host>/api/<org>/v1/logs`.
  - `LOG_OTLP_AUTH_FILE`: a file whose content is the whole `Authorization` header value, e.g. `Basic <base64 of email:token>`. It is never logged. Without it no `Authorization` header is sent. An unreadable or empty file turns shipping off (logged at startup); the daemon still starts.
  - `LOG_OTLP_STREAM`: sent as the `stream-name` header (default `nimbalyst_runner`).
  - Resource attributes `service.name=nimbalyst-runner`, `service.version`, `host.name`, `runner.name`; scope `nimbalyst-runner`. Each record has `severityNumber` (debug 5, info 9, warn 13, error 17), `severityText`, the message as `body`, and attributes `level` plus the fields.
  - Shipping never blocks the daemon. At most 5000 records wait; when that overflows the oldest are dropped and the next batch starts with a warn record giving the count. A failed POST (10 s timeout) keeps its records for the next flush. On SIGTERM/SIGINT, and after a fatal error or uncaught exception, the daemon flushes for at most 2 s before exiting. Exits during config validation (exit code 2) happen before anything is shipped.
  - The shipper's own failures go to stdout only, at most one line a minute, with a count of the suppressed ones, and one `log shipping recovered` line when it works again.
- The installer sets these through `--log-otlp-url`, `--log-otlp-auth-file` and `--log-otlp-stream` (see [installer/README.md](installer/README.md)).

## Operations

The control server records the duration and outcome of everything it does on a runner in the SQLite table `operations` ([store.ts](src/control/store.ts), helpers in [operations.ts](src/control/operations.ts)), next to the `events` log, which is unchanged. One row per operation, success or failure, written where the lifecycle decides the outcome. Shapes: `ControlOperationRecord` and `ControlOperationSummaryRow` in [messages.ts](src/protocol/messages.ts).

| Column | Meaning |
| --- | --- |
| `id` | Autoincrement. |
| `kind` | `session.start` (every `session.ensure` that got past validation), `session.save` (only the saves the control server asked for; the runner's own save at the end of a turn is an event), `session.stop`, `session.slim`, `session.evict` (policy steps, and `session.free`), `session.purge` (the desktop's purge; also `builder_cleanup` purges of leftover prebuild builders), `base.build` (a prebuild: builder create, stop, snapshot, builder purge), `base.delete` (policy deletion, or `orphan` cleanup). |
| `runner_id`, `session_id`, `base_id`, `env_key` | What it acted on, where known. `session_id` of a `base.build` is its builder `pb-<baseId>`; `base_id` of a `session.start` is the base it cloned from. |
| `started_at`, `ended_at`, `duration_ms` | `session.start` and `session.purge` start when the request arrived (so the wait for the session's lock counts); policy steps and base deletions at their runner RPC; `base.build` when the prebuild left the queue. |
| `outcome` | `ok`, `failed`, `refused` (admission: `runner_full`), `timeout` (the runner did not answer in time; it may still finish). |
| `source` | `session.start` only, in this precedence: a session with disks keeps them: `existing` (VM running), `stopped`, `slim` (docker disk made again, from a base if one is ready), `retry` (the last create failed or timed out but left disks); a new one: `rebuilt` (it had existed: evicted, purged or lost), `base` (cloned from a ready base), `cold` (it waited for a prebuild that did not become ready), `fresh`. |
| `reason` | The policy's reason, why a save was asked for, the desktop's purge reason, `orphan`, `builder_cleanup`. |
| `phases_json` | Milliseconds per phase. Control server: `lock_wait`, `restart_wait` (waiting for the runner to be back from a restart), `space_wait` (waiting for cleanup to make room), `memory_wait` (waiting for memory for its VM), `base_wait` (waiting for a prebuild), `queue_wait` (a prebuild waiting for the runner's previous one), `runner_create`, `runner_stop`, `base_snapshot`, `builder_purge` (the RPCs' wall time). Runner (`SessionInfo.timings`, optional, from `session.create`): `host_image_build` (only when that create waited for a session host image build), `disk_clone` or `disk_create`, `host_start` (`docker run` or `docker start` until the session host's dockerd answers: the microVM's boot), `setup` (the whole setup script), and the script's own steps `setup.clone`, `setup.retarget`, `setup.devcontainer_up`, `setup.default_container`, `setup.prepare`; and `claude_config` (a prebuild's Claude config with its installs). Runner names are checked (`[a-z][a-z0-9_.]*`, at most 32, finite and non-negative). A failed create carries no runner phases (an RPC error has only a code and message). |
| `bytes` | Freed bytes (`session.slim`, `session.evict`, `session.purge`, `base.delete`; 0 for a stop), the size of the save for `session.save`, or the base's size for `base.build`. |
| `error` | `<code>: <message>`, at most 2000 characters. |

Read access, with a client token like the other state endpoints:
- `GET /v1/state/operations?kind=&runnerId=&outcome=&since=&limit=`: newest first (default limit 100). `since` is an ISO time or a window back from now (`30m`, `24h`, `7d`). An unknown `kind` or `outcome` or an unreadable `since` is a 400.
- `GET /v1/state/operations/summary?since=&runnerId=&kind=`: `{since, rows}`, one row per kind (per kind and source for `session.start`) with `count`, `ok`, `failures` (failed plus timeout), `refused`, and nearest-rank `p50Ms`, `p95Ms`, `maxMs` over every outcome except `refused`.
- CLI: `node src/control/cli.ts operations [kind]` (the 50 newest) and `summary [since]`.

## Metrics

Both programs can export OpenTelemetry metrics over OTLP/HTTP with JSON encoding ([src/log/metrics.ts](src/log/metrics.ts), no SDK): `resourceMetrics[].scopeMetrics[].metrics[]`, gauges as `gauge.dataPoints` (`asInt` as a decimal string for counts and bytes, else `asDouble`), counters as monotonic `sum`s and histograms with explicit bounds, both cumulative (`aggregationTemporality` 2) from a start time fixed when the process started. Each export posts the whole snapshot; a failed POST (10 s timeout) is not queued, because the next export carries the same totals, and is logged at most once a minute (`metrics export failed`), then once as `metrics export recovered`. Metric values are never written as log records, and SQLite holds no samples.

Labels are low cardinality by construction: an instrument declares its label keys from `runner`, `kind`, `outcome`, `source`, `phase`, `state`, `direction`, and recording any other key fails. `runner` is the runner id; the others take values from fixed sets. Session, base, repo and branch ids are never labels (or values). Names use the Prometheus style `nimbalyst_runner_<what>_<unit>`.

**Control server** (resource `service.name=nimbalyst-control`, `service.version`, `host.name`; every 60 s by default). Off unless `CONTROL_OTLP_METRICS_URL` is set; `CONTROL_OTLP_AUTH` (or `CONTROL_OTLP_AUTH_FILE`) is the whole `Authorization` value and is never logged; `CONTROL_OTLP_METRICS_INTERVAL_MS` changes the interval. Histogram buckets (seconds): 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 2700, 3600.

| Name | Type | Unit | Labels |
| --- | --- | --- | --- |
| `nimbalyst_runner_operation_duration_seconds` | histogram | s | kind, outcome, runner |
| `nimbalyst_runner_session_start_duration_seconds` | histogram | s | source, outcome, runner |
| `nimbalyst_runner_phase_duration_seconds` | histogram | s | kind (`session.start` or `base.build`), phase (the names listed under Operations, except `claude_config`), runner |
| `nimbalyst_runner_base_build_duration_seconds` | histogram | s | outcome, runner |
| `nimbalyst_runner_operations_total` | counter | {operation} | kind, outcome, runner |
| `nimbalyst_runner_admission_refusals_total` | counter | {refusal} | runner |
| `nimbalyst_runner_session_memory_peak_bytes` | histogram | By | kind (`used` by programs, `held` of the runner's memory), runner: the peak of each session VM, recorded when it ends |
| `nimbalyst_runner_session_memory_peak_ratio` | histogram | 1 | kind, runner: the same as a share of the VM's size |
| `nimbalyst_runner_sessions` | gauge | {session} | runner, state (every session state, zeros included) |
| `nimbalyst_runner_session_bytes` | gauge | By | runner, state: workspace, home and docker bytes of the sessions in each state |
| `nimbalyst_runner_bases` | gauge | {base} | runner, state (`building`, `ready`, `failed`) |
| `nimbalyst_runner_online` | gauge | 1 | runner |
| `nimbalyst_runner_usage_bytes` | gauge | By | runner: bytes counted against the budget (`nimBytes`) |
| `nimbalyst_runner_budget_bytes` | gauge | By | runner |
| `nimbalyst_runner_store_bytes` | gauge | By | runner, state (`used`, `free`, `total`), from the last inventory |
| `nimbalyst_runner_clients_connected` | gauge | {client} | none |
| `nimbalyst_runner_channels_open` | gauge | {channel} | none |

**Runner daemon** (resource `service.name=nimbalyst-runner`, `service.version`, `host.name`, `runner.name`; every 30 s). The endpoint is `LOG_OTLP_METRICS_URL`, or when that is empty, `LOG_OTLP_URL` with a trailing `/v1/logs` replaced by `/v1/metrics`; `none` turns metrics off. The `Authorization` value comes from `LOG_OTLP_AUTH_FILE`. Values come from `/proc` and `statfs` ([hostSampler.ts](src/daemon/hostSampler.ts)) and the daemon's own state ([metrics.ts](src/daemon/metrics.ts)); rates need two samples, so they are missing from the first export and after a counter reset. `runner` is the id the control server gave the daemon, or `RUNNER_NAME` before the first connection.

| Name | Unit | Labels and meaning |
| --- | --- | --- |
| `nimbalyst_runner_host_cpu_utilization` | 1 | Share of CPU time not idle or in iowait over the last interval (/proc/stat). |
| `nimbalyst_runner_host_cpu_iowait_ratio` | 1 | Share of CPU time in iowait. |
| `nimbalyst_runner_host_cpus` | {cpu} | CPUs. |
| `nimbalyst_runner_host_load1`, `_load5`, `_load15` | 1 | Load averages. |
| `nimbalyst_runner_host_memory_bytes` | By | state: `total`, `available`, `free`, `cached` (the page cache), `buffers`, `dirty`, `writeback`, `shmem`, `swap_total`, `swap_used` (/proc/meminfo). |
| `nimbalyst_runner_host_disk_bytes_per_second` | By/s | direction: `read`, `write`, of the device holding `STORE_DIR` (found through /proc/self/mountinfo, counted in /proc/diskstats; the loop device for an image-backed store). |
| `nimbalyst_runner_host_disk_io_time_ratio` | 1 | Share of the interval that device had I/O in flight. |
| `nimbalyst_runner_host_network_bytes_per_second` | By/s | direction: `receive`, `transmit`, summed over the runner's own interfaces (not `lo`, veth, docker or other bridges, or Kata taps). |
| `nimbalyst_runner_host_store_bytes` | By | state: `used`, `free`, `total` of the disk store (statfs). |
| `nimbalyst_runner_host_session_hosts` | {host} | Session hosts (VMs) running, as of the daemon's last docker listing. |
| `nimbalyst_runner_host_cli_processes` | {process} | Claude Code processes the daemon runs. |
| `nimbalyst_runner_host_vm_processes` | {process} | Hypervisor processes (`qemu*`, `cloud-hypervisor`, `firecracker`). |
| `nimbalyst_runner_host_vm_rss_bytes` | By | Their summed resident memory. |
| `nimbalyst_runner_host_vm_rss_max_bytes` | By | The largest one's resident memory (per session values are never labels). |
| `nimbalyst_runner_host_session_memory_bytes` | By | state: `total` and `free` for session VMs, `held` of it by them, `used` by their programs, `reserved` for them, and `limit`, their full sizes together (see "Memory of session VMs"; read every 15 s). |
| `nimbalyst_runner_host_session_memory_max_ratio` | 1 | How full the fullest session VM is. |
| `nimbalyst_runner_host_session_memory_cache_drops` | {drop} | Times a session VM was asked to drop its file cache since the daemon started. |
| `nimbalyst_runner_host_virtiofsd_rss_bytes` | By | Summed resident memory of virtiofsd. |
| `nimbalyst_runner_host_control_connected` | 1 | 1 while connected to the control server. |
| `nimbalyst_runner_daemon_rss_bytes` | By | The daemon's resident memory. |
| `nimbalyst_runner_daemon_event_loop_lag_max_seconds`, `_p99_seconds` | s | The daemon's event loop delay over the interval. |
| `nimbalyst_runner_registry_cache_bytes` | By | Bytes of blobs in the Docker Hub cache, as of its last measurement (see "Docker Hub cache"). |
| `nimbalyst_runner_registry_cache_blobs` | {blob} | Blobs in the Docker Hub cache. |
| `nimbalyst_runner_registry_cache_evicted_bytes_total` | By | Counter: bytes the daemon evicted from the cache since it started. |
| `nimbalyst_runner_registry_cache_evicted_blobs_total` | {blob} | Counter: blobs evicted. |

Every daemon metric has the `runner` label, plus the one label named in the table. All are gauges except the two `_total` counters (cumulative from the daemon's start). The cache metrics appear only on a runner with a registry mirror, once it has been measured; the eviction reason is in the log only, not a label.

## Local runner

A runner on the user's own machine, without a runner VM: the same two images as the local simulation, on the user's Docker engine (Docker Desktop on Windows or macOS, Rancher Desktop, Docker Engine on Linux).

- **Topology.** The desktop app creates both containers through the Docker Engine API: the control server (`docker/control.Dockerfile`) and the runner (`docker/runner.Dockerfile`, privileged `docker:dind` plus the daemon, its disk store a loop-mounted XFS image). The control server is published on `127.0.0.1` only, on a random port, for the desktop.
- **Isolation.** `ISOLATION=runc` (the default; there is no `/dev/kvm` for Kata). A session host is a privileged container on the runner's engine, which is itself a privileged container, so a session's root is close to root over Docker's VM (Docker Desktop's Linux VM) or, on Linux, the host. This is weaker than Kata's one microVM per session; the local runner is for the user's own repos.
- **Sizing.** `SESSION_LIMITS_RUNC=1` gives each session host the size its repo asks for (see "Session VM size") as `--cpus` and `--memory`; the maximums default to the engine's capacity. Without it a session can use the whole engine.
- **Docker Hub cache.** `REGISTRY_CACHE=1` on the runner container starts `nim-registry-mirror` on the runner's engine and hands the daemon `REGISTRY_MIRROR` (`SIM_REGISTRY_MIRROR=1` is the older name, still accepted); see "Docker Hub cache". `REGISTRY_CACHE_MAX_GB` caps it as on a VM runner.
- **Disk store.** `STORE_BYTES` (default 200G) is the apparent size of the sparse store image; a larger value grows an existing image on the next start (the desktop sets twice the disk budget, so a raised budget grows it); keep `/var/lib/nimbalyst-runner` on a volume so sessions, bases, saves and uploads survive a container re-create.
- **Images.** The release workflow (`.github/workflows/runner-release.yml`) builds both for `linux/amd64` and `linux/arm64` and pushes `ghcr.io/<owner>/nimbalyst-runner-control:<version>` and `ghcr.io/<owner>/nimbalyst-runner:<version>`. `local-images.json` on the `runner-v<version>` and `runner-latest` releases names them by digest: `{ "version", "control": "<ref>@sha256:...", "runner": "<ref>@sha256:..." }`. The runner image picks the Claude Code and GitHub CLI builds by `TARGETARCH` (`GH_SHA256_ARM64` in `versions.env`); the session host and default dev images build from multi-arch bases on the runner's engine. The VM installer stays amd64-only.

## Local simulation

`sim/compose.yaml` starts:
- **`control`:** the control server container.
- **`runner`:** a privileged `docker:dind` container that stands in for a VM. It runs its own Docker engine and the daemon, so dev containers nest inside it.

The desktop side runs on the host against `ws://localhost:8787`. In production the daemon runs as a systemd service on the runner VM (see [installer/README.md](installer/README.md)).

- The control server keeps its state in the `control-state` volume, and the runner its session disks and saves in `runner-store`. The lifecycle knobs (`CONTROL_IDLE_STOP_MS`, `CONTROL_TICK_MS`, `CONTROL_BUDGET_BYTES`, `CONTROL_LOW_WATER`, `CONTROL_CLEANUP_START`, `CONTROL_CLEANUP_STOP`, `INVENTORY_INTERVAL_MS`, `SIZE_CACHE_MS`) are read from the environment of `docker compose up`.
- `node sim/e2e.mjs lifecycle` recreates the sim with tiny values and purges every session on the sim runner first. It checks idle stop, slim, the eviction of copied and saved sessions, `save_pending` and `runner_full`.
- `node sim/e2e.mjs saves` checks a turn's save, a fetch and an upload that are cut off and continue from an offset, and a session rebuilt from its save. It needs `git` on the host. Both phases also run without a Claude token.
- `node sim/e2e.mjs host` checks the turn host: a turn goes on and ends while no desktop is connected and the control server restarts, a desktop then gets all of its log, and the next turn continues the conversation. A turn also goes on after the runner restarts in the middle of it, and the answer to a parked question starts the stopped VM. Claude Code is the real one, against a stand-in for the API in the dev container (`sim/fakeApi.mjs`), so it needs no token.
- `node sim/e2e.mjs coordinator` checks, with the same stand-in and nobody connected, a session that starts two others from its commit, merges what they made, starts a third from that, and opens its own dev server in the browser. The desktop then gets all of their logs and the screenshot (`nim-e2e-screenshot.png` in the temp folder).
- `xvfb-run -a node sim/e2e-app.mjs` checks the host with the real desktop app, with a home, settings and database of its own: the app is closed in the middle of a turn and shows all of it when it is back, the next prompt continues the conversation, and Stop ends a turn and what waits behind it. Build the app first (`electron-vite build` and `node build/build-worker.js` in `packages/electron`).
- `node sim/up.mjs --cache` starts a separate sim with the installer's registry mirror on the sim runner's engine (`sim/compose.cache.yaml`, project `nim-runner-cache`, port 8790); `node sim/e2e-docker-cache.mjs` checks the Docker Hub cache against it and takes the project down at the end (`--keep` leaves it).
- `CONTROL_TOKEN_FILE=sim/.secrets/client.token node src/control/cli.ts status` shows the sim's state.
