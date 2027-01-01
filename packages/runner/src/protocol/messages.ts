// Wire contract between the desktop client, the control server and runner daemons.
// See packages/runner/README.md for the behavioral rules; this file is the
// shape of every message. Text WebSocket frames carry exactly one of these as
// JSON; binary frames carry process bytes (see frames.ts).
import { TRANSFER_OPS, type TransferOp } from './transfer.ts';

/**
 * 6: the turn host on the runner drives turns, and counts them. The
 * control server starts no session on a runner of another version (`outdated`),
 * and the desktop refuses a control server of another version.
 */
export const PROTOCOL_VERSION = 6;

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
  /** The runner speaks another PROTOCOL_VERSION: no session starts on it until it has updated itself. */
  outdated?: boolean;
  /** The session storage is almost full: the running sessions are paused until there is space. */
  pausedForSpace?: boolean;
  /** Its daemon is ending its work to restart (an update), or has not come back from that yet. Starts wait for it. */
  restarting?: boolean;
}

/** A session's work in one file on the runner's system disk (docs/TRANSFER.md). At most one per session. */
export interface SaveInfo {
  /** SHA-256 of the file, hex. */
  saveId: string;
  /** The turn whose end it holds. */
  turn: number;
  bytes: number;
  /** ISO time it was written. */
  at: string;
}

/**
 * The first line of a save file, as JSON; the two git bundles follow it back to
 * back. A bundle of 0 bytes means the desktop has all of that part already.
 */
export interface SaveManifest {
  version: 1;
  sessionId: string;
  turn: number;
  repoId?: string;
  /** Heads of the session branch and its checkpoint, also when the bundle leaves them out. */
  branch?: string;
  branchSha?: string;
  checkpointSha?: string;
  /** The conversation's commit; absent when there is no conversation. */
  conversationSha?: string;
  workspaceBytes: number;
  conversationBytes: number;
}

/**
 * Where a session's work is. none: Claude never started. working: a Claude
 * process is alive. unsaved: the turn ended and is saved nowhere yet. saved: in a
 * save file on the runner only. copied: on the desktop. Only none, saved and
 * copied may be freed.
 */
export type WorkState = 'none' | 'working' | 'unsaved' | 'saved' | 'copied';

/**
 * A Claude process without a client: its desktop was closed, lost its connection, or never
 * learned that its open succeeded. The control server ends those nobody comes back for
 * (control/policy.ts leftoverReason).
 */
