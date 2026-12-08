# Runner Port Forwarding

A dev server, API or prototype that an agent starts inside a runner session's dev container can be opened on the user's computer at `http://localhost:<port>/`. This works the way `kubectl port-forward` or VS Code's port forwarding does. The page works fully in the browser, including hot reload over WebSockets.

The design has three rules:
- Nothing new listens on the control server or the runner.
- Nothing is exposed to the network.
- The desktop and the runner still never connect directly.

The bytes travel over the WebSocket connections that already exist and are already authenticated: desktop to control server, and runner to control server.

Protocol reference: [packages/runner/README.md](../packages/runner/README.md), section "Ports".

## What the user sees

- **The runner chip** in a runner session's header is a button that opens a **Ports** popover ([RunnerSessionChip.tsx](../packages/electron/src/renderer/components/AgentMode/RunnerSessionChip.tsx), [RunnerPortsPanel.tsx](../packages/electron/src/renderer/components/Runners/RunnerPortsPanel.tsx)). The popover has:
  - **Forwarded to this computer:** each forward with its local address, the number of open connections, and Open, Copy and Stop buttons.
  - **Listening in the dev container:** each TCP port that is listening, with a short process name (`node vite`) and whether it is bound to localhost only or to all interfaces, plus a "Forward and open" button. While the popover is open, this list refreshes every 3 s.
  - **A port box** for forwarding a port that is not listed yet.
  - **The last problem**, for example a port nobody listens on, or a VM that is not running.
- While forwards exist, the chip shows `:5173`, or `N ports`.
- **Agents** call `forward_port { port }` and get the URL back to give to the user. The tool does not open a browser.

## Who decides what gets tunneled

A port is tunneled only when someone asks for it: the agent calls `forward_port`, or the user clicks Forward or Forward and open, or types a port. Nothing is forwarded automatically, not even a port the repo declares in devcontainer.json `forwardPorts`.

- The Ports popover lists listening ports so the user can choose. That listing runs only while the popover is open, and it never opens a tunnel.
- Starting the dev server is up to the agent (a shell command in its turn) or to the repo (devcontainer.json `postStartCommand`). This feature does not start servers.

Decided 2026-12-07: no background port watching and no auto-forwarding. Agents start throwaway servers and test processes all the time, and a tunnel should exist only because the agent or the user asked for it.

## How it works

```mermaid
sequenceDiagram
    participant B as Browser
    participant D as Desktop main process
    participant C as Control server
    participant R as Runner daemon
    participant H as Helper (dev container netns)
    participant V as Dev server

    B->>D: TCP connect localhost:5173
    Note over D: no channel yet: open one
    D->>C: open channel, op "port.forward"
    C->>R: relay (runner's outbound WebSocket)
    R->>H: docker exec + nsenter -n, start node helper
    D->>H: OPEN stream 1, port 5173
    H->>V: connect 127.0.0.1:5173, else [::1]:5173
    H-->>D: OPENED
    B->>D: request bytes
    D->>H: DATA
    H->>V: bytes
    V-->>H: response
    H-->>D: DATA, CREDIT
    D-->>B: response bytes
```

1. **The desktop listens on loopback.**
   - `SessionPortTunnel` binds `127.0.0.1` and `::1` on the same port.
   - The port is the remote port's number when that number is free on both addresses, else one the OS picks. A port another program holds on `::1` alone is not free, because a browser may try `::1` first for `localhost`. This happened during testing: a local node process held `[::1]:5173`.
2. **The first connection opens a channel.**
   - The tunnel asks the control server client for a channel with op `port.forward` for that session.
   - The control server relays it to the session's runner the same way it relays the Claude Code process's stdio. Its only change is that `port.forward` is an allowed channel op.
3. **The runner starts a helper inside the dev container's network.**
   - The daemon runs `docker exec -i <session host> sh -c '... nsenter -t <dev container pid> -n node -e <helper> nim-mux'`.
   - The helper is plain node, run by the session host's own node. So the dev container needs no tools, and existing session hosts need no image change.
   - Because the helper sits in the dev container's network namespace, servers bound to localhost only, such as Vite's default, are reachable.
