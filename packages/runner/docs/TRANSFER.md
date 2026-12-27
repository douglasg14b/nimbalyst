# Saves and transfers

How a session's work gets from the runner to the device that started it, and how everything else a session needs gets to the runner: the project's commits, the user's Claude config, and the conversation of a rebuilt session.

**Goals:**
- **No lost work.** A turn is saved on the runner the moment it ends, whether or not the device is there.
- **As few bytes as possible on the device's link**, which may be slow. The runner is on a fast one.
- **A dropped connection costs nothing but time.** A transfer continues where it stopped, and nothing has to be started by hand.

**The rules:**
- Both sides keep what they already have, and only the difference is sent. Content travels as git commits, so git works out the difference, and it is asked for by exact commit id. An id always means the same content, so nothing can be out of date, and a store that is lost is filled again.
- What crosses the device's link in bulk is one finished file whose name is the SHA-256 of its content. The receiver knows how much of it has arrived, so the next attempt starts there.

## Where it lives

| Where | What it owns |
| --- | --- |
| [protocol/transfer.ts](../src/protocol/transfer.ts) | The contract: the table of transfers and their properties, and the exit codes. The op lists of the control server and the runner are derived from it. |
| [protocol/messages.ts](../src/protocol/messages.ts) | `SaveInfo`, `SaveManifest`, `WorkState`, and the `save` and `session_saved` messages. |
| [daemon/sessionSaver.ts](../src/daemon/sessionSaver.ts) | When the runner saves a session. |
| [daemon/transfer/](../src/daemon/transfer/) | The runner's side of the transfers. `saveFiles.ts` owns the save files, `blobs.ts` the uploaded files, `workspace.ts` and `conversation.ts` what goes into a save. `store.ts` is the only code that writes to the `nim-mirrors` and `nim-config` volumes. |
| `packages/electron/src/main/services/runner/transfer/` | The desktop's side. `RunnerTransfer` in `index.ts` is the only thing the rest of the app uses. |
| `packages/electron/src/main/services/runner/saveQueue.ts` | Which save the desktop fetches next, and when it tries a failed one again. |

`RunnerService` decides when something moves. The transfer system decides how. Hook checks and dependency installs belong to the Claude config subsystem ([CLAUDE_CONFIG.md](CLAUDE_CONFIG.md)); a config transfer ends by running them.

Outside these folders:
- `nim-session-setup.mjs` clones the workspace from the mounted project store. It cannot import the daemon's code, so the path `/mirrors/<repoId>.git` is its contract.
- Session hosts mount the project store read-only.
- `port.forward` is a live connection, not a transfer, and stays with the ports.

## Turns and work states

The control server counts a session's turns. It adds 1 when a new Claude process is about to start, and sends the number to the runner with `open`. Reattaching to a running process does not count. If the runner could not start the process, the turn is taken back.

From the turn, the last save and the last copy follows where the session's work is (`ControlSessionRecord.work`, computed by `workState` in [policy.ts](../src/control/policy.ts), never stored):

| State | Meaning | Its disks may be freed |
| --- | --- | --- |
| `none` | Claude never started | Yes |
| `working` | A Claude process is alive | No |
| `unsaved` | The turn ended and is saved nowhere yet | No |
| `saved` | A save of the last turn is on the runner only | Yes: the save is on another disk and stays |
| `copied` | The desktop has the last turn | Yes |

- A session the control server did not know (it lost its state file, for example) is adopted as `unsaved`.
- A `saved` session is not freed while the runner's last inventory does not list its save. When two inventories in a row lack it, the save counts as lost (event `session.save_lost`) and the session is `unsaved` again.

## Saves

When a session's last Claude process ends, however it ends, the runner writes everything the session did since the desktop's last copy into one file: the save. This needs no desktop and no control server.

**On disk.** Saves are on the runner's system disk, not in the session storage, which may be full or read-only when a save matters most. `DATA_DIR` is `/var/lib/nimbalyst-runner` by default. The daemon warns at start when both are on the same disk.

