// Wire contract between the desktop client, the control server and runner daemons.
// See packages/runner/README.md for the behavioral rules; this file is the
// shape of every message. Text WebSocket frames carry exactly one of these as
// JSON; binary frames carry process bytes (see frames.ts).

export const PROTOCOL_VERSION = 4;

/** Stream tag inside a binary data frame. */
export const STREAM_STDIN = 0;
export const STREAM_STDOUT = 1;
export const STREAM_STDERR = 2;
export type StreamTag = typeof STREAM_STDIN | typeof STREAM_STDOUT | typeof STREAM_STDERR;

export type PeerRole = 'client' | 'runner';

/** A runner as the control server reports it to clients. */
export interface RunnerInfo {
  runnerId: string;
  name: string;
  online: boolean;
  /** ISO time of the last hello or disconnect. */
  lastSeenAt: string;
  /** Free-form capacity hints from the runner (cpu count, memory, running sessions). */
  capacity?: Record<string, number>;
  daemonVersion?: string;
}

/** A live process on a runner. Survives client detach and control server disconnects. */
export interface ProcessInfo {
  processId: string;
  sessionId: string;
  /** True while a client channel is attached. */
  attached: boolean;
  startedAt: string;
}

/**
 * What an `opened` replays before live output. Offsets count stdout bytes from
 * the process's start. replayFromOffset === the requested resumeFromOffset means
 * an exact continuation (it may start mid-line). gap: true means bytes between
 * the request and replayFromOffset were evicted; the replay then starts on a
 * line boundary and the client must drop any partial line it holds.
 */
export interface ReplayInfo {
  replayFromOffset: number;
  replayedBytes: number;
  gap: boolean;
}

// ---------- RPC (client -> control server -> runner -> control server -> client) ----------

/**
 * Workspace source for a session (rev 3). The runner keeps one bare mirror per
 * repoId, fed by `git.push` channels; it never holds git credentials.
 */
export interface SessionRepoSpec {
  /** The repository's root commit sha: a clone-independent identity. */
  repoId: string;
  /** Commit the session branch starts from (the parent's HEAD for a child session). */
  baseSha: string;
  /** Session branch name inside the workspace, e.g. runner/<slug>. Created at baseSha if absent from the mirror. */
  branch: string;
  /** Rebuild only: restore this checkpoint's tree into the worktree without moving HEAD. */
  checkpointSha?: string;
  /**
   * Rev 4: content hash of the dev-container config at baseSha, computed by the
   * desktop (`dc2:<tree sha of .devcontainer/>`, `dcj2:<blob sha of
   * .devcontainer.json>`, or `default2`; the digit is the runner's dev container
   * layout, so a new layout gets new bases). Keys the control server's environments.
   */
  envKey?: string;
  /** The session VM size the repo asks for (see SessionResources); the runner caps it. */
  resources?: SessionResources;
}

/**
 * The session VM size a repo asks for in devcontainer.json `hostRequirements`
 * (`cpus`, and `memory` converted to MiB), read by the desktop at the session's
 * commit. Absent fields mean the runner's default; the runner caps both at its maximum.
 */
export interface SessionResources {
  cpus?: number;
  memoryMb?: number;
}

/** The well-formed part of a SessionResources from the wire: positive finite numbers only; undefined when nothing is left. */
export function validResources(raw: unknown): SessionResources | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const out: SessionResources = {};
  if (positive(r.cpus)) out.cpus = r.cpus;
  if (positive(r.memoryMb)) out.memoryMb = r.memoryMb;
  return out.cpus === undefined && out.memoryMb === undefined ? undefined : out;
}

/**
 * Rev 4: what the session host's setup script needs, built by the control
 * server. Opaque to the daemon, which only adds its host facts before passing
 * it to `nim-session-setup` inside the session host.
 */
export interface SessionSetupSpec {
  /** Workspace source; omitted means an empty workspace. */
  repo?: Pick<SessionRepoSpec, 'repoId' | 'baseSha' | 'branch' | 'checkpointSha'>;
  /** Dev container image when the workspace has no devcontainer definition. */
  defaultImage?: string;
  /** Dockerfile text to build `defaultImage` from when it is missing. */
  defaultDockerfile?: string;
}