4. **Many TCP connections share the one channel.**
   - Each browser connection becomes a stream in the port mux on the channel's stdin and stdout.
   - The helper dials only the dev container's loopback: `127.0.0.1:<port>`, then `[::1]:<port>`.
5. **The channel closes when idle and reopens on demand.** See [Lifecycle](#lifecycle).

## The port mux

Frames are `[u8 type][u32 streamId][u32 length][payload]`, in both directions ([portMux.ts](../packages/runner/src/protocol/portMux.ts)).

| Type | Direction | Payload |
| --- | --- | --- |
| `OPEN` (1) | desktop to helper | u16 port |
| `OPENED` (2) | helper to desktop | none |
| `DATA` (3) | both | bytes |
| `CREDIT` (4) | both | u32 bytes |
| `RESET` (5) | both | reason text, for example `port 4999: connect ECONNREFUSED` |
| `FIN` (6) | both | none (half-close) |

- **Flow control.**
  - The channel layer has none of its own, so the mux adds it.
  - Each side sends at most 256 KiB per stream before `CREDIT` comes back.
  - Credit is returned only once the bytes have reached the far socket.
  - So a stalled browser tab makes the relays hold at most one window per stream, and one large download cannot starve the other connections.
- **Half-close:** `FIN` ends one direction while the other keeps flowing, which HTTP and upgraded connections need.
- **Limits:**
  - At most 256 streams per channel.
  - Frames carry at most 64 KiB.
  - A frame that is longer, or malformed, makes the helper exit with code 2, and makes the desktop close the channel.

The desktop side is `PortMux` ([client/portMux.ts](../packages/runner/src/client/portMux.ts)). The runner side is `PORT_HELPER_SCRIPT` ([daemon/ports.ts](../packages/runner/src/daemon/ports.ts)).

## Listing ports

`session.ports { sessionId }` is a runner RPC sent through the control server's `rpc`.

- It returns `{ ports: [{ port, address, process? }] }`: the listening TCP sockets in the dev container's network namespace, sorted by port.
- It reads `/proc/<pid>/net/tcp` and `tcp6` in the session host. The owning process is found by matching the socket inodes against the open fds of every process in that network namespace.
- `process` is a short name: the program and its first argument, by basename. It is never the full command line, which can carry secrets.
- If the session's VM is not running, the RPC answers `not_found`. The panel shows that as "the VM is not running".

## Lifecycle

| Event | What happens |
| --- | --- |
| First connection to a forward | The channel opens (about 150 ms on the sim) |
| No connections and no traffic for 60 s | The desktop closes the channel |
| No traffic at all for 15 min, even with connections open | The desktop closes the channel |
| A connection after an idle close | A new channel opens |
| The channel fails or detaches | Open connections are reset, the problem is shown, and new connections are refused for 2 s; then the next one opens a new channel |
| The desktop disconnects from the control server | The runner kills the helper (the op is killed on detach, like `kit.import` and `git.push`) |
| The user clicks Stop | The listener closes; if it was the session's last forward, the tunnel closes too |
| The session is archived or deleted | All of its forwards stop (`RunnerService.onPurge`) |
| The runner settings change | All forwards stop: a forward must not outlive the connection it was made on |
| The app quits | All forwards stop. They are not restored after a restart. |

While a channel is open:
- It counts as an open channel and a live process. So the session's VM is not idle-stopped and the runner does not auto-update.
- Preview traffic does not touch `lastActiveAt`, so kit confirmation and session eviction are unaffected.

A forward never starts a stopped VM. If the VM idle-stopped, connections fail, and the panel says the VM starts again with the next message.

Known behavior: a browser tab left open on a Vite app keeps the VM running.
- After the 15 min idle close, Vite's client polls to reconnect its HMR socket, which reopens the channel, and then it reloads the page.
- Dev servers that send heartbeats never go idle at all.
- This is the current choice: an open tab counts as in use. The alternatives are recorded under [Open questions](#open-questions).

## Security model

- **No new surface on the servers.** There is no new port, DNS name, certificate or authentication scheme. The forward is a channel on WebSockets the control server already authenticates: the client token for the desktop, the runner token for the runner.
- **Both ends reach only loopback.**
  - On the desktop, the listeners bind only `127.0.0.1` and `::1`.
  - On the runner, the helper dials only the loopback of that session's dev container. The desktop sends a port number, never a host, so the forward cannot reach the runner, its network, or another session.
  - A server bound to all interfaces is reachable through loopback too. So is a port that a Docker-in-Docker `docker run -p` publishes there.
  - A dev container whose `runArgs` put it on the session host's network (`--network=host`) shares that VM's loopback instead. That is still inside the session's own VM.
- **Who can connect locally:** any process on the desktop machine, as with `kubectl port-forward` and VS Code. There is no token per forward, because a browser could not send one.
- **Agents can open forwards without asking.** `forward_port` binds the remote port's number on the user's loopback when it is free, else an OS-picked port. There is no confirmation and no range limit.
- **Process names, never command lines**, in the port list.
- **Malformed input ends the channel.** The helper exits on a malformed or oversized frame. A bad port number, a stream id already in use, or a 257th stream gets a `RESET`.

## Desktop wiring

| Piece | File | Role |
| --- | --- | --- |
| `SessionPortTunnel` | [packages/runner/src/client/portForward.ts](../packages/runner/src/client/portForward.ts) | Local listeners, channel open, close and reopen, idle timers, problem events |
| `PortMux` | [packages/runner/src/client/portMux.ts](../packages/runner/src/client/portMux.ts) | The desktop side of the mux |
| `RunnerPorts` | [packages/electron/src/main/services/runner/runnerPorts.ts](../packages/electron/src/main/services/runner/runnerPorts.ts) | One tunnel per session; resolves a session's runner from its metadata; tracks the last problem per session; publishes snapshots |
| `getRunnerPorts()` | [runnerRegistration.ts](../packages/electron/src/main/services/runner/runnerRegistration.ts) | The singleton; stops forwards on purge and on settings change |
| IPC | [RunnerHandlers.ts](../packages/electron/src/main/ipc/RunnerHandlers.ts) | `runner:ports:list`, `runner:ports:forward { sessionId, port, open? }`, `runner:ports:stop`, `runner:ports:get-forwards`, and the push event `runner:ports` |
| Agent tool | [metaAgentServer.ts](../packages/electron/src/main/mcp/metaAgentServer.ts) | `forward_port` on `nimbalyst-host`; a local session gets an error saying its ports are already local |
| Renderer state | [atoms/runners.ts](../packages/electron/src/renderer/store/atoms/runners.ts), [listeners/runnerListeners.ts](../packages/electron/src/renderer/store/listeners/runnerListeners.ts) | `runnerPortsAtom`, `sessionPortForwardsAtom(id)`, `sessionPortProblemAtom(id)`; the central listener subscribes to `runner:ports` |

## Runner wiring

| Piece | File |
| --- | --- |
| `port.forward` op and `session.ports` RPC types | [protocol/messages.ts](../packages/runner/src/protocol/messages.ts) |
| Op start, `DockerOps.listPorts` | [daemon/ops.ts](../packages/runner/src/daemon/ops.ts) |
| `session.ports` dispatch | [daemon/daemon.ts](../packages/runner/src/daemon/daemon.ts) |
| Helper script, port listing | [daemon/ports.ts](../packages/runner/src/daemon/ports.ts) |
| 64 KiB replay buffer for ops that use stdin | [daemon/processManager.ts](../packages/runner/src/daemon/processManager.ts) |
| `port.forward` allowed on the control server | [control/server.ts](../packages/runner/src/control/server.ts) |

## Why this design

- **Not a reverse proxy.** A proxy would serve `https://<port>--<session>.preview...` the way Coder and Codespaces do.
  - It would let other people open a preview.
  - But browsers cannot send our bearer tokens, so it would need cookies or signed URLs, wildcard DNS and certificates, and Vite `allowedHosts` changes.
  - It is a good fit for a later "share a preview" feature.
- **Not SSH.** Running `ssh2` would need a session host image change and new dependencies.
- **Not one exec per connection.** That measured about 130 ms per connection and had no flow control. One multiplexed channel costs the exec once and then about 5 ms per connection, which is the same shape as kubectl port-forward and DevPod.
- **Nothing off the shelf fits this setup.**
  - The dev container spec only describes ports (`forwardPorts`, `portsAttributes`), and the devcontainer CLI does no forwarding.
  - VS Code, Codespaces and DevPod each build their own over their own transport.

## Agents and dev servers

The `forward_port` description tells agents to start servers so they outlive the turn (`nohup setsid npm run dev > /tmp/dev.log 2>&1 < /dev/null &`) and to wait until the server answers.

- Claude Code 2.1.329 left servers started with `run_in_background`, and with `nohup setsid`, running when its CLI got SIGTERM.
- But a `run_in_background` task keeps the CLI alive after the turn, and the daemon kills a signalled CLI's remaining descendants. Detached servers live until the VM stops.
- There is no change to the system prompt.

## Compatibility and rollout

The desktop, the control server and the runner all need this change.
- An older control server or runner refuses `port.forward` as an unknown op, and `session.ports` as an unknown method.
- The panel and the tool show that error, and nothing else is affected.
- Ship order: runner release and control server redeploy, then the desktop build.

## Testing

- **Unit tests:**
  - [daemon/__tests__/ports.test.ts](../packages/runner/src/daemon/__tests__/ports.test.ts): the real helper over raw frames, covering flow control, half-close, refused and `::1`-only ports, bad and oversized frames, and the `/proc` listing.
  - [client/__tests__/portForward.test.ts](../packages/runner/src/client/__tests__/portForward.test.ts): concurrency, local port choice, idle close and reopen, detach, malformed frames.
  - [runnerPorts.test.ts](../packages/electron/src/main/services/runner/__tests__/runnerPorts.test.ts): the main-process service with the real helper as the far end, and `forward_port` dispatch.
  - [RunnerPortsPanel.test.tsx](../packages/electron/src/renderer/components/Runners/__tests__/RunnerPortsPanel.test.tsx).
- **Sim, with Docker:**
  1. `node packages/runner/sim/up.mjs --ports` starts the Docker project `nim-runner-ports` on port 8789.
  2. `node packages/runner/sim/e2e-ports.mjs` runs the main checks through a real control server and daemon: latency, throughput, 50 parallel connections, server-sent events, an upgraded connection, a stalled reader, a refused port, the idle close, the kill on detach, and that no helper survives a detach.
  3. `node packages/runner/sim/e2e-ports-vite.mjs` runs Vite 7 in headless Chromium through the tunnel. A CSS edit repaints over HMR without a reload, and an `index.html` edit reloads the page.
- **Measured on the sim** (runc, Docker Desktop on Windows):
  - first request 140 to 263 ms, including opening the channel;
  - about 5 ms per new connection (8 ms max);
  - 41 to 66 MiB/s down.
- **Not yet tested:**
  - Kata microVMs, where the `docker exec` cost is paid once per channel.
  - The in-app UI and the `forward_port` tool in a running app.

## Not implemented

- devcontainer.json `portsAttributes` labels and `requireLocalPort`. `forwardPorts` and `onAutoForward` are deliberately not honored: nothing is forwarded automatically (see [Who decides what gets tunneled](#who-decides-what-gets-tunneled)).
- Restoring forwards after an app restart.
- Choosing the local port. `RunnerPorts.forward` accepts `localPort`, but neither the IPC call nor the panel passes one.
- Sharing a preview with other people (see "Not a reverse proxy" above).

## Open questions

- **Should an open preview tab keep the VM running?** Today it does (see [Lifecycle](#lifecycle)). The options are:
  - keep it;
  - do not reopen automatically after an idle close until the user clicks Open or Forward;
  - a hard cap per forward, for example 2 h after it was last opened from the panel or shared by an agent.
- **Should an agent's forward need confirmation?** Alternatives: confirm the first forward per session, or give agent forwards only OS-picked local ports.
