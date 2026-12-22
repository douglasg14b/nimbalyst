# The transfer system

Everything that moves between the device that starts sessions and a runner goes through this system: the project's commits, the user's Claude config, and the session's conversation.

**Goal: as few bytes as possible on the device's link.** The device may be on a slow connection. The runner is on a fast one.

**The one rule:** both sides keep what they already have, and only the difference is sent. Everything travels as git commits, so git works out the difference, and content is always asked for by exact commit id. An id always means the same content, so nothing can be out of date, and a store that is lost is simply filled again.

## Where it lives

| Where | What it owns |
| --- | --- |
| [protocol/transfer.ts](../src/protocol/transfer.ts) | The contract: the table of transfers and their properties, `TRANSFER_VERSION`, exit codes. The op lists of the control server and the daemon are derived from it. |
| `packages/electron/src/main/services/runner/transfer/` | The desktop's side. `RunnerTransfer` in `index.ts` is the only thing the rest of the app uses. |
| [daemon/transfer/](../src/daemon/transfer/) | The runner's side. `store.ts` is the only code that writes to the `nim-mirrors` and `nim-config` volumes. |

`RunnerService` decides when something moves. The transfer system decides how. Hook checks and dependency installs belong to the Claude config subsystem ([CLAUDE_CONFIG.md](CLAUDE_CONFIG.md)); a config transfer ends by running them.

Outside these folders:
- `nim-session-setup.mjs` clones the workspace from the mounted project store. It cannot import the daemon's code, so the path `/mirrors/<repoId>.git` is its contract.
- Session hosts mount the project store read-only.
- `port.forward` is a live connection, not a transfer, and stays with the ports.

## What is kept where

| Content | On the device | On the runner | Kept on the runner |
| --- | --- | --- | --- |
| Project | The user's repository | One store per project, volume `nim-mirrors` | Everything it received |
| Claude config | One private repository, a ref per runner | One store per device, volume `nim-config` | Only the newest version |
| Conversation | One private repository per session | In the session's home volume, next to the conversation | Only the newest version |

A sender builds its new commit on top of the commit the receiver has, because git finds small differences only between related commits. Trimming to the newest version keeps a store from growing with every turn.

## The transfers

| Op | Direction | What it does |
| --- | --- | --- |
| `repo.fetch` | GitHub to runner | The runner fetches commits by id from GitHub into the project's store |
| `git.push` | Up | A bundle into the project's store |
| `git.export` | Down | The session branch and the checkpoint of its uncommitted files |
| `config.apply` | Up | The Claude config, into the store and then into the session |
| `conversation.save` | Down | The new part of the conversation |
| `conversation.restore` | Up | The conversation, into a session the runner rebuilt |
| `kit.export`, `kit.import`, `config.import` | Both | Whole tars, for a runner, control server or desktop from before `TRANSFER_VERSION` 1 |

### Project

1. The desktop asks what the runner lacks (`git.mirrorHas`).
2. If the project's origin is on GitHub, it finds the newest missing commits it knows to be pushed and has the runner fetch those (`repo.fetch`).
3. It asks again, and uploads only what is still missing. With pushed work that is nothing.

If the fetch fails, step 3 uploads everything that is missing. Above 5 MB the session's transcript says so, with the reason. The local runner skips step 2: its link is this computer.

A runner session that a local agent spawns in a GitHub project must start from a pushed commit, so step 3 stays empty (`assertCheckoutPushed` in `runnerChildStart.ts`). Sessions started by hand are never refused, nor are children of runner sessions.

After a turn, `git.export` leaves out the commits the desktop has and the files of the previous checkpoint. The same bundle goes into the runner's own store on its way out, so the desktop does not send an agent's commits back before the next turn. It is skipped while another transfer of the project runs, because a turn must not wait for someone's long upload.

`repo.fetch` accepts only `https://github.com/<owner>/<repo>.git` and full commit ids. The GitHub token exists only in the environment of that one helper container: never on a command line, in git config or in a log. It is the only transfer that gets an environment, and its helper is the only one with a network.

### Claude config

The desktop commits the config on top of what that runner last confirmed. A runner that no longer has that commit exits with `MISSING_BASE_EXIT`, and gets one commit with everything. A second session on the same runner sends nothing. Files are stored byte for byte: `.gitignore` and `.gitattributes` inside the config are content, not instructions.

The runner's store outlives the sessions. No session host mounts its volume, and something removed from the config is gone from it after the next copy.

### Conversation

After the runner evicts a session, the desktop's copy is the only one. So:
- A save adds a commit. Nothing is overwritten. A save that does not build on the previous one leaves that one reachable under `refs/kept/`.
- A save counts only after git has checked every file. An incomplete one changes nothing, and the runner is not told it may drop the session.
- Conversations saved as tars before this are still restored from the tar, and the tar is never deleted while its session exists.

## Failing and retrying

- **All or nothing.** Stores are written with `fetch.unpackLimit=1`: git writes one pack that appears only when complete, so a commit that is there has all its files.
- **A transfer may take as long as it needs, but fails when nothing moves.** The limit is 2 minutes for `repo.fetch`, which reports git's progress all along, and 10 minutes for the others: installing dependencies is silent, and the last megabyte of an upload counts as sent once it is queued on the desktop, long before a slow link has carried it.
- **One retry** when the channel is lost. Input cannot be resumed, so it is sent again from the start.
- **Stopping** a transfer removes its helper container by name. A signal to the local docker command is not enough: the container ignores it and would block the project's next transfer.
- **One write per store at a time.** A waiting transfer says so in its output.

## Compression

Bundles are already compressed. Everything else (live output, tool calls, tars) is compressed by the control server's WebSocket (`permessage-deflate`), on desktop connections only.

## Versions

A runner's hello carries `transferVersion`, and the control server passes it on in `list_runners`. The desktop falls back to the tar transfers and to uploads when it is missing, so the three can be updated in any order. All three are needed for the savings.

## Budget

`packages/electron/src/main/services/runner/transfer/__tests__/transfer.test.ts` runs the real desktop code, control server and daemon, with a stand-in for docker, and counts the bytes on the socket in both directions.

| Moment | Limit |
| --- | --- |
| New session on a known runner, commits pushed, config unchanged | 100 KB |
| Follow-up turn with nothing changed, start and end | 20 KB each |
| One small config file changed | 50 KB more |
| End of a turn | The new part of the conversation and the commits, compressed |

To see what a real transfer cost, look for its line in the desktop's log: every transfer writes one with its bytes. The control server logs the bytes of every channel, live output included.