export interface SessionCreateParams {
  sessionId: string;
  /** Rev 4: passed to the session host's setup script (see SessionSetupSpec). */
  setup?: SessionSetupSpec;
  /**
   * Rev 4: clone missing disks from this base (copy-on-write). A new session
   * clones both; a slim one clones only its docker disk. The workspace of a
   * session cloned just now is retargeted to setup.repo.
   */
  fromBase?: string;
  /**
   * The session VM size the repo asks for, applied (capped at the runner's
   * maximum, default where absent) when the session host is created under Kata.
   * A host that already exists keeps the size it was created with.
   */
  resources?: SessionResources;
}
export interface SessionInfo {
  sessionId: string;
  containerId: string;
  /** Working directory inside the container: /workspaces/project (rev 4), /workspaces/<sessionId> before. */
  workspaceDir: string;
  state: 'starting' | 'running' | 'stopped';
  processes: ProcessInfo[];
  /**
   * session.create only: this call created the workspace volume (nothing of the
   * session was on the runner before). The control server derives
   * `session.ensure`'s `rebuilt` from it.
   */
  freshWorkspace?: boolean;
  /** Rev 4, session.create only: the base this call cloned disks from. */
  fromBase?: string;
  /**
   * session.create only, optional (older daemons omit it): milliseconds per phase
   * of this call, e.g. host_image_build, disk_clone or disk_create, host_start
   * (until the session host's dockerd answers), setup, and the setup script's own
   * phases as setup.clone, setup.retarget, setup.devcontainer_up,
   * setup.default_container, setup.prepare. Only phases that ran are present.
   */
  timings?: Record<string, number>;
}

/** Rev 4: a prebuilt environment snapshot on a runner; the id is opaque to the daemon. */
export interface RunnerBaseInfo {
  baseId: string;
  createdAt: string;
  /** Exclusive bytes (not shared with sessions cloned from it). */
  bytes: number;
}

/** Methods a runner daemon executes. The daemon reports; the control server decides. */
export interface RunnerRpcMethods {
  /** Idempotent: an existing session is returned, restarted if its VM was stopped. */
  'session.create': { params: SessionCreateParams; result: SessionInfo };
  'session.get': { params: { sessionId: string }; result: SessionInfo | null };
  'session.list': { params: Record<string, never>; result: SessionInfo[] };
  /** Kill processes and remove the VM; volumes kept. */
  'session.destroy': { params: { sessionId: string }; result: { destroyed: boolean } };
  /** Stop the VM, keep all volumes. */
  'session.stop': { params: { sessionId: string }; result: { stopped: boolean } };
  /** VM must be stopped. Remove the docker disk only (images, dev container); workspace and home survive. */
  'session.slim': { params: { sessionId: string }; result: { freedBytes: number } };
  /** Remove the VM, both disks and the session's volumes (rev 3 volumes too). */
  'session.purge': { params: { sessionId: string }; result: { freedBytes: number } };
  /**
   * Rev 4: host stopped and clean, no live process. Copy-on-write snapshot of the
   * session's disks as base baseId (same id rule as sessions). bytes: allocated
   * bytes of the base, shared with the session at that moment.
   */
  'base.snapshot': { params: { sessionId: string; baseId: string }; result: { bytes: number } };
  /** Rev 4: drop a base (idempotent; 0 when absent). Sessions cloned from it are independent and unaffected. */
  'base.delete': { params: { baseId: string }; result: { freedBytes: number } };
  /** Which of these commits the runner's mirror for repoId lacks. */
  'git.mirrorHas': { params: { repoId: string; shas: string[] }; result: { missing: string[] } };
  /** Kill one process (SIGTERM, then SIGKILL after graceMs). */
  'process.kill': { params: { processId: string; signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number }; result: { killed: boolean } };
  /** TCP ports listening in the session's dev container (README "Ports"). `not_found` unless the session's VM is running. */
  'session.ports': { params: { sessionId: string }; result: { ports: ListeningPort[] } };
}

/** A LISTEN socket in a session's dev container. */
export interface ListeningPort {
  port: number;
  /** The bound address as the kernel reports it: `127.0.0.1`, `::1`, `0.0.0.0`, `::`, or another address. */
  address: string;
  /** Short name of the process holding the socket (program and first argument, by basename, e.g. `node vite`), when found. */
  process?: string;
}
export type RunnerRpcMethod = keyof RunnerRpcMethods;

// ---------- Control server state (rev 3; persisted in the control server's SQLite) ----------

/**
 * running: VM up. stopped: VM down, all volumes kept. slim: VM down, docker
 * volume dropped. evicted: all volumes dropped by the budget policy; rebuildable
 * from the desktop's kit. purged: dropped on request (archive/delete). failed:
 * last lifecycle step errored (see lastError).
 */