```
<DATA_DIR>/saves/<sessionId>/<saveId>.save   the one save
<DATA_DIR>/saves/<sessionId>/state.json      the session's turn, its save, the last error, the turn a restart cut off, the commits the desktop holds
<DATA_DIR>/saves/<sessionId>/tmp-*           a save being written
```

**The file** is one line of JSON (`SaveManifest`: turn, repository, branch and its commit, checkpoint, conversation commit, sizes), then two git bundles:
- **Workspace:** the session branch and a checkpoint, a commit of the uncommitted and untracked files on top of the branch. Files that git ignores are not in it.
- **Conversation:** a commit of Claude's `projects/` folder. Nested `.git` folders are left out.

A bundle of 0 bytes means that the desktop has all of that part. `saveId` is the SHA-256 of the file.

**One per session.** A new save is written completely, then `state.json` names it, then the previous one goes. The runner can stop at any point and the state still names a whole file.

**What it leaves out:** the commits the desktop is known to hold. These are the ones the control server sends with `open` and `session.save` (`have`: the base and the last copied checkpoint), and those of the last save the desktop confirmed. A save the desktop has not fetched is not among them, so the next save contains its work too, and only the newest one is ever fetched.

**`full`.** If the desktop turns out to lack a commit that a save builds on, it asks for `session.save { full: true }`. That save ignores what the desktop once confirmed and leaves out only the base. It runs after a save already in progress, and the desktop fetches other sessions' saves meanwhile.

**It only reads from the session.** New git objects, the index and the refs are made in the session host's own file system, so a save also works when the session's disks are full or read-only. The conversation's repository is there as well (`/var/lib/nimbalyst/conversation.git`). It is a cache: a session host that lost it saves the whole conversation once.

**The runner's own copy.** After a save, the runner puts the workspace bundle into its store for the project, so the desktop never sends an agent's commits back.

**When a save fails,** the runner reports the reason, the session stays `unsaved`, and the control server asks again (`session.save`) after 1 minute, doubling to 30 minutes, one session at a time per runner. `session.save` starts a stopped VM when it has to. A slimmed session has no VM: it gets one without a dev container for the save, on the disks it kept and an empty Docker disk, and both are removed afterwards. To the control server it stays slim throughout, and a start of the session does not wait for such a save but replaces its VM. A save may take 15 minutes. A turn that was not saved when the daemon restarted is saved the same way.

**When the daemon stops** (an update, a reboot), it ends the running turns itself, saves them and lists them as `interruptedTurn`, so the desktop can continue them. See the [README](../README.md), "Restarts and updates".

**Repair.** After each save the runner checks that the session's disks can be written. If one has become read-only or gives I/O errors, and nothing runs in the session and there is space, it restarts the VM, whose entrypoint checks the disks with `e2fsck -p` (events `runner.session.repaired`, `runner.session.repair_failed`).

## From the runner to the desktop

1. The runner reports the save (`save` message, and again in every inventory).
2. The control server records it and tells every connected client (`session_saved`).
3. The desktop fetches it (`save.fetch`), checks its hash, and imports both bundles.
4. It calls `session.copied { turn, saveId, checkpointSha }`. The control server records the copy and tells the runner to delete the save (`session.saveCopied`, repeated while an inventory still lists it).

**Order.** The desktop fetches one save at a time per runner: first the session whose turn just ended, then the oldest. One that fails pauses for 5 seconds, doubling to 5 minutes, while the others go on. A new connection tries all of them again at once. The desktop also reads the state of all sessions every 30 seconds, so a missed message delays a copy and never loses it.

**A turn does not wait for its copy.** The copy goes on after the turn ended, and also for sessions that are archived meanwhile. A save of a session that is not on this computer stays on the runner.

**A freed session.** The runner may have freed the session's disks before the desktop had its last save. `session.ensure` then answers `save_pending`, and the next turn first fetches the save and then rebuilds the session from it.

**A desktop that slept through a turn** gets the end of it from the save: the process's output and exit status are kept on the runner for a while (see README, "Process lifetime"), and the save has the work.

## The transfers