export interface LeftoverProcess {
  processId: string;
  /** How long it has had no client, when this was reported. Its output says nothing: one that waits for an answer writes a heartbeat. */
  unattachedMs: number;
  /** A client wrote to it; one without never got a prompt. */
  hadInput: boolean;
  /** The session went on with another Claude process after this one had lost its client. */
  superseded: boolean;
  /** Its turn ended and no background task of it runs. False when the runner cannot tell. */
  turnOver: boolean;
  /** It asked its client something, such as whether it may use a tool, and got no answer. */
  waiting: boolean;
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
   * .devcontainer.json>`, or `default2`, then `:<runtime key>`, a hash of
   * RUNNER_DEV_CONTAINER_FEATURES; the digit is the runner's dev container layout,
   * so a new layout or a new runtime pin gets new bases). Keys the control server's
   * environments.
   */
  envKey?: string;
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
  /** A prebuild: put this Claude config, with its skill dependencies, into the session, so that its clones share them. */
  config?: PrebuildConfig;
  /** The turn the control server's record is at. The runner counts on from it when it knows of fewer. */
  turn?: number;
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
  /**
   * session.create only, when its setup ran: the runner's Dev Container Features
   * (RUNNER_DEV_CONTAINER_FEATURES) the session's dev container lacks, because it
   * was built without them. Read from the container on every setup, so a clone of a
   * base built that way reports it too. The default environment gets no Features
   * and reports nothing.
   */
  featuresMissing?: string[];
  /** With featuresMissing, when this call's build fell back: why the Features failed to install. */
  featuresFailed?: string;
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
  /**
   * Remove the VM, the disks and the session's volumes. keepSave leaves its save file for the desktop to fetch.
   * evict: only to free space, so the turn host keeps the session, which goes on with its next turn.
   */
  'session.purge': { params: { sessionId: string; keepSave?: boolean; evict?: boolean }; result: { freedBytes: number } };
  /**
   * Save the session's work now, starting its VM if it is stopped. Refused with
   * bad_request while a Claude process is alive. `have`: commits the desktop holds
   * besides those of the last save it confirmed. Returns the existing save when it is of this turn.
   * full: the desktop lost commits it once confirmed. Write a new save that leaves out only `have`.
   */
  'session.save': { params: { sessionId: string; turn: number; have?: string[]; full?: boolean }; result: { save: SaveInfo } };
  /** The desktop holds this save: delete the file and leave its commits out of the next one. */
  'session.saveCopied': { params: { sessionId: string; saveId: string }; result: { dropped: boolean } };
  /** Ends and saves the turn of a hosted session that waits for a person, so that its VM can stop. parked: false when it does not wait any more. */
  'session.park': { params: { sessionId: string }; result: { parked: boolean } };
  /** The largest folders of a session: read now when its VM runs, else as of its last stop. `not_found` when never read. */
  'session.usage': { params: { sessionId: string }; result: SessionUsage };
  /** How many bytes of an uploaded file the runner holds (blob.put sends the rest). */
  'blob.have': { params: { blobId: string }; result: { bytes: number } };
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
  'process.kill': { params: { processId: string; signal?: 'SIGTERM' | 'SIGKILL'; graceMs?: number; /** Only when it has had no client for at least this long (LeftoverProcess.unattachedMs); else killed is false. */ ifUnattachedMs?: number }; result: { killed: boolean } };
  /** TCP ports listening in the session's dev container (README "Ports"). `not_found` unless the session's VM is running. */
  'session.ports': { params: { sessionId: string }; result: { ports: ListeningPort[] } };
  /**
   * Start the runner's own updater now. It installs only a newer release signed with
   * the key pinned on the runner, and by default waits until nothing runs. force: do
   * not wait; the turns that run are ended, saved and reported as interruptedTurn.
   * Answers once the updater was asked; how it went is in the inventory (update).
   * bad_request when this runner has no updater. Later protocol versions must keep
   * this method as it is: it is how an outdated runner is brought up to date.
   */
  'runner.update': { params: { force?: boolean }; result: { started: true } };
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

export interface SessionUsage {
  /** ISO time the sizes were read. */
  at: string;
  /** Largest first, at most 10. path is relative to the workspace, or a name for Docker images, volumes and Claude files. */
  folders: Array<{ part: 'ws' | 'docker' | 'home'; path: string; bytes: number }>;
}

/** What fills the runner's system disk, besides the session storage's own image file. */
export interface SystemUsage {
  /** The session storage's file on this disk; 0 when it is on a device of its own. */
  storeFile: number;
  dockerImages: number;
  /** Docker Hub cache. */
  imageCache: number;
  /** The git mirrors and the Claude config store. */
  projectHistory: number;
  /** Save files and unfinished uploads. */
  saves: number;
  /** Claude files volumes of sessions from before they were a disk in the session storage. */
  sessionHomes: number;
}

/**
 * The memory of a session's VM, from when it started until now or until it ended (Kata runners only).
 * held: what it takes of the runner's memory. used: what its programs use; the rest is mostly
 * files Linux keeps in memory after reading them. used is absent until the VM answered.
 */
export interface SessionMemory {
  /** ISO time the VM started. A session has one run per VM start. */
  since: string;
  /** ISO time of the last reading. */
  at: string;
  readings: number;
  /** The most it may take: the VM's size. */
  limitBytes: number;
  heldBytes: number;
  peakHeldBytes: number;
  avgHeldBytes: number;
  usedBytes?: number;
  peakUsedBytes?: number;
  avgUsedBytes?: number;
}

/** The memory of all session VMs of a runner. */
export interface RunnerMemory {
  /** What session VMs may use together, and what of it is free right now. */
  totalBytes: number;
  freeBytes: number;
  heldBytes: number;
  usedBytes: number;
  /** Set aside for the running VMs: a share of each one's limit, or what it holds when that is more. */
  reservedBytes: number;
  /** What they would hold if every one used its full limit. May be more than totalBytes. */
  limitBytes: number;
}

// ---------- Control server state (rev 3; persisted in the control server's SQLite) ----------

/**
 * running: VM up. stopped: VM down, all volumes kept. slim: VM down, docker
 * volume dropped. evicted: all volumes dropped by the budget policy; rebuildable
 * from the desktop's copy. purged: dropped on request (archive/delete). failed:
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
  /** How many times Claude was started in it. Reattaching does not count. */
  turn: number;
  /** The turn the runner's save file holds, and the file while it is there. */
  savedTurn?: number;
  save?: SaveInfo;
  /** Why the last attempt to save this turn failed. */
  saveError?: string;
  /** The turn the desktop holds, with its checkpoint. */
  copiedTurn?: number;
  checkpointSha?: string;
  /** Computed from the turns and processes; not stored. */
  work: WorkState;
  bytes: { ws: number; home: number; docker: number };
  /** bytes.home is in the session storage (a disk), not on the system disk (a volume). */
  homeInStore?: boolean;
  /** Live processes on the runner (from the last inventory). */
  processes: number;
  lastError?: string;
  /** Rev 4: the environment (`SessionRepoSpec.envKey`) of the last session.ensure that gave one. */
  envKey?: string;
  /** Rev 4: the base the session's disks were last cloned from. */
  baseId?: string;
  /** The user marked the session complete (session.setCompleted): its space is freed soon, and before any other. */
  completed?: boolean;
  /** When it was marked, and its turn then. A later turn means the session is in use again. */
  completedAt?: string;
  completedTurn?: number;
  /**
   * Equal to turn when the last turn was cut off. A restart of the runner's daemon (an update) ended this turn before Claude had
   * finished. The desktop that has the session continues it. A new turn clears it.
   */
  interruptedTurn?: number;
  /** Its VM's memory: of the one that runs, else of its last one. */
  memory?: SessionMemory;
}

/** One VM run of a session, as the control server keeps it for good. */
export interface SessionMemoryRun extends SessionMemory {
  sessionId: string;
  runnerId: string;
  repoId?: string;
  envKey?: string;
  /** False while the VM may still run. */
  ended: boolean;
}

/** What the sessions of one repo needed, per VM size. Percentiles are over VM runs. */
export interface RepoMemory {
  /** Null for sessions without a repo. */
  repoId: string | null;
  limitBytes: number;
  sessions: number;
  runs: number;
  /** Highest use by programs in each run. */
  peakUsed: { p50: number; p95: number; max: number };
  /** Highest share of the runner's memory in each run. */
  peakHeld: { p50: number; p95: number; max: number };
  avgUsedBytes: number;
}

/** What the runner's updater did last, or is doing. */
export interface RunnerUpdateStatus {
  /** waiting: a newer version is ready and is applied once the runner is idle. current: nothing newer to install. */
  state: 'checking' | 'waiting' | 'updating' | 'updated' | 'current' | 'failed';
  /** One sentence for people. */
  message: string;
  /** ISO time. */
  at: string;
  /** The version it is about, when known. */
  version?: string;
}

export interface ControlRunnerRecord extends RunnerInfo {
  disk?: { total: number; free: number };
  /** Bytes used for sessions and bases: the disk store's used bytes plus home volumes (rev 4), or all nim-* volumes (rev 3 runners). */
  nimBytes: number;
  budgetBytes: number;
  /** Rev 4: the runner's disk store (statfs); reflink false means no bases there. */
  store?: { total: number; free: number; used: number; reflink: boolean };
  system?: SystemUsage;
  memory?: RunnerMemory;
  /** Used bytes of the session storage at which cleanup starts, and where it stops. */
  cleanup?: { startBytes: number; stopBytes: number };
  /** Absent when the runner has no updater (the local runner, a source install) or it never ran. */
  update?: RunnerUpdateStatus;
}

/** Rev 4: an environment the control server knows: a repo and its dev-container config. */
export interface ControlEnvironmentRecord {
  repoId: string;
  envKey: string;
  /** Latest commit seen with this config; prebuilds build from it. */
  lastCommit: string;
  firstSeenAt: string;
  lastSeenAt: string;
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
  /**
   * When the build failed; a failed environment is retried for a new commit, or an hour
   * after this. Absent when it had no space or a restart of the runner cut it off: then
   * it is retried at once.
   */
  failedAt?: string;
  deletedAt?: string;
}

export interface ControlEvent {
  id: number;
  at: string;
  runnerId?: string;
  sessionId?: string;
  /** e.g. session.created, session.stopped, session.slimmed, session.evicted, session.purged, session.saved, session.copied, admission.refused, runner.online, runner.offline. */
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
  | 'session.save'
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

/** The desktop's Claude config, already in the runner's config store, for a prebuild to include with its skill dependencies. */
export interface PrebuildConfig {
  storeId: string;
  commit: string;
}

/** Methods the control server answers itself (desktop -> control), never forwarded. */
export interface ControlRpcMethods {
  'state.runners': { params: Record<string, never>; result: ControlRunnerRecord[] };
  'state.sessions': { params: { runnerId?: string; state?: ControlSessionState; sessionId?: string }; result: ControlSessionRecord[] };
  'state.events': { params: { sessionId?: string; limit?: number }; result: ControlEvent[] };
  /**
   * Bring a session's VM up on runnerId: creates it (admission applies), restarts a
   * stopped/slim one, and reports `rebuilt: true` when the session was evicted or
   * purged and came back with fresh volumes (the desktop must then send conversation.restore).
   * While the runner restarts it waits for it to be back.
   * Without memory for the VM it waits in the runner's queue for a while, then fails with
   * `queued`. Asked again with `waitingSince`, the `since` of the `runner.setup.progress`
   * event that said so, the session keeps its place.
   * Rev 4: with `repo.envKey`, a new session is cloned from the runner's ready base
   * for that environment, and a slim one gets its docker disk from it. Both wait for a
   * prebuild in progress, or start one. `image` becomes `setup.defaultImage`.
   * Session ids starting with `pb-` are reserved for prebuilds.
   */
  'session.ensure': {
    params: { sessionId: string; runnerId: string; repo?: SessionRepoSpec; image?: string; waitingSince?: string };
    result: { session: SessionInfo; record: ControlSessionRecord; rebuilt: boolean };
  };
  /** The user stopped a session whose start waits for memory: it leaves the queue. False when it was not in it. */
  'session.cancelStart': { params: { sessionId: string }; result: { cancelled: boolean } };
  /**
   * Rev 4: the desktop saw this dev-container config (e.g. a runner was picked
   * for a new session). Registers the environment and starts a prebuild on the
   * runner when it has no building or ready base for it (a failed one is retried
   * for another commit, or an hour after its failedAt), if the runner is online and
   * its store has reflink. Returns the base in effect, or null. The mirror must
   * already hold `commit`.
   */
  'env.observe': {
    params: { runnerId: string; repoId: string; envKey: string; commit: string; config?: PrebuildConfig };
    result: { base: ControlBaseRecord | null };
  };
  /** Memory of past and running session VMs: per repo and VM size, and the runs themselves, newest first (at most 500). */
  'state.memory': { params: { runnerId?: string; repoId?: string; sessionId?: string }; result: { repos: RepoMemory[]; runs: SessionMemoryRun[] } };
  'state.environments': { params: { repoId?: string }; result: ControlEnvironmentRecord[] };
  'state.bases': { params: { runnerId?: string; includeDeleted?: boolean }; result: ControlBaseRecord[] };
  /** The desktop holds this save. The runner then deletes the file. */
  'session.copied': { params: { sessionId: string; turn: number; saveId: string; checkpointSha?: string }; result: { record: ControlSessionRecord } };
  /**
   * Settings "Save now": save on the runner, without waiting for the next retry. full: write a
   * complete save, for a desktop that cannot use the current one because it lacks what that builds on.
   */
  'session.save': { params: { sessionId: string; full?: boolean }; result: { record: ControlSessionRecord } };
  /** Settings "Free its space": evict now. bad_request unless its work state is none, saved or copied. */
  'session.free': { params: { sessionId: string }; result: { record: ControlSessionRecord } };
  /** runner.update on the runner, also on an outdated one. */
  'runner.update': { params: { runnerId: string; force?: boolean }; result: { started: true } };
  /**
   * The session was marked complete in Nimbalyst, or no longer is. A completed one is
   * stopped and slimmed at once when Claude is not working, and evicted an hour later.
   */
  'session.setCompleted': { params: { sessionId: string; completed: boolean }; result: { record: ControlSessionRecord } };
  /**
   * Archive in Nimbalyst: unsaved work is saved on the runner first, the session's
   * space is freed, and the save stays until the desktop has it. force (delete in
   * Nimbalyst, or "Delete from runner"): remove everything, the save too.
   */
  'session.purge': { params: { sessionId: string; reason: string; force?: boolean }; result: { record: ControlSessionRecord } };
}
export type ControlRpcMethod = keyof ControlRpcMethods;

export interface RpcError {
  /**
   * runner_full: admission refused; the message names what is used and which sessions hold it.
   * queued: the runner has no memory for the session's VM yet. Not a failure: ask again, with waitingSince.
   * save_pending: rebuilding the session would replace a save the desktop has not fetched.
   * restarting: the runner's daemon is about to restart and starts nothing new. Try again: session.ensure waits for it to be back.
   */
  code: 'not_found' | 'runner_offline' | 'runner_full' | 'queued' | 'restarting' | 'save_pending' | 'unauthorized' | 'bad_request' | 'timeout' | 'internal';
  message: string;
}

/**
 * What a channel runs (rev 3). claude: the CLI (default). port.forward: stdin and
 * stdout carry the port mux (src/protocol/portMux.ts) to loopback ports in the
 * session's dev container; it runs until the client ends stdin and is killed on
 * detach. host: JSON lines to and from the runner's turn host (host.ts), for as
 * long as the client is there; it needs no session. The rest are transfers, described in transfer.ts. Every op but claude
 * reports success through `exit` code 0.
 */
export type ChannelOp = 'claude' | 'port.forward' | 'host' | TransferOp;
export const CHANNEL_OPS: readonly ChannelOp[] = ['claude', 'port.forward', 'host', ...TRANSFER_OPS];
export interface ChannelOpArgs {
  repoId?: string;
  /** save.fetch: the save to send. */
  saveId?: string;
  /** blob.put: the file's SHA-256, hex. git.push, config.apply, conversation.restore: the uploaded file to read. */
  blobId?: string;
  /** save.fetch, blob.put: the first byte to send. */
  offset?: number;
  /** blob.put: the whole file's size. */
  size?: number;
  /** config.apply, conversation.restore: the commit to use. */
  commit?: string;
  /** config.apply: which desktop's config this is. */
  storeId?: string;
  /** config.apply: the project's folder under memory/ in the commit; omitted for none. */
  memoryKey?: string;
  /** repo.fetch: https://github.com/<owner>/<repo>.git */
  url?: string;
  /** repo.fetch: the commits to fetch. */
  shas?: string[];
  /** repo.fetch: refs to set afterwards, for those whose commit the store then has. Session setup finds a branch by its ref. */
  tips?: Array<{ ref: string; sha: string }>;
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
      /** Default 'claude'. Other ops ignore args/attach, and env unless takesEnv (transfer.ts), and end with `exit`. */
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
  | { type: 'runner_status'; runner: RunnerInfo }
  /** A session's save was written, or failed. To every client, so none has to ask. */
  | { type: 'session_saved'; session: ControlSessionRecord };

// ---------- Runner <-> control server ----------

/** A session that the turn host drives. */
export interface HostedReport {
  /** The turn the runner has counted for it. */
  turn: number;
  /** The host will start a turn in it by itself: a prompt, a timer or an answer is due. Its disks have to stay, since only a desktop could rebuild them. */
  ahead?: true;
  /** It has waited this long for a person to answer. Its turn can be parked: the answer then starts a new one. */
  waitingMs?: number;
}

export interface RunnerInventorySession {
  sessionId: string;
  hostState: 'running' | 'stopped' | 'absent';
  /**
   * Bytes. Rev 4: ws and docker are the exclusive bytes of the session's disks,
   * home the nim-home volume; a rev 3 session is absent with zeros. Rev 3: volume sizes.
   */
  bytes: { ws: number; home: number; docker: number };
  homeInStore?: boolean;
  processes: number;
  hosted?: HostedReport;
  /** Absent when there are none, and from a runner before 0.1.21. */
  leftovers?: LeftoverProcess[];
  /** The session's save file, if one is waiting to be fetched. Also reported for a session that is otherwise gone. */
  save?: SaveInfo;
  saveError?: { turn: number; message: string };
  /** See ControlSessionRecord.interruptedTurn. */
  interruptedTurn?: number;
  /** Of its VM, and for a while after that ended. Absent under runc and from a runner before 0.1.22. */
  memory?: SessionMemory;
}

export type RunnerToControl =
  | { type: 'hello'; name: string; daemonVersion: string; /** Absent from a runner before version 5. */ protocolVersion?: number; capacity?: Record<string, number>; processes: ProcessInfo[] }
  /** On connect, every 60 s, and after any lifecycle change (rev 3). Rev 4 adds the disk store and its bases. */
  | {
      type: 'inventory';
      disk: { total: number; free: number };
      sessions: RunnerInventorySession[];
      store?: { total: number; free: number; used: number; reflink: boolean };
      bases?: RunnerBaseInfo[];
      system?: SystemUsage;
      memory?: RunnerMemory;
      pausedForSpace?: boolean;
      update?: RunnerUpdateStatus;
      /**
       * The daemon was told to stop. The first inventory with it is sent before any turn is
       * ended and names every interruptedTurn, so the turns' ends arrive after the reason
       * for them. It stays set until the daemon exits.
       */
      restarting?: true;
    }
  /** A Claude process of a hosted session started, or ended. The inventory repeats the turn. */
  | { type: 'turn'; sessionId: string; turn: number; state: 'started' | 'ended' }
  /**
   * The turn host is about to start a turn in this session of the runner, and its VM is not
   * up. Answered with `ensured`, after the same waits as a desktop's session.ensure.
   * waitingSince: since when it has asked, for its place in the memory queue.
   * from: the session for which the runner made this one, and the new one's branch.
   */
  | { type: 'ensure'; id: string; sessionId: string; waitingSince: string; from?: { sessionId: string; branch: string } }
  /** That turn was stopped. */
  | { type: 'cancel_ensure'; sessionId: string }
  /** At once when a turn's save was written or failed; the inventory repeats it. */
  | { type: 'save'; sessionId: string; turn: number; save?: SaveInfo; error?: string }
  | { type: 'event'; sessionId?: string; kind: string; detail?: Record<string, unknown> }
  | { type: 'rpc_result'; id: string; ok: true; result: unknown }
  | { type: 'rpc_result'; id: string; ok: false; error: RpcError }
  | ({ type: 'opened'; channelId: number; processId: string } & ReplayInfo)
  | { type: 'open_failed'; channelId: number; error: RpcError }
  | { type: 'exit'; channelId: number | null; processId: string; code: number | null; signal: string | null };

export type ControlToRunner =
  | { type: 'welcome'; protocolVersion: number; role: 'runner'; runnerId: string }
  | { type: 'rpc'; id: string; method: RunnerRpcMethod; params: unknown }
  /** Answers `ensure`; without an error the VM is up. */
  | { type: 'ensured'; id: string; error?: RpcError }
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
      /** A new Claude process: the turn it is, and commits the desktop holds (left out of the turn's save). */
      turn?: number;
      have?: string[];
    }
  | { type: 'eof'; channelId: number }
  /** Client went away or detached: keep the process, buffer its stdout. */
  | { type: 'detach'; channelId: number };