export type ControlSessionState = 'creating' | 'running' | 'stopped' | 'slim' | 'evicted' | 'purged' | 'failed';

export interface ControlSessionRecord {
  sessionId: string;
  runnerId: string;
  state: ControlSessionState;
  repoId?: string;
  baseSha?: string;
  branch?: string;
  createdAt: string;
  /** Last channel open, byte traffic or exit seen by the control server. */
  lastActiveAt: string;
  stoppedAt?: string;
  slimmedAt?: string;
  evictedAt?: string;
  purgedAt?: string;
  /** The desktop's latest confirmed kit; evictable only when kitConfirmedAt >= lastActiveAt. */
  kitSeq?: number;
  kitConfirmedAt?: string;
  checkpointSha?: string;
  bytes: { ws: number; home: number; docker: number };
  /** Live processes on the runner (from the last inventory). */
  processes: number;
  lastError?: string;
  /** Rev 4: the environment (`SessionRepoSpec.envKey`) of the last session.ensure that gave one. */
  envKey?: string;
  /** Rev 4: the base the session's disks were last cloned from. */
  baseId?: string;
}

export interface ControlRunnerRecord extends RunnerInfo {
  disk?: { total: number; free: number };
  /** Bytes used for sessions and bases: the disk store's used bytes plus home volumes (rev 4), or all nim-* volumes (rev 3 runners). */
  nimBytes: number;
  budgetBytes: number;
  /** Rev 4: the runner's disk store (statfs); reflink false means no bases there. */
  store?: { total: number; free: number; used: number; reflink: boolean };
}

/** Rev 4: an environment the control server knows: a repo and its dev-container config. */
export interface ControlEnvironmentRecord {
  repoId: string;
  envKey: string;
  /** Latest commit seen with this config; prebuilds build from it. */
  lastCommit: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** The session VM size the environment's devcontainer.json asks for; its prebuilds get it. */
  resources?: SessionResources;
}

export type ControlBaseState = 'building' | 'ready' | 'failed' | 'deleted';

/** Rev 4: a prebuilt base of an environment on one runner. */
export interface ControlBaseRecord {
  baseId: string;
  runnerId: string;
  repoId: string;
  envKey: string;
  /** Commit the base was built from. */
  commit: string;
  state: ControlBaseState;
  createdAt: string;
  readyAt?: string;
  /** Last session.ensure that cloned a session's disks from this base. */
  lastUsedAt?: string;
  /** Sessions cloned from it so far. */
  useCount: number;
  /** Allocated bytes of the base as snapshotted: the size of the environment. */
  bytes: number;
  /** Bytes only the base holds (from the runner's inventory): what deleting it frees. Near 0 while sessions share it. */
  exclusiveBytes: number;
  lastError?: string;
  /** When the build failed; a failed environment is retried for a new commit, or an hour after this. */
  failedAt?: string;
  deletedAt?: string;
}

export interface ControlEvent {
  id: number;
  at: string;
  runnerId?: string;
  sessionId?: string;
  /** e.g. session.created, session.stopped, session.slimmed, session.evicted, session.purged, kit.confirmed, admission.refused, runner.online, runner.offline. */
  kind: string;
  detail?: Record<string, unknown>;
}

/** Operations the control server records with their duration and outcome (SQLite `operations`). */
export type ControlOperationKind =
  | 'session.start'
  | 'session.stop'
  | 'session.slim'
  | 'session.evict'
  | 'session.purge'
  | 'base.build'
  | 'base.delete';

/** refused: admission (runner_full); timeout: the runner did not answer in time (it may still finish). */
export type ControlOperationOutcome = 'ok' | 'failed' | 'refused' | 'timeout';

/**
 * How a session.start got its VM. existing: it was already running. stopped:
 * its stopped VM was started. slim: its docker disk was made again (from a base
 * if there was one). retry: a session whose last create failed or timed out but
 * left disks. rebuilt: a session that had existed came back with fresh disks
 * (evicted, purged or lost). base: a new session cloned from a ready base. cold:
 * a new session that waited for a prebuild which did not become ready. fresh: a
 * new session with empty disks and no wait.
 */
export type ControlStartSource = 'existing' | 'stopped' | 'slim' | 'retry' | 'rebuilt' | 'base' | 'cold' | 'fresh';