| Op | Direction | What it does | Continues after a drop |
| --- | --- | --- | --- |
| `save.fetch` | Down | Sends the save `saveId` from `offset` | Yes, from `offset` |
| `blob.put` | Up | Takes the file `blobId` (its SHA-256) of `size` bytes from `offset` | Yes, from `offset` |
| `repo.fetch` | GitHub to runner | The runner fetches commits by id from GitHub into the project's store | It goes on without the desktop |
| `git.push` | On the runner | Puts an uploaded bundle into the project's store | It goes on without the desktop |
| `config.apply` | On the runner | Puts an uploaded Claude config into the runner's store and then into the session. Without an upload when the runner has that version | It goes on without the desktop |
| `conversation.restore` | On the runner | Puts an uploaded conversation into a session the runner rebuilt | It goes on without the desktop |

`save.fetch`, `blob.put`, `repo.fetch` and `git.push` need no running session. The other two do.

**Uploads take two steps.** The desktop makes a bundle, asks `blob.have { blobId }` how many bytes of it the runner has, and sends the rest with `blob.put`. Then the op that needs it names it in `opArgs.blobId`.

```
<DATA_DIR>/blobs/<sha-256>        complete, its hash checked
<DATA_DIR>/blobs/<sha-256>.part   what arrived so far; its size is the offset to continue from
```

- The runner deletes the file once the op that read it succeeded. A file nothing has used for 24 hours goes too.
- Two channels may send the same file at once, for example a retry while the runner has not noticed the end of the first. Neither damages the other.
- The desktop builds its private bundles with a fixed commit date, so an upload that was cut off has the same name on the next turn and continues.

### Project

1. The desktop asks what the runner lacks (`git.mirrorHas`).
2. If the project's origin is on GitHub, it finds the newest missing commits it knows to be pushed and has the runner fetch those (`repo.fetch`).
3. It asks again, and uploads only what is still missing. With pushed work that is nothing.

If the fetch fails, step 3 uploads everything that is missing. Above 5 MB the session's transcript says so, with the reason, and says when an upload was cut off and continues. The local runner skips step 2: its link is this computer.

A runner session that a local agent spawns in a GitHub project must start from a pushed commit, so step 3 stays empty (`assertCheckoutPushed` in `runnerChildStart.ts`). Sessions started by hand are never refused, nor are children of runner sessions.

`repo.fetch` accepts only `https://github.com/<owner>/<repo>.git` and full commit ids. The GitHub token exists only in the environment of that one helper container: never on a command line, in git config or in a log. It is the only transfer that gets an environment, and its helper is the only one with a network.

### Claude config

The desktop commits the config on top of what that runner last confirmed. A runner that lacks that commit exits with `MISSING_BASE_EXIT`, and gets one commit with everything. A second session on the same runner uploads nothing. Files are stored byte for byte: `.gitignore` and `.gitattributes` inside the config are content, not instructions.

The runner's store outlives the sessions. No session host mounts its volume, and something removed from the config is gone from it after the next copy.

### Conversation

After the runner freed a session and the desktop confirmed its save, the desktop's copy is the only one. So:
- A copy adds a commit. Nothing is overwritten. One that does not build on the previous version leaves that version reachable under `refs/kept/`.
- A copy counts only after git has checked every file. An incomplete one changes nothing, and the runner keeps the save.
- A session whose conversation is stored as a tar (`projects.tar`) is restored from it, and later copies build on it. The tar is never deleted while its session exists.

After a copy the desktop also writes the session's logs (subagents' logs and tool results included, project memory not) as plain files to `~/.claude/projects/-workspaces-project/`, where tools that read Claude Code's logs find them, and counts the session's tokens from them. Only logs that changed are written. These files are copies that nothing restores from, so Claude Code's own cleanup may delete them. A runner can only write into folders whose name starts with `-workspaces`, never into those of the desktop's own projects.

## What is kept where