export interface ControlOperationRecord {
  id: number;
  kind: ControlOperationKind;
  runnerId: string;
  sessionId?: string;
  baseId?: string;
  envKey?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  outcome: ControlOperationOutcome;
  /** session.start only. */
  source?: ControlStartSource;
  /** Why the step ran: the policy's reason, the desktop's purge reason, `orphan`, `builder_cleanup`. */
  reason?: string;
  /** Milliseconds per phase (control server phases plus the runner's `timings`). */
  phases?: Record<string, number>;
  /** Bytes freed (stop 0, slim, evict, purge, base.delete) or the base's size (base.build). */
  bytes?: number;
  /** `<code>: <message>`, truncated. */
  error?: string;
}

/** One row of GET /v1/state/operations/summary. Percentiles are over outcomes other than refused. */
export interface ControlOperationSummaryRow {
  kind: ControlOperationKind;
  /** session.start rows are split by source; null for every other kind. */
  source: ControlStartSource | null;
  count: number;
  ok: number;
  /** failed plus timeout. */
  failures: number;
  refused: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/** Methods the control server answers itself (desktop -> control), never forwarded. */
export interface ControlRpcMethods {
  'state.runners': { params: Record<string, never>; result: ControlRunnerRecord[] };
  'state.sessions': { params: { runnerId?: string; state?: ControlSessionState }; result: ControlSessionRecord[] };
  'state.events': { params: { sessionId?: string; limit?: number }; result: ControlEvent[] };
  /**
   * Bring a session's VM up on runnerId: creates it (admission applies), restarts a
   * stopped/slim one, and reports `rebuilt: true` when the session was evicted or
   * purged and came back with fresh volumes (the desktop must then kit.import).
   * Rev 4: with `repo.envKey`, a new session is cloned from the runner's ready base
   * for that environment (waiting for a prebuild in progress, or starting one), and
   * a slim one gets its docker disk from it. `image` becomes `setup.defaultImage`.
   * Session ids starting with `pb-` are reserved for prebuilds.
   */
  'session.ensure': {
    params: { sessionId: string; runnerId: string; repo?: SessionRepoSpec; image?: string };
    result: { session: SessionInfo; record: ControlSessionRecord; rebuilt: boolean };
  };
  /**
   * Rev 4: the desktop saw this dev-container config (e.g. a runner was picked
   * for a new session). Registers the environment and starts a prebuild on the
   * runner when it has no building or ready base for it (a failed one is retried
   * for another commit, or an hour after it failed), if the runner is online and
   * its store has reflink. Returns the base in effect, or null. The mirror must
   * already hold `commit`. `resources` (the config's hostRequirements) is stored
   * on the environment and sizes its prebuilds; an observe without it keeps the stored one.
   */
  'env.observe': {
    params: { runnerId: string; repoId: string; envKey: string; commit: string; resources?: SessionResources };
    result: { base: ControlBaseRecord | null };
  };
  'state.environments': { params: { repoId?: string }; result: ControlEnvironmentRecord[] };
  'state.bases': { params: { runnerId?: string; includeDeleted?: boolean }; result: ControlBaseRecord[] };
  /** The desktop holds the kit for everything up to now; the session becomes evictable. */
  'session.kitConfirmed': { params: { sessionId: string; kitSeq: number; checkpointSha?: string }; result: { record: ControlSessionRecord } };
  /** Archive/delete in Nimbalyst: purge now. */
  'session.purge': { params: { sessionId: string; reason: string }; result: { record: ControlSessionRecord } };
}
export type ControlRpcMethod = keyof ControlRpcMethods;

export interface RpcError {
  /** runner_full: admission refused; message names bytes used, budget and unconfirmed sessions. */
  code: 'not_found' | 'runner_offline' | 'runner_full' | 'unauthorized' | 'bad_request' | 'timeout' | 'internal';
  message: string;
}

/**
 * What a channel runs (rev 3). claude: the CLI (default). kit.export: stdout is a
 * tar of ~/.claude/projects/<cwd-key>/. kit.import: stdin is that tar, extracted
 * into the session's home volume (send before the CLI starts). git.push: stdin is
 * a git bundle fetched into the mirror for opArgs.repoId. git.export: writes the
 * checkpoint ref refs/nimbalyst/checkpoints/<sessionId> (temp index, add -A,
 * write-tree, commit-tree on HEAD; HEAD and branch untouched), then stdout is a
 * bundle of the session branch plus that ref excluding opArgs.since. Non-claude
 * ops report success through `exit` code 0. port.forward: stdin and stdout carry
 * the port mux (src/protocol/portMux.ts) to loopback ports in the session's dev
 * container; it runs until the client ends stdin and is killed on detach.
 */
export type ChannelOp = 'claude' | 'kit.export' | 'kit.import' | 'git.push' | 'git.export' | 'port.forward';
export interface ChannelOpArgs {
  repoId?: string;
  /** git.export: commits the desktop already has. */
  since?: string[];
}

// ---------- Client <-> control server ----------

export type ClientToControl =
  | { type: 'list_runners'; id: string }
  | { type: 'rpc'; id: string; runnerId: string; method: RunnerRpcMethod; params: unknown }
  /** Answered by the control server itself with rpc_result (rev 3). */
  | { type: 'control_rpc'; id: string; method: ControlRpcMethod; params: unknown }
  /**
   * Open a byte channel to a process. Without attachProcessId the runner spawns
   * `claude <args>` inside the session's container; with it the runner attaches
   * the channel to that existing process and replays stdout buffered while
   * detached.
   */
  | {
      type: 'open';
      id: string;
      runnerId: string;
      sessionId: string;
      /** Default 'claude'. Other ops ignore args/env/attach and end with `exit`. */
      op?: ChannelOp;
      opArgs?: ChannelOpArgs;
      args: string[];
      /** Explicit environment for the process; nothing is inherited from the runner. */
      env: Record<string, string>;
      cwd?: string;
      attachProcessId?: string;
      /**
       * With attachProcessId: the number of stdout bytes this client already
       * received from the process. The runner resends from exactly this offset when
       * it still retains it. Omitted: replay what was produced while detached.
       */
      resumeFromOffset?: number;
    }
  /** Normal end of session: close the process's stdin. Not the same as a disconnect. */
  | { type: 'eof'; channelId: number }
  /** Release the channel but keep the process running (and buffering). */
  | { type: 'detach'; channelId: number };

export type ControlToClient =
  | { type: 'welcome'; protocolVersion: number; role: 'client' }
  | { type: 'runners'; id: string; runners: RunnerInfo[] }
  | { type: 'rpc_result'; id: string; ok: true; result: unknown }
  | { type: 'rpc_result'; id: string; ok: false; error: RpcError }
  | ({ type: 'opened'; id: string; channelId: number; processId: string } & ReplayInfo)
  | { type: 'open_failed'; id: string; error: RpcError }
  | { type: 'exit'; channelId: number; processId: string; code: number | null; signal: string | null }
  /** The channel is gone; the process may still be alive (reattach by processId). */
  | { type: 'detached'; channelId: number; processId: string; reason: 'runner_offline' | 'replaced' | 'requested' }
  | { type: 'runner_status'; runner: RunnerInfo };

// ---------- Runner <-> control server ----------

export interface RunnerInventorySession {
  sessionId: string;
  hostState: 'running' | 'stopped' | 'absent';
  /**
   * Bytes. Rev 4: ws and docker are the exclusive bytes of the session's disks,
   * home the nim-home volume; a rev 3 session is absent with zeros. Rev 3: volume sizes.
   */
  bytes: { ws: number; home: number; docker: number };
  processes: number;
}

export type RunnerToControl =
  | { type: 'hello'; name: string; daemonVersion: string; capacity?: Record<string, number>; processes: ProcessInfo[] }
  /** On connect, every 60 s, and after any lifecycle change (rev 3). Rev 4 adds the disk store and its bases. */
  | {
      type: 'inventory';
      disk: { total: number; free: number };
      sessions: RunnerInventorySession[];
      store?: { total: number; free: number; used: number; reflink: boolean };
      bases?: RunnerBaseInfo[];
    }
  | { type: 'event'; sessionId?: string; kind: string; detail?: Record<string, unknown> }
  | { type: 'rpc_result'; id: string; ok: true; result: unknown }
  | { type: 'rpc_result'; id: string; ok: false; error: RpcError }
  | ({ type: 'opened'; channelId: number; processId: string } & ReplayInfo)
  | { type: 'open_failed'; channelId: number; error: RpcError }
  | { type: 'exit'; channelId: number | null; processId: string; code: number | null; signal: string | null };

export type ControlToRunner =
  | { type: 'welcome'; protocolVersion: number; role: 'runner'; runnerId: string }
  | { type: 'rpc'; id: string; method: RunnerRpcMethod; params: unknown }
  | {
      type: 'open';
      channelId: number;
      sessionId: string;
      op?: ChannelOp;
      opArgs?: ChannelOpArgs;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      attachProcessId?: string;
      resumeFromOffset?: number;
    }
  | { type: 'eof'; channelId: number }
  /** Client went away or detached: keep the process, buffer its stdout. */
  | { type: 'detach'; channelId: number };