| Content | On the device | On the runner | Kept on the runner |
| --- | --- | --- | --- |
| Project | The user's repository | One store per project, volume `nim-mirrors` | Everything it received |
| Claude config | One private repository, a ref per runner | One store per device, volume `nim-config` | Only the newest version |
| Conversation | One private repository per session | In the session host, next to the session | The desktop's version and the newest |
| Saves | The part of a fetch that arrived, until it is imported | `<DATA_DIR>/saves` | The newest per session, until the desktop has it |
| Uploads | A temporary file | `<DATA_DIR>/blobs` | Until used, at most 24 hours unused |

A sender builds its new commit on top of the commit the receiver has, because git finds small differences only between related commits. Trimming to the newest version keeps a store from growing with every turn.

## Failing and continuing

- **All or nothing.** Stores are written with `fetch.unpackLimit=1`: git writes one pack that appears only when complete, so a commit that is there has all its files.
- **`save.fetch` and `blob.put` continue by offset** (`resume.ts`). A dropped channel ends them on the runner, and the desktop opens them again from the byte the receiver has. They go on as long as bytes arrive. After 5 attempts in a row in which nothing moved, the desktop gives up for now. What arrived is kept, also across an app restart.
- **The other ops are short or do not use the device's link.** They run on when the channel drops, and the desktop reattaches to them. If that fails, the op is run once more.
- **Nothing is stopped for being slow, only for standing still.** The limit is 2 minutes without any progress for `repo.fetch` and `save.fetch`, and 10 minutes for the others, because installing dependencies is silent.
- **A save that was replaced** while the desktop wanted it answers `MISSING_SAVE_EXIT`. The desktop reads the session's state again and fetches the newer one, which contains the older one's work.
- **A file whose hash is wrong** is thrown away and sent again from the start (`BAD_BLOB_EXIT` for an upload).
- **Stopping** a transfer removes its helper container by name. A signal to the local docker command is not enough: the container ignores it and would block the project's next transfer.
- **One write per store at a time.** A waiting transfer says so in its output.

| Exit code | Name | Meaning |
| --- | --- | --- |
| 3 | `MISSING_BASE_EXIT` | The runner lacks the commit the bundle builds on: send everything |
| 4 | `MISSING_SAVE_EXIT` | The runner does not have that save, because a newer one replaced it or it was copied: read the session's state again |
| 5 | `BAD_BLOB_EXIT` | The uploaded file does not have its hash: send it again from 0 |
| 75 | `SESSION_STOPPED_EXIT` | The session's VM stopped during `config.apply`: ensure the session and apply again |

## Sharing the link

A long transfer must not hold up a session that is working. The runner reads a file it sends only as fast as the connection takes it, so live output and pings are not stuck behind it, and the desktop waits in the same way before it sends more. The bytes of a transfer count as a sign of life, so a slow link that is busy is not taken for a dead one.

## Compression

Bundles are compressed already, so `save.fetch` and `blob.put` are sent as they are. Everything else (live output, tool calls) is compressed by the control server's WebSocket (`permessage-deflate`), on desktop connections only.

## Versions

The control server, the runner and the desktop must speak the same `PROTOCOL_VERSION` (5). There are no fallbacks for another version. See README, "Protocol version", for what each does when it meets one, and SETUP.md, "Upgrading", for the order to update them in.

## Budget

`packages/electron/src/main/services/runner/transfer/__tests__/transfer.test.ts` runs the real desktop code, control server and daemon, with a stand-in for docker, and counts the bytes on the socket in both directions. Its project has 1000 KB of pushed history, and its config is 400 KB of text that compresses to half.

| Moment | Limit |
| --- | --- |
| First session ever on a runner, commits pushed | 300 KB, nearly all of it the config |
| New session on a known runner, 500 KB of new commits pushed, config unchanged | 100 KB |
| End of a turn that added 200 KB of conversation text and a 50 KB file | 200 KB |
| Follow-up turn with nothing changed, start and end | 20 KB each |
| Start of a turn after one small config file changed | 70 KB |
| Upload of 6000 KB cut off after a third | 8500 KB in all |
| Fetch of a save cut off after a third | 1.5 times the save in all |

To see what a real transfer cost, look for its line in the desktop's log: every transfer writes one with its bytes. The control server logs the bytes of every channel, live output included.
