// The control server's authority over session lifecycle (README "Revision 3").
// It keeps the persistent record (store.ts), reconciles it with runner
// inventories, answers control_rpc methods, and runs the policy tick: the plan
// comes from policy.ts, and every step is re-verified under the session's lock
// right before it runs. A destructive step writes its intent event before the
// runner RPC and changes state only on success. Steps on different sessions run
// side by side, and a pass does not wait for the steps of an earlier one.
//
// Turns say where a session's work is. The turn is counted here, before a new
// Claude process is opened; the runner reports which turn its save file holds,
// and the desktop which turn it has copied. policy.ts workState compares them.
//
// Rev 4 (README "Revision 4"): it also keeps the environment registry and the
// bases on each runner. env.observe schedules prebuilds (one at a time per
// runner, through an internal `pb-<baseId>` builder session that is never
// listed and never subject to session policy), session.ensure clones new and
// slim sessions from a ready base, and the tick deletes unused bases.
//
// A runner says when its daemon restarts (an update). Until it is back nothing is
// planned on it, starts wait, and a start, prebuild or save that the restart cut
// off runs again instead of counting as failed.
//
// Every step that reaches a runner (start, save, stop, slim, evict, purge, base
// build and delete) is also written to the operations record with its duration,
// outcome and phases (recordOperation), at the point that decides its outcome.
import { randomBytes } from 'node:crypto';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { TRANSFERS, isTransferOp } from '../protocol/transfer.ts';
import type {
  ChannelOp,
  ControlBaseRecord,
  ControlEnvironmentRecord,
  ControlOperationKind,
  ControlOperationOutcome,
  ControlOperationRecord,
  ControlRpcMethod,
  ControlRpcMethods,
  ControlRunnerRecord,
  ControlSessionRecord,
  ControlSessionState,
  ControlStartSource,
  HostedReport,
  LeftoverProcess,
  PrebuildConfig,
  RpcError,
  RunnerBaseInfo,
  RunnerInventorySession,
  RunnerMemory,
  RunnerRpcMethod,
  RunnerRpcMethods,
  RunnerToControl,
  RunnerUpdateStatus,
  SaveInfo,
  SessionCreateParams,
  SessionMemoryRun,
  SessionRepoSpec,
  SessionSetupSpec,
  SystemUsage,
} from '../protocol/messages.ts';
import { SessionMemoryLog, validRunnerMemory, type MemoryFilter } from './memory.ts';
import {
  baseExpiry,
  builderSessionId,
  canArchive,
  canDeleteBaseForSpace,
  canEvict,
  canFree,
  canIdleStop,
  canSlim,
  canStopEarly,
  checkAdmission,
  cleaningNow,
  holdsVolumes,
  isBuilderSession,
  isGone,
  leftoverReason,
  needsCleanup,
  nextParkForMemory,
  nextStopForMemory,
  planPolicy,
  retryPauseMs,
  sessionSpace,
  storeMarks,
  totalBytes,
  workState,
  type Admission,
  type BaseAction,
  type BaseFacts,
  type CleanupConfig,
  type Cleaning,
  type PolicyConfig,
  type ProcessAction,
  type RunnerFacts,
  type SessionAction,
  type SessionFacts,
  type Space,
} from './policy.ts';
import { errorText, outcomeOf, sanitizeTimings, startSource } from './operations.ts';
import type { ControlStore, StoredSession } from './store.ts';

export class ControlError extends Error {
  readonly code: RpcError['code'];
  constructor(code: RpcError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** How the lifecycle reaches runners; implemented by the control server. */
export interface RunnerLink {
  isOnline(runnerId: string): boolean;
  call<M extends RunnerRpcMethod>(runnerId: string, method: M, params: RunnerRpcMethods[M]['params'], timeoutMs: number): Promise<RunnerRpcMethods[M]['result']>;
  /** What the channels currently open to the session through this control server run. */
  openChannels(sessionId: string): ChannelOp[];
}

/** CleanupConfig: when cleanup starts and stops (policy.ts). lowWater defaults to 0.85. */
export interface LifecycleOptions extends Partial<CleanupConfig> {
  store: ControlStore;
  link: RunnerLink;
  /** Default 15 min. */
  idleStopMs?: number;
  /** Slim a stopped session idle this long, budget or not. Default 24 h; 0 disables. */
  slimAfterMs?: number;
  /** Budget for runners without their own. Default 48 GB (a runner with about 60 GB usable). */
  defaultBudgetBytes?: number;
  budgets?: Record<string, number>;
  /** session.create through session.ensure. Default 30 min. */
  createTimeoutMs?: number;
  /** stop, slim, purge. Default 5 min. */
  opTimeoutMs?: number;
  /** How long session.ensure, or a prebuild, waits for cleanup to make room, and how long for memory. Default 10 min. */
  spaceWaitMs?: number;
  /** A session.create not refused for memory by then got it. Default 10 s. */
  memoryAnswerMs?: number;
  /** How long a runner counts as restarting, and a start waits for it to be back. Default 5 min. */
  restartHoldMs?: number;
  /** Activity is written at most this often per session. Default 2 s. */
  activityWriteMs?: number;
  /** Rev 4: delete a superseded base not used for this long. Default 24 h. */
  baseUnusedTtlMs?: number;
  /** Rev 4: delete any base not used for this long, or not since it was built. Default 7 days. */
  baseIdleTtlMs?: number;
  /** Every recorded operation, after it is written (the control server's metrics). Must not throw. */
  onOperation?: (op: ControlOperationRecord) => void;
  /** A session's VM ended, with what it did with memory. Must not throw. */
  onMemoryRun?: (run: SessionMemoryRun) => void;
  /** A session's save was written or failed. Must not throw. */
  onSaved?: (session: ControlSessionRecord) => void;
  /** A runner began to restart, or did not come back from it in time. Its hello ends a restart without this. Must not throw. */
  onRestarting?: (runnerId: string, restarting: boolean) => void;
  now?: () => number;
  logger?: Logger;
}

/** What a step reports to recordOperation; times are this.now() milliseconds. */
interface OperationInput {
  kind: ControlOperationKind;
  runnerId: string;
  startedAtMs: number;
  outcome: ControlOperationOutcome;
  sessionId?: string;
  baseId?: string;
  envKey?: string;
  source?: ControlStartSource;
  reason?: string;
  phases?: Record<string, number>;
  bytes?: number;
  error?: ControlError;
}

export const DEFAULT_BUDGET_BYTES = 48_000_000_000;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STORE_ID = /^[A-Za-z0-9-]{1,64}$/;
/** dc2:<tree sha>:<runtime key>, dcj2:<blob sha>:<runtime key>, default2:<runtime key> (earlier: no runtime key, or ...1); kept loose so the desktop can add schemes. */
const ENV_KEY = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
/** Ids this control server mints; only these are cleaned up when found unknown on a runner. */
const OWN_BASE_ID = /^b-[0-9a-f]{12}$/;
const OWN_BUILDER_ID = /^pb-b-[0-9a-f]{12}$/;
const PREBUILD_BRANCH = 'nimbalyst/prebuild';
/** A failed prebuild is retried for the same commit only after this long. One without failedAt did not fail by itself: at once. */
const PREBUILD_RETRY_MS = 60 * 60_000;
/** A ready base missing from an inventory is treated as gone only after this long (an inventory may predate its snapshot). */
const BASE_VANISH_GRACE_MS = 5 * 60_000;
/** A save may start the session's VM and read a large workspace. */
const SAVE_TIMEOUT_MS = 30 * 60_000;
const STATES: ControlSessionState[] = ['creating', 'running', 'stopped', 'slim', 'evicted', 'purged', 'failed'];

/** Steps that change what a session has on the runner: their runner method and events. */
const STEPS = {
  stop: { method: 'session.stop', op: 'session.stop', state: 'stopped', events: ['session.stopping', 'session.stopped', 'session.stop_failed'] },
  slim: { method: 'session.slim', op: 'session.slim', state: 'slim', events: ['session.slimming', 'session.slimmed', 'session.slim_failed'] },
  evict: { method: 'session.purge', op: 'session.evict', state: 'evicted', events: ['session.evicting', 'session.evicted', 'session.evict_failed'] },
  purge: { method: 'session.purge', op: 'session.purge', state: 'purged', events: ['session.purging', 'session.purged', 'session.purge_failed'] },
} as const;

/** A session start or prebuild in its runner's memory queue. */
interface MemoryWaiter {
  runnerId: string;
  sessionId: string;
  /** When it first asked for memory; decides its place. */
  since: number;
  /** Between two that asked in the same millisecond. */
  order: number;
  /** The runner took its session.create. */
  gotIn: boolean;
  /** Stopped, or asked again by a newer call. */
  left: boolean;
  /** Look at the queue again; with memoryChanged, also ask the runner again. */
  wake: (memoryChanged: boolean) => void;
}

interface MemoryStart {
  runnerId: string;
  sessionId: string;
  phases: Record<string, number>;
  /** Filled in when it joins the queue; given by a desktop that asks again. */
  place: { since?: number };
  endsWith: 'queued' | 'runner_full';
  /** It needs no new memory, so it does not wait behind others. */
  vmIsUp?: boolean;
}

/** What the control server knows of a runner since it started. */
interface RunnerRuntime {
  /** Order of the last inventory and the last finished destructive step (this.seq). */
  inventorySeq: number;
  actionSeq: number;
  cleaning: Cleaning;
  outdated?: boolean;
  pausedForSpace?: boolean;
  /** Set while the runner's daemon restarts: the timer that gives up on it. */
  restarting?: NodeJS.Timeout;
  system?: SystemUsage;
  update?: RunnerUpdateStatus;
  /** As of the last inventory. */
  memory?: RunnerMemory;
}

/** Failures in a row, and when to try again. */
type Retries = Map<string, { failures: number; at: number }>;

const parseMs = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

function sanitizeBytes(raw: unknown): ControlSessionRecord['bytes'] {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return { ws: n(b.ws), home: n(b.home), docker: n(b.docker) };
}

function validSave(raw: unknown): SaveInfo | undefined {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof s.saveId !== 'string' || !SHA256.test(s.saveId) || !Number.isSafeInteger(s.turn) || (s.turn as number) < 0) return undefined;
  if (typeof s.bytes !== 'number' || !Number.isFinite(s.bytes) || typeof s.at !== 'string') return undefined;
  return { saveId: s.saveId, turn: s.turn as number, bytes: s.bytes, at: s.at };
}

/** Commits of the session the desktop is known to hold: a save leaves them out. */
function knownCommits(rec: Pick<StoredSession, 'baseSha' | 'checkpointSha'>): string[] {
  return [rec.baseSha, rec.checkpointSha].filter((sha) => sha !== undefined);
}

/** What a runner's report says the tier is. Evicted and purged records only change when the session runs again. */
export function observedState(current: ControlSessionState, host: RunnerInventorySession['hostState'], bytes: ControlSessionRecord['bytes']): ControlSessionState {
  if (host === 'running') return 'running';
  if (!holdsVolumes(current)) return current;
  if (host === 'stopped') return 'stopped';
  return bytes.docker > 0 ? 'stopped' : 'slim';
}

function validLeftovers(raw: unknown): LeftoverProcess[] {
  return (Array.isArray(raw) ? raw as Partial<LeftoverProcess>[] : []).flatMap((p) => (typeof p?.processId === 'string' && typeof p.unattachedMs === 'number' && p.unattachedMs >= 0
    // Unclear facts are read as those of a process that works.
    ? [{ processId: p.processId, unattachedMs: p.unattachedMs, hadInput: p.hadInput !== false, superseded: p.superseded === true, turnOver: p.turnOver === true, waiting: p.waiting === true }] : []));
}

function requireSessionId(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new ControlError('bad_request', 'sessionId must match [A-Za-z0-9][A-Za-z0-9_.-]{0,62}');
  return value;
}

function validateRepo(repo: unknown): SessionRepoSpec | undefined {
  if (repo === undefined) return undefined;
  const r = (repo ?? {}) as Record<string, unknown>;
  if (typeof r.repoId !== 'string' || !SHA.test(r.repoId)) throw new ControlError('bad_request', 'repo.repoId must be a commit sha');
  if (typeof r.baseSha !== 'string' || !SHA.test(r.baseSha)) throw new ControlError('bad_request', 'repo.baseSha must be a commit sha');
  if (typeof r.branch !== 'string' || !r.branch) throw new ControlError('bad_request', 'repo.branch is required');
  if (r.checkpointSha !== undefined && (typeof r.checkpointSha !== 'string' || !SHA.test(r.checkpointSha))) throw new ControlError('bad_request', 'repo.checkpointSha must be a commit sha');
  if (r.envKey !== undefined && (typeof r.envKey !== 'string' || !ENV_KEY.test(r.envKey))) throw new ControlError('bad_request', 'repo.envKey must be an environment key such as dc1:<sha>');
  return repo as SessionRepoSpec;
}

/** What the session host's setup script gets: the repo without envKey, and the desktop's image as the default image. */
export function setupSpec(repo: SessionRepoSpec | undefined, image: string | undefined): SessionSetupSpec {
  const setup: SessionSetupSpec = {};
  if (repo) setup.repo = { repoId: repo.repoId, baseSha: repo.baseSha, branch: repo.branch, ...(repo.checkpointSha ? { checkpointSha: repo.checkpointSha } : {}) };
  if (image) setup.defaultImage = image;
  return setup;
}

function validStore(raw: unknown): { total: number; free: number; used: number; reflink: boolean } | null {
  const s = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  if (!s) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const total = n(s.total);
  const free = n(s.free);
  const used = n(s.used);
  if (total === null || free === null || used === null) return null;
  return { total, free, used, reflink: s.reflink === true };
}

export class Lifecycle {
  private readonly store: ControlStore;
  private readonly link: RunnerLink;
  private readonly policy: PolicyConfig;
  private readonly defaultBudgetBytes: number;
  private readonly budgets: Record<string, number>;
  private readonly createTimeoutMs: number;
  private readonly opTimeoutMs: number;
  private readonly spaceWaitMs: number;
  private readonly memoryAnswerMs: number;
  private readonly restartHoldMs: number;
  private readonly activityWriteMs: number;
  private readonly onOperation: ((op: ControlOperationRecord) => void) | undefined;
  private readonly onSaved: (session: ControlSessionRecord) => void;
  private readonly onRestarting: (runnerId: string, restarting: boolean) => void;
  private readonly now: () => number;
  private readonly log: Logger;

  /** Runner id -> base id of the prebuild running there (at most one per runner). */
  private readonly prebuilding = new Map<string, string>();
  /** Runner id -> base ids waiting for their prebuild, in order. */
  private readonly prebuildQueue = new Map<string, string[]>();
  /** Base id -> callbacks of session.ensure calls waiting for it to leave `building`. */
  private readonly baseWaiters = new Map<string, Set<() => void>>();
  /** Base id -> session.ensure calls about to clone from it: never deleted while pinned. */
  private readonly basePins = new Map<string, number>();
  /** Base ids with a base.delete in flight. */
  private readonly baseOps = new Set<string>();
  /** Builder sessions with a cleanup purge in flight. */
  private readonly builderPurges = new Set<string>();
  /** `${runnerId}\n${repoId}\n${envKey}` -> the Claude config its prebuild includes. */
  private readonly prebuildConfigs = new Map<string, PrebuildConfig>();

  /** Sessions with a step in flight or waiting. */
  private readonly locks = new Map<string, Promise<void>>();
  /** Session saves in flight. They hold no lock: starting a turn does not wait for one. */
  private readonly saves = new Map<string, { runnerId: string; done: Promise<void> }>();
  /** Session or base id -> what the step in flight on it will free, or (stopping) what evicting the session after it will. */
  private readonly freeing = new Map<string, { runnerId: string; space: Space; stopping?: boolean }>();
  /** Sessions a session.ensure brought up and in which no Claude was opened since. */
  private readonly starting = new Set<string>();
  private readonly saveRetries: Retries = new Map();
  private readonly stepRetries: Retries = new Map();
  /** Session -> id of its recorded save, when the last inventory did not list it. */
  private readonly missingSaves = new Map<string, string>();
  /** Saves a session.saveCopied is in flight for. */
  private readonly droppingSaves = new Set<string>();
  /** Session -> inventories in a row that had nothing of it. */
  private readonly absent = new Map<string, number>();
  /** Session -> its Claude processes without a client, as of the last inventory. */
  private readonly leftovers = new Map<string, LeftoverProcess[]>();
  /** Session -> what its runner's turn host has ahead with it, as of the last inventory. */
  private readonly hosted = new Map<string, HostedReport>();
  /** Channels whose new Claude process the runner has not answered for: the turn each one started, and the record's interruptedTurn before it. */
  private readonly startingTurns = new Map<number, { runnerId: string; sessionId: string; turn: number; interruptedTurn?: number }>();
  /** Session -> when its activity was last written. */
  private readonly touched = new Map<string, number>();
  /** Session starts and prebuilds waiting for cleanup, woken by the runner's next inventory. */
  private readonly spaceWaiters = new Map<string, { runnerId: string; wake: () => void }>();
  /** Session starts and prebuilds waiting for memory for their VM, by session (createWhenItFits). */
  private readonly memoryQueue = new Map<string, MemoryWaiter>();
  /** New sessions that left the memory queue before anything was made for them: nothing to restore in them. */
  private readonly neverMade = new Set<string>();
  /** Those waiting for a runner to be back from a restart, woken by its first inventory after that. */
  private readonly restartWaiters = new Set<{ runnerId: string; wake: () => void }>();
  private readonly runtime = new Map<string, RunnerRuntime>();
  private readonly memory: SessionMemoryLog;
  private seq = 0;
  private tickRequested = false;
  private stopped = false;

  constructor(opts: LifecycleOptions) {
    this.store = opts.store;
    this.link = opts.link;
    this.policy = {
      idleStopMs: opts.idleStopMs ?? 15 * 60_000,
      slimAfterMs: opts.slimAfterMs ?? 24 * 60 * 60_000,
      lowWater: opts.lowWater ?? 0.85,
      ...(opts.storeFloor !== undefined ? { storeFloor: opts.storeFloor } : {}),
      ...(opts.cleanupStart !== undefined ? { cleanupStart: opts.cleanupStart } : {}),
      ...(opts.cleanupStop !== undefined ? { cleanupStop: opts.cleanupStop } : {}),
      ...(opts.baseUnusedTtlMs !== undefined ? { baseUnusedTtlMs: opts.baseUnusedTtlMs } : {}),
      ...(opts.baseIdleTtlMs !== undefined ? { baseIdleTtlMs: opts.baseIdleTtlMs } : {}),
    };
    this.defaultBudgetBytes = opts.defaultBudgetBytes ?? DEFAULT_BUDGET_BYTES;
    this.budgets = opts.budgets ?? {};
    this.createTimeoutMs = opts.createTimeoutMs ?? 30 * 60_000;
    this.opTimeoutMs = opts.opTimeoutMs ?? 5 * 60_000;
    this.spaceWaitMs = opts.spaceWaitMs ?? 10 * 60_000;
    this.memoryAnswerMs = opts.memoryAnswerMs ?? 10_000;
    this.restartHoldMs = opts.restartHoldMs ?? 5 * 60_000;
    this.activityWriteMs = opts.activityWriteMs ?? 2000;
    this.onOperation = opts.onOperation;
    this.onSaved = opts.onSaved ?? (() => {});
    this.onRestarting = opts.onRestarting ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? noopLogger;
    this.memory = new SessionMemoryLog({ store: this.store, now: this.now, logger: this.log, ...(opts.onMemoryRun ? { onEnded: opts.onMemoryRun } : {}) });
  }

  private iso(at = this.now()): string {
    return new Date(at).toISOString();
  }

  /** One row in `operations` (ending now) and the metrics hook; never throws into the step that ran. */
  private recordOperation(input: OperationInput): void {
    const end = this.now();
    try {
      const op = this.store.appendOperation({
        kind: input.kind,
        runnerId: input.runnerId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.baseId ? { baseId: input.baseId } : {}),
        ...(input.envKey ? { envKey: input.envKey } : {}),
        startedAt: this.iso(input.startedAtMs),
        endedAt: this.iso(end),
        durationMs: Math.max(0, end - input.startedAtMs),
        outcome: input.outcome,
        ...(input.source ? { source: input.source } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.phases && Object.keys(input.phases).length ? { phases: input.phases } : {}),
        ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
        ...(input.error ? { error: errorText(input.error.code, input.error.message) } : {}),
      });
      this.onOperation?.(op);
    } catch (err) {
      this.log.warn(`recording operation ${input.kind} failed: ${errorMessage(err)}`, { kind: input.kind, runnerId: input.runnerId, sessionId: input.sessionId, err: errorMessage(err) });
    }
  }

  private event(kind: string, fields: { runnerId?: string; sessionId?: string; detail?: Record<string, unknown> } = {}): void {
    this.store.appendEvent({ at: this.iso(), kind, ...fields });
  }

  budgetFor(runnerId: string): number {
    return this.budgets[runnerId] ?? this.defaultBudgetBytes;
  }

  /** Control server start: every runner is offline until it says hello again. */
  start(): void {
    for (const runner of this.store.listRunners()) if (runner.online) this.store.putRunner({ ...runner, online: false });
  }

  // ---------- runner reports ----------

  runnerOnline(runnerId: string, hello: { name: string; daemonVersion?: string; capacity?: Record<string, number>; outdated?: boolean }): void {
    const prior = this.store.getRunner(runnerId);
    const rec: ControlRunnerRecord = {
      runnerId,
      name: hello.name,
      online: true,
      lastSeenAt: this.iso(),
      nimBytes: prior?.nimBytes ?? 0,
      budgetBytes: this.budgetFor(runnerId),
    };
    if (hello.daemonVersion) rec.daemonVersion = hello.daemonVersion;
    if (hello.capacity) rec.capacity = hello.capacity;
    if (prior?.disk) rec.disk = prior.disk;
    if (prior?.store) rec.store = prior.store;
    this.store.putRunner(rec);
    // Sizes from before this connection may be stale: nothing destructive until a new inventory.
    const { cleaning, system, update, restarting } = this.runtimeFor(runnerId);
    clearTimeout(restarting);
    this.runtime.set(runnerId, { inventorySeq: 0, actionSeq: ++this.seq, cleaning, ...(system ? { system } : {}), ...(update ? { update } : {}), ...(hello.outdated ? { outdated: true } : {}) });
    this.event('runner.online', { runnerId, detail: { name: hello.name, daemonVersion: hello.daemonVersion, ...(hello.outdated ? { outdated: true } : {}) } });
  }

  runnerOffline(runnerId: string): void {
    // Claude may have started for these: their turn stands, and what it left is saved like any other.
    for (const [channelId, start] of this.startingTurns) if (start.runnerId === runnerId) this.startingTurns.delete(channelId);
    const rec = this.store.getRunner(runnerId);
    if (rec) this.store.putRunner({ ...rec, online: false, lastSeenAt: this.iso() });
    this.event('runner.offline', { runnerId });
  }

  inventory(runnerId: string, inv: Extract<RunnerToControl, { type: 'inventory' }>): void {
    const items = Array.isArray(inv.sessions) ? inv.sessions : [];
    // Rev 4 runners report their disk store; everything rev 4 below is gated on it.
    const store = validStore(inv.store);
    const seen = new Map<string, RunnerInventorySession>();
    const builders = new Set<string>();
    let nimBytes = 0;
    /** Claude files on the system disk; those in the store are in store.used. */
    let homeBytes = 0;
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string' || !SESSION_ID.test(item.sessionId)) continue;
      const sessionId = item.sessionId;
      const bytes = sanitizeBytes(item.bytes);
      nimBytes += totalBytes({ bytes });
      // Builders are internal: no record, no policy. Their disks are in store.used.
      if (isBuilderSession(sessionId)) {
        builders.add(sessionId);
        continue;
      }
      seen.set(sessionId, item);
      const homeInStore = item.homeInStore === true;
      if (!homeInStore) homeBytes += bytes.home;
      const processes = typeof item.processes === 'number' && item.processes > 0 ? Math.round(item.processes) : 0;
      const host = item.hostState === 'running' || item.hostState === 'stopped' ? item.hostState : 'absent';
      const rec = this.store.getSession(sessionId);
      if (!rec) {
        // Created around the control server (a raw session.create) or before it kept state. Claude may have run in it:
        // turn 1, not saved. With nothing but its save file left it holds no volumes.
        const nothing = host === 'absent' && totalBytes({ bytes }) === 0;
        if (nothing && !item.save) continue;
        const state = nothing ? 'evicted' : observedState('stopped', host, bytes);
        this.store.putSession({ sessionId, runnerId, state, createdAt: this.iso(), lastActiveAt: this.iso(), turn: 1, bytes, homeInStore, processes });
        this.event('session.adopted', { runnerId, sessionId, detail: { state, bytes } });
        continue;
      }
      if (rec.runnerId !== runnerId) {
        if (holdsVolumes(rec.state)) {
          this.log.warn(`runner ${runnerId} reports session ${sessionId}, which lives on ${rec.runnerId}; ignored`, { runnerId, sessionId, ownerRunnerId: rec.runnerId });
          continue;
        }
        rec.runnerId = runnerId;
      }
      rec.bytes = bytes;
      rec.homeInStore = homeInStore;
      rec.processes = processes;
      if (!this.locks.has(sessionId)) {
        const next = observedState(rec.state, host, bytes);
        if (next !== rec.state) {
          this.event('session.observed', { runnerId, sessionId, detail: { from: rec.state, to: next, hostState: host } });
          if (next === 'stopped') rec.stoppedAt = this.iso();
          if (next === 'slim') rec.slimmedAt = this.iso();
          rec.state = next;
        }
      }
      this.store.putSession(rec);
    }
    const rt = this.runtimeFor(runnerId);
    if (inv.restarting) this.noteRestarting(runnerId);
    for (const { sessionId } of this.store.listSessions({ runnerId })) {
      const item = seen.get(sessionId);
      const leftovers = validLeftovers(item?.leftovers);
      if (leftovers.length) this.leftovers.set(sessionId, leftovers);
      else this.leftovers.delete(sessionId);
      if (item?.hosted) {
        this.hosted.set(sessionId, item.hosted);
        this.noteTurn(sessionId, item.hosted.turn);
      } else this.hosted.delete(sessionId);
      if (item?.interruptedTurn !== undefined) this.noteInterrupted(sessionId, item.interruptedTurn, validSave(item.save)?.turn ?? 0);
      // A runner of another version does not report saves as this one knows them.
      if (!rt.outdated) this.reconcileSave(sessionId, validSave(item?.save), item?.saveError);
      const rec = this.store.getSession(sessionId)!;
      this.memory.note(rec, item?.memory, item?.hostState === 'running');
      if (item) this.absent.delete(sessionId);
      if (item || this.locks.has(sessionId) || !holdsVolumes(rec.state)) continue;
      this.absent.set(sessionId, (this.absent.get(sessionId) ?? 0) + 1);
      if (rec.state === 'failed' && totalBytes(rec) === 0 && rec.processes === 0) continue;
      this.event('session.vanished', { runnerId, sessionId, detail: { state: rec.state } });
      this.store.putSession({ ...rec, state: 'failed', bytes: { ws: 0, home: 0, docker: 0 }, processes: 0, lastError: 'no longer on the runner: its volumes were removed outside the control server' });
    }
    // Rev 4: clones share extents, so the store's used bytes (plus home volumes) is the real footprint.
    if (store) nimBytes = store.used + homeBytes;
    const runner = this.store.getRunner(runnerId);
    if (runner) {
      const disk = inv.disk && typeof inv.disk.total === 'number' && typeof inv.disk.free === 'number' ? { total: inv.disk.total, free: inv.disk.free } : runner.disk;
      this.store.putRunner({ ...runner, nimBytes, ...(disk ? { disk } : {}), ...(store ? { store } : {}), lastSeenAt: this.iso() });
    }
    if (store && Array.isArray(inv.bases) && !rt.restarting) this.reconcileBases(runnerId, inv.bases, builders);
    rt.inventorySeq = ++this.seq;
    rt.pausedForSpace = inv.pausedForSpace === true;
    rt.memory = validRunnerMemory(inv.memory);
    if (inv.system && typeof inv.system === 'object') rt.system = inv.system;
    if (inv.update && typeof inv.update === 'object') rt.update = inv.update;
    const facts = this.runnerFacts(runnerId);
    rt.cleaning = cleaningNow(facts, this.policy);
    if (needsCleanup(facts, rt.cleaning)) this.requestTick();
    for (const waiter of this.spaceWaiters.values()) if (waiter.runnerId === runnerId) waiter.wake();
    this.wakeMemoryQueue(runnerId, true);
    if (!rt.restarting) this.wakeRestartWaiters(runnerId);
  }

  /** A restart of the runner cut this turn off. Counts only for the turn the session is at: an inventory may be older than a new turn. */
  private noteInterrupted(sessionId: string, turn: number, savedTurn: number): void {
    const rec = this.store.getSession(sessionId)!;
    // A save of a later turn is about to be taken, with its turn.
    if (turn !== Math.max(rec.turn, savedTurn) || rec.interruptedTurn === turn) return;
    this.store.putSession({ ...rec, interruptedTurn: turn });
    this.event('session.interrupted', { runnerId: rec.runnerId, sessionId, detail: { turn } });
  }

  // ---------- restarts of a runner's daemon ----------

  /** Holds until the runner's next hello, or for restartHoldMs. */
  private noteRestarting(runnerId: string): void {
    const rt = this.runtimeFor(runnerId);
    if (rt.restarting || this.stopped) return;
    rt.restarting = setTimeout(() => {
      delete rt.restarting;
      this.onRestarting(runnerId, false);
      this.wakeRestartWaiters(runnerId);
    }, this.restartHoldMs);
    this.event('runner.restarting', { runnerId });
    this.onRestarting(runnerId, true);
  }

  private wakeRestartWaiters(runnerId: string): void {
    for (const waiter of this.restartWaiters) if (waiter.runnerId === runnerId) waiter.wake();
  }

  /** What failed was cut off by a restart of the runner's daemon, or refused because of it. */
  private cutOff(runnerId: string, error: ControlError): boolean {
    // The refusal may arrive before the inventory that says so.
    if (error.code === 'restarting') this.noteRestarting(runnerId);
    return error.code === 'restarting' || (error.code === 'runner_offline' && !!this.runtimeFor(runnerId).restarting);
  }

  /** While the runner restarts: until its first inventory after that, at most restartHoldMs. */
  private async waitForRestart(runnerId: string, sessionId: string): Promise<void> {
    if (!this.runtimeFor(runnerId).restarting) return;
    const started = this.now();
    this.event('session.waiting_for_restart', { runnerId, sessionId });
    await new Promise<void>((resolve) => {
      const waiter = {
        runnerId,
        wake: (): void => {
          clearTimeout(timer);
          this.restartWaiters.delete(waiter);
          resolve();
        },
      };
      const timer = setTimeout(waiter.wake, this.restartHoldMs);
      this.restartWaiters.add(waiter);
    });
    this.event('session.waited_for_restart', { runnerId, sessionId, detail: { online: this.link.isOnline(runnerId), seconds: Math.round((this.now() - started) / 1000) } });
  }

  /** Something can be started on the runner: now, or once it is back from a restart. */
  private async requireReady(runnerId: string, sessionId: string): Promise<void> {
    await this.waitForRestart(runnerId, sessionId);
    this.requireOnline(runnerId);
    this.requireCurrent(runnerId);
  }

  // ---------- saves and bases a runner reports ----------

  /**
   * The session's save file as an inventory lists it. A recorded save it does not
   * list is only dropped by the second inventory in a row: the runner builds one at
   * a time, so the first may be older than the save, the second is not. Until then
   * nothing is freed on the word of that save (SessionFacts.saveMissing).
   */
  private reconcileSave(sessionId: string, listed: SaveInfo | undefined, error: RunnerInventorySession['saveError']): void {
    const rec = this.store.getSession(sessionId)!;
    if (listed && listed.saveId === rec.copiedSaveId) {
      this.dropCopiedSave(rec.runnerId, sessionId, listed.saveId);
      listed = undefined;
    }
    const known = rec.save;
    if (listed && (!known || listed.turn >= known.turn)) {
      this.takeSave(sessionId, listed);
    } else if (known && this.missingSaves.get(sessionId) !== known.saveId) {
      this.missingSaves.set(sessionId, known.saveId);
    } else if (known) {
      this.missingSaves.delete(sessionId);
      this.patch(sessionId, (r) => {
        delete r.save;
        delete r.savedTurn;
      });
      this.event('session.save_lost', { runnerId: rec.runnerId, sessionId, detail: { turn: known.turn, saveId: known.saveId } });
      this.log.warn(`the runner no longer has the save of ${sessionId} (turn ${known.turn}), and no desktop copied it`, { sessionId, runnerId: rec.runnerId, turn: known.turn });
      if (listed) this.takeSave(sessionId, listed);
    }
    if (error && typeof error.message === 'string') this.noteSaveError(sessionId, error.turn, error.message);
  }

  private takeSave(sessionId: string, save: SaveInfo): void {
    this.missingSaves.delete(sessionId);
    const before = this.store.getSession(sessionId);
    if (!before || before.save?.saveId === save.saveId || before.copiedSaveId === save.saveId) return;
    const rec = this.patch(sessionId, (r) => {
      r.save = save;
      r.savedTurn = save.turn;
      // A session this control server adopted: the runner knows its turn better.
      r.turn = Math.max(r.turn, save.turn);
      if (save.turn === r.turn) delete r.saveError;
    });
    if (save.turn === rec.turn) this.saveRetries.delete(sessionId);
    this.event('session.saved', { runnerId: rec.runnerId, sessionId, detail: { turn: save.turn, bytes: save.bytes, saveId: save.saveId } });
    this.onSaved(this.view(rec));
  }

  /** Records why the session's current turn is not saved. True when that is news. */
  private noteSaveError(sessionId: string, turn: number, message: string): boolean {
    const rec = this.store.getSession(sessionId);
    if (!rec || rec.turn !== turn || rec.savedTurn === turn || rec.copiedTurn === turn || rec.saveError === message) return false;
    this.onSaved(this.view(this.patch(sessionId, (r) => {
      r.saveError = message;
    })));
    return true;
  }

  /** The runner saved a turn, or failed to. */
  saveReported(runnerId: string, msg: Extract<RunnerToControl, { type: 'save' }>): void {
    const sessionId = msg.sessionId;
    if (typeof sessionId !== 'string' || this.store.getSession(sessionId)?.runnerId !== runnerId) return;
    const save = validSave(msg.save);
    if (save) {
      this.takeSave(sessionId, save);
      this.requestTick();
    } else if (typeof msg.error === 'string' && this.noteSaveError(sessionId, msg.turn, msg.error)) {
      this.event('session.save_failed', { runnerId, sessionId, detail: { turn: msg.turn, message: msg.error } });
      // The attempt this control server asked for counts when its reply arrives.
      if (!this.saves.has(sessionId)) this.noteFailure(this.saveRetries, sessionId);
    }
  }

  /** The desktop holds this save, so the runner may delete it. Tried again whenever an inventory still lists it. */
  private dropCopiedSave(runnerId: string, sessionId: string, saveId: string): void {
    if (this.droppingSaves.has(saveId) || !this.link.isOnline(runnerId) || this.runtimeFor(runnerId).outdated) return;
    this.droppingSaves.add(saveId);
    this.link.call(runnerId, 'session.saveCopied', { sessionId, saveId }, this.opTimeoutMs)
      .catch((err: unknown) => this.log.warn(`session.saveCopied for ${sessionId} failed: ${errorMessage(err)}`, { sessionId, runnerId, err: errorMessage(err) }))
      .finally(() => this.droppingSaves.delete(saveId));
  }

  private noteFailure(retries: Retries, sessionId: string): void {
    const failures = (retries.get(sessionId)?.failures ?? 0) + 1;
    retries.set(sessionId, { failures, at: this.now() + retryPauseMs(failures) });
  }

  /**
   * Bases and builders against a rev 4 runner's report. Skips anything this
   * process is building, queuing or deleting. A building base whose prebuild is
   * not running here (the control server restarted) is ready if the runner has
   * it, else failed; a failed base the runner has (a lost snapshot reply) is
   * ready; a ready base gone for longer than the grace is deleted. Bases and
   * builders this control server minted but no longer tracks are removed.
   */
  private reconcileBases(runnerId: string, reported: RunnerBaseInfo[], builders: Set<string>): void {
    const present = new Map<string, number>();
    for (const b of reported) {
      if (b && typeof b.baseId === 'string' && SESSION_ID.test(b.baseId)) present.set(b.baseId, typeof b.bytes === 'number' && b.bytes > 0 ? Math.round(b.bytes) : 0);
    }
    const known = new Set<string>();
    const now = this.now();
    for (const b of this.store.listBases({ runnerId, includeDeleted: true })) {
      known.add(b.baseId);
      if (this.prebuildActive(b.baseId) || this.baseOps.has(b.baseId)) continue;
      const bytes = present.get(b.baseId);
      if (b.state === 'building' || (b.state === 'failed' && bytes !== undefined)) {
        if (bytes !== undefined) {
          const { lastError: _e, failedAt: _f, ...rest } = b;
          this.store.putBase({ ...rest, state: 'ready', readyAt: this.iso(), bytes: b.bytes || bytes, exclusiveBytes: bytes });
          this.event('base.ready', { runnerId, detail: { baseId: b.baseId, recovered: b.state === 'building' ? 'control server restarted during the prebuild' : 'the snapshot reply was lost', exclusiveBytes: bytes } });
        } else {
          this.store.putBase({ ...b, state: 'failed', failedAt: this.iso(), lastError: 'the prebuild was interrupted (control server restart)' });
          this.event('base.failed', { runnerId, detail: { baseId: b.baseId, error: 'the prebuild was interrupted (control server restart)' } });
        }
        this.notifyBase(b.baseId);
      } else if (b.state === 'ready') {
        if (bytes !== undefined) {
          if (bytes !== b.exclusiveBytes) this.store.putBase({ ...b, exclusiveBytes: bytes });
        } else if (now - parseMs(b.readyAt ?? b.createdAt) > BASE_VANISH_GRACE_MS && !this.basePins.get(b.baseId)) {
          this.store.putBase({ ...b, state: 'deleted', deletedAt: this.iso(), lastError: 'no longer on the runner' });
          this.event('base.vanished', { runnerId, detail: { baseId: b.baseId } });
          this.notifyBase(b.baseId);
        }
      } else if (b.state === 'deleted' && bytes !== undefined) {
        this.deleteOrphanBase(runnerId, b.baseId);
      }
    }
    for (const baseId of present.keys()) {
      if (!known.has(baseId) && OWN_BASE_ID.test(baseId)) this.deleteOrphanBase(runnerId, baseId);
    }
    for (const sessionId of builders) {
      if (OWN_BUILDER_ID.test(sessionId) && !this.prebuildActive(sessionId.slice(3))) this.purgeBuilder(runnerId, sessionId);
    }
  }

  private deleteOrphanBase(runnerId: string, baseId: string): void {
    if (this.baseOps.has(baseId) || !this.link.isOnline(runnerId)) return;
    this.baseOps.add(baseId);
    this.event('base.orphan_deleting', { runnerId, detail: { baseId } });
    const startedAtMs = this.now();
    this.link.call(runnerId, 'base.delete', { baseId }, this.opTimeoutMs).then(
      ({ freedBytes }) => {
        this.event('base.orphan_deleted', { runnerId, detail: { baseId, freedBytes } });
        this.recordOperation({ kind: 'base.delete', runnerId, baseId, startedAtMs, outcome: 'ok', reason: 'orphan', bytes: freedBytes });
      },
      (err: unknown) => {
        const error = toControlError(err);
        this.event('base.delete_failed', { runnerId, detail: { baseId, code: error.code, message: error.message } });
        this.recordOperation({ kind: 'base.delete', runnerId, baseId, startedAtMs, outcome: outcomeOf(error.code), reason: 'orphan', error });
      },
    ).finally(() => {
      this.baseOps.delete(baseId);
      this.sizesChanged(runnerId);
    }).catch(() => undefined);
  }

  /** A builder left behind by an interrupted prebuild or a failed cleanup purge. */
  private purgeBuilder(runnerId: string, sessionId: string): void {
    if (this.builderPurges.has(sessionId) || !this.link.isOnline(runnerId)) return;
    this.builderPurges.add(sessionId);
    this.event('base.builder_purging', { runnerId, sessionId });
    const startedAtMs = this.now();
    this.link.call(runnerId, 'session.purge', { sessionId }, this.opTimeoutMs).then(
      ({ freedBytes }) => {
        this.event('base.builder_purged', { runnerId, sessionId, detail: { freedBytes } });
        this.recordOperation({ kind: 'session.purge', runnerId, sessionId, startedAtMs, outcome: 'ok', reason: 'builder_cleanup', bytes: freedBytes });
      },
      (err: unknown) => {
        const error = toControlError(err);
        this.event('base.builder_purge_failed', { runnerId, sessionId, detail: { code: error.code, message: error.message } });
        this.recordOperation({ kind: 'session.purge', runnerId, sessionId, startedAtMs, outcome: outcomeOf(error.code), reason: 'builder_cleanup', error });
      },
    ).finally(() => {
      this.builderPurges.delete(sessionId);
      this.sizesChanged(runnerId);
    }).catch(() => undefined);
  }

  runnerEvent(runnerId: string, msg: Extract<RunnerToControl, { type: 'event' }>): void {
    if (typeof msg.kind !== 'string' || !msg.kind) return;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
    const detail = msg.detail && typeof msg.detail === 'object' ? msg.detail : undefined;
    this.event(`runner.${msg.kind}`, { runnerId, ...(sessionId ? { sessionId } : {}), ...(detail ? { detail } : {}) });
  }

  // ---------- activity (from channels the control server forwards) ----------

  /**
   * A new Claude process is about to be opened: counts the turn, before anything is
   * sent, and returns what the runner's `open` carries. Null for a session without
   * a record on this runner.
   */
  turnStarting(channelId: number, runnerId: string, sessionId: string): { turn: number; have: string[] } | null {
    const before = this.store.getSession(sessionId);
    if (before?.runnerId !== runnerId) return null;
    const { turn, baseSha, checkpointSha } = this.patch(sessionId, (r) => {
      r.turn += 1;
      delete r.saveError;
      delete r.interruptedTurn;
    });
    this.saveRetries.delete(sessionId);
    this.absent.delete(sessionId);
    this.startingTurns.set(channelId, { runnerId, sessionId, turn, interruptedTurn: before.interruptedTurn });
    return { turn, have: knownCommits({ baseSha, checkpointSha }) };
  }

  /** The runner answered the open. A turn that did not start is taken back: the session's work is where it was. */
  turnAnswered(runnerId: string, channelId: number, opened: boolean): void {
    const start = this.startingTurns.get(channelId);
    if (start?.runnerId !== runnerId) return;
    this.startingTurns.delete(channelId);
    if (opened || this.store.getSession(start.sessionId)?.turn !== start.turn) return;
    this.patch(start.sessionId, (r) => {
      r.turn -= 1;
      r.interruptedTurn = start.interruptedTurn;
    });
  }

  /**
   * Claude started or ended in a session the runner's turn host drives. No channel of
   * it comes past here, so this is what counts its turns and shows that it is in use.
   */
  turnReported(runnerId: string, msg: Extract<RunnerToControl, { type: 'turn' }>): void {
    const { sessionId, turn, state } = msg;
    if (typeof sessionId !== 'string' || this.store.getSession(sessionId)?.runnerId !== runnerId) return;
    this.noteTurn(sessionId, turn);
    // Until the next inventory: a session at work must not look like one that waits for its save.
    if (state === 'started') this.patch(sessionId, (r) => { r.processes = Math.max(1, r.processes); });
    this.absent.delete(sessionId);
    this.starting.delete(sessionId);
    this.touch(sessionId);
  }

  /** The runner has counted up to this turn. */
  private noteTurn(sessionId: string, turn: unknown): void {
    const rec = this.store.getSession(sessionId);
    if (!rec || !Number.isSafeInteger(turn) || (turn as number) <= rec.turn) return;
    this.patch(sessionId, (r) => {
      r.turn = turn as number;
      delete r.saveError;
      delete r.interruptedTurn;
    });
    this.saveRetries.delete(sessionId);
    // No turn starts before a rebuilt session has its conversation back, if it had one.
    this.store.setRestorePending(sessionId, false);
  }

  channelTraffic(sessionId: string, op: string): void {
    if (op !== 'claude') return;
    this.starting.delete(sessionId);
    this.touch(sessionId);
  }

  channelClosed(sessionId: string, op: string, exitCode: number | null | undefined): void {
    this.channelTraffic(sessionId, op);
    if (isTransferOp(op) && TRANSFERS[op].restoresConversation && exitCode === 0 && this.store.getSession(sessionId)) {
      this.store.setRestorePending(sessionId, false);
      this.event('conversation.restored', { sessionId });
    }
  }

  /** lastActiveAt orders cleanup and starts the idle stop. Written at most every activityWriteMs per session. */
  private touch(sessionId: string): void {
    const now = this.now();
    if (now - (this.touched.get(sessionId) ?? 0) < this.activityWriteMs) return;
    this.touched.set(sessionId, now);
    this.store.setLastActive(sessionId, this.iso(now));
  }

  /** Re-reads the record, applies `fn` and writes it, synchronously, so no await can interleave. */
  private patch(sessionId: string, fn: (rec: StoredSession) => void): StoredSession {
    const rec = this.store.getSession(sessionId);
    if (!rec) throw new ControlError('not_found', `no session ${sessionId}`);
    fn(rec);
    this.store.putSession(rec);
    return rec;
  }

  /** The record as the desktop gets it. */
  private view(rec: StoredSession): ControlSessionRecord {
    const { copiedSaveId: _internal, ...record } = rec;
    const memory = this.memory.of(rec.sessionId);
    return { ...record, ...(memory ? { memory } : {}), work: workState(rec, this.link.openChannels(rec.sessionId).includes('claude')) };
  }

  // ---------- control_rpc ----------

  async controlRpc<M extends ControlRpcMethod>(method: M, rawParams: unknown): Promise<ControlRpcMethods[M]['result']> {
    const params = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as Record<string, unknown>;
    type R = ControlRpcMethods[M]['result'];
    switch (method as ControlRpcMethod) {
      case 'state.runners':
        return this.stateRunners() as R;
      case 'state.sessions': {
        const state = params.state;
        if (state !== undefined && !STATES.includes(state as ControlSessionState)) throw new ControlError('bad_request', `unknown state ${String(state)}`);
        const runnerId = typeof params.runnerId === 'string' ? params.runnerId : undefined;
        if (params.sessionId !== undefined) {
          const one = this.store.getSession(requireSessionId(params.sessionId));
          return (one ? [this.view(one)] : []) as R;
        }
        return this.stateSessions({ ...(runnerId ? { runnerId } : {}), ...(state ? { state: state as ControlSessionState } : {}) }) as R;
      }
      case 'state.events': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
        const limit = typeof params.limit === 'number' ? params.limit : undefined;
        return this.store.listEvents({ ...(sessionId ? { sessionId } : {}), ...(limit ? { limit } : {}) }) as R;
      }
      case 'state.memory': {
        const filter: MemoryFilter = {};
        for (const key of ['runnerId', 'repoId', 'sessionId'] as const) if (typeof params[key] === 'string') filter[key] = params[key];
        return this.stateMemory(filter) as R;
      }
      case 'session.ensure':
        return (await this.ensure(params)) as R;
      case 'session.cancelStart':
        return { cancelled: this.leaveMemoryQueue(requireSessionId(params.sessionId)) } as R;
      case 'session.copied':
        return this.copied(params) as R;
      case 'session.save':
        return (await this.saveNow(params)) as R;
      case 'session.free':
        return (await this.free(params)) as R;
      case 'session.setCompleted':
        return this.setCompleted(params) as R;
      case 'session.purge':
        return (await this.purge(params)) as R;
      case 'runner.update':
        return (await this.updateRunner(params)) as R;
      case 'env.observe':
        return this.observe(params) as R;
      case 'state.environments': {
        const repoId = typeof params.repoId === 'string' ? params.repoId : undefined;
        return this.stateEnvironments(repoId ? { repoId } : {}) as R;
      }
      case 'state.bases': {
        const runnerId = typeof params.runnerId === 'string' ? params.runnerId : undefined;
        return this.stateBases({ ...(runnerId ? { runnerId } : {}), includeDeleted: params.includeDeleted === true }) as R;
      }
      default:
        throw new ControlError('bad_request', `unknown control method ${String(method)}`);
    }
  }

  stateRunners(): ControlRunnerRecord[] {
    return this.store.listRunners().map((r) => {
      const { outdated, pausedForSpace, restarting, system, update, memory } = this.runtimeFor(r.runnerId);
      const rec: ControlRunnerRecord = { ...r, online: this.link.isOnline(r.runnerId) };
      if (memory && rec.online) rec.memory = memory;
      if (outdated) rec.outdated = true;
      if (pausedForSpace) rec.pausedForSpace = true;
      if (restarting) rec.restarting = true;
      if (system) rec.system = system;
      if (update) rec.update = update;
      if (r.store) {
        const { startBytes, stopBytes } = storeMarks(r.store.total, this.policy);
        rec.cleanup = { startBytes, stopBytes };
      }
      return rec;
    });
  }

  stateSessions(filter: { runnerId?: string; state?: ControlSessionState } = {}): ControlSessionRecord[] {
    return this.store.listSessions(filter).filter((s) => !isBuilderSession(s.sessionId)).map((s) => this.view(s));
  }

  stateMemory(filter: MemoryFilter = {}): ControlRpcMethods['state.memory']['result'] {
    return this.memory.report(filter);
  }

  stateEnvironments(filter: { repoId?: string } = {}): ControlEnvironmentRecord[] {
    return this.store.listEnvironments(filter);
  }

  stateBases(filter: { runnerId?: string; includeDeleted?: boolean } = {}): ControlBaseRecord[] {
    return this.store.listBases(filter);
  }

  /** Asks the runner to start its updater. An outdated one too: that is what it is for. */
  private async updateRunner(params: Record<string, unknown>): Promise<ControlRpcMethods['runner.update']['result']> {
    const { runnerId } = params;
    if (typeof runnerId !== 'string' || !runnerId) throw new ControlError('bad_request', 'runnerId is required');
    const force = params.force === true;
    this.requireOnline(runnerId);
    this.event('runner.update_requested', { runnerId, detail: { force } });
    try {
      return await this.link.call(runnerId, 'runner.update', force ? { force } : {}, this.opTimeoutMs);
    } catch (err) {
      const error = toControlError(err);
      if (!error.message.includes('unknown method runner.update')) throw error;
      throw new ControlError('bad_request', `runner ${runnerId} runs a version that cannot be updated from here. Update it once by hand on the runner (packages/runner/installer/README.md); after that it can be`);
    }
  }

  // ---------- environments and prebuilds (rev 4) ----------

  private observe(params: Record<string, unknown>): ControlRpcMethods['env.observe']['result'] {
    const { runnerId, repoId, envKey, commit } = params;
    if (typeof runnerId !== 'string' || !runnerId) throw new ControlError('bad_request', 'runnerId is required');
    if (typeof repoId !== 'string' || !SHA.test(repoId)) throw new ControlError('bad_request', 'repoId must be a commit sha');
    if (typeof envKey !== 'string' || !ENV_KEY.test(envKey)) throw new ControlError('bad_request', 'envKey must be an environment key such as dc1:<sha>');
    if (typeof commit !== 'string' || !SHA.test(commit)) throw new ControlError('bad_request', 'commit must be a commit sha');
    const config = params.config as Partial<PrebuildConfig> | null | undefined;
    if (config !== undefined) {
      if (typeof config?.storeId !== 'string' || !STORE_ID.test(config.storeId)) throw new ControlError('bad_request', 'config.storeId is not valid');
      if (typeof config.commit !== 'string' || !SHA.test(config.commit)) throw new ControlError('bad_request', 'config.commit must be a commit sha');
      this.prebuildConfigs.set(`${runnerId}\n${repoId}\n${envKey}`, { storeId: config.storeId, commit: config.commit });
    }
    this.requireCurrent(runnerId);
    return { base: this.observeEnv(runnerId, repoId, envKey, commit) };
  }

  private requireCurrent(runnerId: string): void {
    if (!this.runtimeFor(runnerId).outdated) return;
    throw new ControlError('bad_request', `runner ${runnerId} runs a version this control server cannot start sessions on. It updates itself once no session is running on it; try again after that`);
  }

  /** Registers the environment; starts a prebuild when the runner has no building or ready base for it. */
  private observeEnv(runnerId: string, repoId: string, envKey: string, commit: string): ControlBaseRecord | null {
    const now = this.iso();
    const env = this.store.getEnvironment(repoId, envKey);
    this.store.putEnvironment({ repoId, envKey, lastCommit: commit, firstSeenAt: env?.firstSeenAt ?? now, lastSeenAt: now });
    if (!env) this.event('env.registered', { runnerId, detail: { repoId, envKey, commit } });
    const bases = this.store.listBases({ runnerId, repoId, envKey });
    const live = bases.find((b) => b.state === 'ready') ?? bases.find((b) => b.state === 'building');
    if (live) return live;
    const failed = bases.find((b) => b.state === 'failed') ?? null;
    if (failed?.failedAt && failed.commit === commit && this.now() - parseMs(failed.failedAt) < PREBUILD_RETRY_MS) return failed;
    if (!this.link.isOnline(runnerId) || !this.store.getRunner(runnerId)?.store?.reflink) return failed;
    // It never got to fail: this attempt takes its place.
    if (failed && !failed.failedAt) this.store.putBase({ ...failed, state: 'deleted', deletedAt: this.iso() });
    return this.startPrebuild(runnerId, repoId, envKey, commit);
  }

  private startPrebuild(runnerId: string, repoId: string, envKey: string, commit: string): ControlBaseRecord {
    const baseId = `b-${randomBytes(6).toString('hex')}`;
    const base: ControlBaseRecord = { baseId, runnerId, repoId, envKey, commit, state: 'building', createdAt: this.iso(), useCount: 0, bytes: 0, exclusiveBytes: 0 };
    this.store.putBase(base);
    const queue = this.prebuildQueue.get(runnerId) ?? [];
    queue.push(baseId);
    this.prebuildQueue.set(runnerId, queue);
    this.event('base.queued', { runnerId, sessionId: builderSessionId(baseId), detail: { baseId, repoId, envKey, commit, ahead: queue.length - 1 + (this.prebuilding.has(runnerId) ? 1 : 0) } });
    this.pumpPrebuilds(runnerId);
    return base;
  }

  private prebuildActive(baseId: string): boolean {
    for (const id of this.prebuilding.values()) if (id === baseId) return true;
    for (const queue of this.prebuildQueue.values()) if (queue.includes(baseId)) return true;
    return false;
  }

  private pumpPrebuilds(runnerId: string): void {
    if (this.stopped || this.prebuilding.has(runnerId)) return;
    const next = this.prebuildQueue.get(runnerId)?.shift();
    if (!next) return;
    this.prebuilding.set(runnerId, next);
    void this.runPrebuild(next)
      .catch((err: unknown) => this.log.error(`prebuild ${next} failed: ${errorMessage(err)}`, { baseId: next, runnerId, err: errorMessage(err) }))
      .finally(() => {
        this.prebuilding.delete(runnerId);
        this.pumpPrebuilds(runnerId);
      });
  }

  /**
   * Room for it -> builder session -> stop -> base.snapshot -> purge the builder,
   * also when a step failed. Never retries the snapshot. Without room, or cut off by
   * a restart of the runner, the base is failed without failedAt, which holds up no
   * other attempt.
   */
  private async runPrebuild(baseId: string): Promise<void> {
    const base = this.store.getBase(baseId);
    if (!base || base.state !== 'building') return;
    const { runnerId } = base;
    const builder = builderSessionId(baseId);
    const started = this.now();
    let error: ControlError | null = null;
    let cutOff = false;
    let hasBuilder = false;
    let bytes = 0;
    // Runner phases first, so a control server phase of the same name wins.
    let runnerPhases: Record<string, number> = {};
    const phases: Record<string, number> = {};
    const queuedAt = parseMs(base.createdAt);
    if (Number.isFinite(queuedAt)) phases.queue_wait = Math.max(0, started - queuedAt);
    const timed = async <T>(phase: string, fn: () => Promise<T>): Promise<T> => {
      const t = this.now();
      try {
        return await fn();
      } finally {
        phases[phase] = Math.max(0, this.now() - t);
      }
    };
    this.event('base.building', { runnerId, sessionId: builder, detail: { baseId, repoId: base.repoId, envKey: base.envKey, commit: base.commit } });
    try {
      await this.requireReady(runnerId, builder);
      const { admission, waitedMs } = await this.makeRoom(runnerId, builder);
      if (waitedMs !== undefined) phases.space_wait = waitedMs;
      if (admission.verdict !== 'ok') throw new ControlError('runner_full', admission.message);
      const config = this.prebuildConfigs.get(`${runnerId}\n${base.repoId}\n${base.envKey}`);
      const create: SessionCreateParams = {
        sessionId: builder,
        setup: { repo: { repoId: base.repoId, baseSha: base.commit, branch: PREBUILD_BRANCH } },
        ...(config ? { config } : {}),
      };
      hasBuilder = true;
      const created = await this.createWhenItFits({ runnerId, sessionId: builder, phases, place: {}, endsWith: 'runner_full' },
        () => timed('runner_create', () => this.link.call(runnerId, 'session.create', create, this.createTimeoutMs)));
      runnerPhases = sanitizeTimings(created?.timings) ?? {};
      await timed('runner_stop', () => this.link.call(runnerId, 'session.stop', { sessionId: builder }, this.opTimeoutMs));
      // Not idempotent: a lost reply is settled by the inventory (bases[]), never by a retry.
      ({ bytes } = await timed('base_snapshot', () => this.link.call(runnerId, 'base.snapshot', { sessionId: builder, baseId }, this.opTimeoutMs)));
    } catch (err) {
      error = toControlError(err);
      cutOff = this.cutOff(runnerId, error);
    }
    // After a restart the first inventory that lists the builder has it purged.
    if (hasBuilder && !cutOff) {
      try {
        await timed('builder_purge', () => this.link.call(runnerId, 'session.purge', { sessionId: builder }, this.opTimeoutMs));
      } catch (err) {
        const e = toControlError(err);
        // The next inventory that lists the builder purges it again.
        this.event('base.builder_purge_failed', { runnerId, sessionId: builder, detail: { baseId, code: e.code, message: e.message } });
      }
    }
    if (hasBuilder) this.sizesChanged(runnerId);
    if (this.stopped) return;
    this.recordOperation({
      kind: 'base.build', runnerId, sessionId: builder, baseId, envKey: base.envKey, startedAtMs: started,
      outcome: error ? outcomeOf(error.code) : 'ok', phases: { ...runnerPhases, ...phases },
      ...(error ? { error } : { bytes }),
    });
    const current = this.store.getBase(baseId);
    if (current?.state === 'building') {
      const seconds = Math.round((this.now() - started) / 1000);
      if (!error) {
        this.store.putBase({ ...current, state: 'ready', readyAt: this.iso(), bytes, exclusiveBytes: bytes });
        this.event('base.ready', { runnerId, sessionId: builder, detail: { baseId, bytes, seconds } });
        this.log.info(`base ${baseId} ready on ${runnerId} in ${seconds} s (${bytes} bytes)`, { baseId, runnerId, seconds, bytes });
      } else {
        const retryAtOnce = cutOff || error.code === 'runner_full';
        this.store.putBase({ ...current, state: 'failed', ...(retryAtOnce ? {} : { failedAt: this.iso() }), lastError: `${error.code}: ${error.message}` });
        this.event('base.failed', { runnerId, sessionId: builder, detail: { baseId, code: error.code, message: error.message, seconds } });
        this.log.warn(`prebuild of ${baseId} on ${runnerId} failed: ${error.message}`, { baseId, runnerId, code: error.code, err: error.message, seconds });
        if (cutOff) {
          void this.prebuildAgain(current)
            .catch((err: unknown) => this.log.error(`prebuild of ${base.envKey} after the restart of ${runnerId} failed: ${errorMessage(err)}`, { runnerId, err: errorMessage(err) }));
        }
      }
    }
    this.notifyBase(baseId);
  }

  /** Once the runner is back. If its snapshot was made after all, the base is ready by then; a session waiting for it may start the build first. */
  private async prebuildAgain({ baseId, runnerId, repoId, envKey, commit }: ControlBaseRecord): Promise<void> {
    await this.waitForRestart(runnerId, builderSessionId(baseId));
    if (!this.stopped && this.link.isOnline(runnerId) && !this.runtimeFor(runnerId).outdated) this.observeEnv(runnerId, repoId, envKey, commit);
  }

  private notifyBase(baseId: string): void {
    const waiters = this.baseWaiters.get(baseId);
    if (!waiters) return;
    this.baseWaiters.delete(baseId);
    for (const wake of waiters) wake();
  }

  /** Resolves once the base is no longer building, or after timeoutMs; returns its record then. */
  private async waitForBase(baseId: string, timeoutMs: number): Promise<ControlBaseRecord | null> {
    const current = this.store.getBase(baseId);
    if (current?.state !== 'building') return current;
    await new Promise<void>((resolve) => {
      const waiters = this.baseWaiters.get(baseId) ?? new Set<() => void>();
      const wake = (): void => {
        clearTimeout(timer);
        waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      waiters.add(wake);
      this.baseWaiters.set(baseId, waiters);
    });
    return this.store.getBase(baseId);
  }

  private pinBase(baseId: string): void {
    this.basePins.set(baseId, (this.basePins.get(baseId) ?? 0) + 1);
  }

  private unpinBase(baseId: string): void {
    const n = (this.basePins.get(baseId) ?? 0) - 1;
    if (n > 0) this.basePins.set(baseId, n);
    else this.basePins.delete(baseId);
  }

  /**
   * The ready base to clone from, pinned (the caller unpins), or undefined.
   * Only a session that needs a disk from it waits: for a base being built, or
   * for a prebuild it starts itself, up to the create timeout; then it is created
   * cold. When a restart of the runner cut the build off, it waits for the next one.
   */
  private async chooseBase(runnerId: string, sessionId: string, repo: SessionRepoSpec & { envKey: string }, needsDisk: boolean): Promise<{ baseId?: string; waitedMs?: number }> {
    if (!this.store.getRunner(runnerId)?.store?.reflink) return {};
    const ready = (): ControlBaseRecord | undefined =>
      this.store.listBases({ runnerId, repoId: repo.repoId, envKey: repo.envKey }).find((b) => b.state === 'ready' && !this.baseOps.has(b.baseId));
    const started = this.now();
    let base = ready();
    let waitedMs: number | undefined;
    while (!base && needsDisk) {
      const pending = this.observeEnv(runnerId, repo.repoId, repo.envKey, repo.baseSha);
      if (pending?.state !== 'building') break;
      this.event('session.waiting_for_base', { runnerId, sessionId, detail: { baseId: pending.baseId, envKey: repo.envKey } });
      const done = await this.waitForBase(pending.baseId, this.createTimeoutMs - (this.now() - started));
      const cutOff = !!this.runtimeFor(runnerId).restarting;
      if (cutOff) await this.waitForRestart(runnerId, sessionId);
      waitedMs = Math.max(0, this.now() - started);
      base = ready();
      this.event('session.waited_for_base', { runnerId, sessionId, detail: { baseId: pending.baseId, state: base?.state ?? done?.state ?? null, seconds: Math.round(waitedMs / 1000) } });
      if (!cutOff) break; // else, without a base, wait for the next build
    }
    const waited = waitedMs !== undefined ? { waitedMs } : {};
    if (!base) return waited;
    this.pinBase(base.baseId);
    return { baseId: base.baseId, ...waited };
  }

  /**
   * A runner's turn host needs the VM of one of the sessions there. As a desktop's
   * session.ensure, from what is on record. Only while the runner has the session's disks:
   * what is on them is newer than any commit the control server knows.
   *
   * from: the runner made the session itself, for this one. Until its first turn it has no
   * files, and is made like the one it is from, on a branch of its own.
   */
  async ensureForRunner(runnerId: string, sessionId: string, waitingSince: string, from?: { sessionId: string; branch: string }): Promise<void> {
    const own = this.store.getSession(requireSessionId(sessionId));
    const isNew = !!from && !own?.turn;
    const rec = isNew ? this.store.getSession(requireSessionId(from.sessionId)) : own;
    if (rec?.runnerId !== runnerId) throw new ControlError('not_found', `session ${isNew ? from.sessionId : sessionId} is not on this runner`);
    const gone = (): ControlError => new ControlError('not_found', 'the files of this session are not on the runner any more; your next message brings them back from your computer');
    if (!isNew && (!holdsVolumes(rec.state) || (rec.state === 'failed' && totalBytes(rec) === 0))) throw gone();
    const { repoId, baseSha, checkpointSha, envKey } = rec;
    const branch = isNew ? from.branch : rec.branch;
    const repo = repoId && baseSha && branch ? { repoId, baseSha, branch, ...(checkpointSha && !isNew ? { checkpointSha } : {}), ...(envKey ? { envKey } : {}) } : undefined;
    const { rebuilt } = await this.ensure({ sessionId, runnerId, waitingSince, ...(repo ? { repo } : {}) });
    if (rebuilt && !isNew) throw gone();
  }

  /** The turn that an ensureForRunner was for does not start any more. */
  cancelForRunner(runnerId: string, sessionId: string): void {
    if (this.store.getSession(sessionId)?.runnerId === runnerId) this.leaveMemoryQueue(sessionId);
  }

  private async ensure(params: Record<string, unknown>): Promise<ControlRpcMethods['session.ensure']['result']> {
    const sessionId = requireSessionId(params.sessionId);
    if (isBuilderSession(sessionId)) throw new ControlError('bad_request', 'session ids starting with pb- are reserved for prebuilds');
    const runnerId = params.runnerId;
    if (typeof runnerId !== 'string' || !runnerId) throw new ControlError('bad_request', 'runnerId is required');
    const repo = validateRepo(params.repo);
    const image = params.image;
    if (image !== undefined && (typeof image !== 'string' || !image)) throw new ControlError('bad_request', 'image must be a string');
    // Asked again after its connection was lost: the call from before still holds the session's lock.
    this.leaveMemoryQueue(sessionId);

    const requestedAt = this.now();
    const waitingSince = typeof params.waitingSince === 'string' ? parseMs(params.waitingSince) : Number.NaN;
    /** The session's place in the memory queue; kept when the runner's restart makes it start over. */
    const place: { since?: number } = Number.isFinite(waitingSince) ? { since: Math.min(waitingSince, requestedAt) } : {};
    // Control server phases; the runner's timings are merged under them.
    const phases: Record<string, number> = {};
    const ready = async (): Promise<void> => {
      const from = this.now();
      await this.requireReady(runnerId, sessionId);
      if (this.now() > from) phases.restart_wait = (phases.restart_wait ?? 0) + this.now() - from;
    };
    await ready();
    const readyAt = this.now();
    return this.withLock(sessionId, async () => {
      const lockWait = this.now() - readyAt;
      if (lockWait > 0) phases.lock_wait = lockWait;
      const prior = this.store.getSession(sessionId);
      if (prior && prior.runnerId !== runnerId && holdsVolumes(prior.state) && prior.state !== 'failed') {
        throw new ControlError('bad_request', `session ${sessionId} lives on runner ${prior.runnerId}`);
      }
      const isNew = !prior || !holdsVolumes(prior.state) || prior.runnerId !== runnerId || (prior.state === 'failed' && totalBytes(prior) === 0);
      const everRan = !!prior && !this.neverMade.has(sessionId) && (prior.turn > 0 || prior.state !== 'creating');
      const source = (cloned: boolean, waitedForBase: boolean): ControlStartSource =>
        startSource({ priorState: prior?.state ?? null, isNew, everRan, cloned, waitedForBase });
      const startOp = { kind: 'session.start' as const, runnerId, sessionId, startedAtMs: requestedAt, ...(repo?.envKey ? { envKey: repo.envKey } : {}) };
      if (isNew && prior?.save && prior.save.turn > (prior.copiedTurn ?? 0)) {
        throw new ControlError('save_pending', `the last turn of session ${sessionId} is saved on runner ${runnerId} and not on this computer yet; it is being fetched, and the session can start once it is here`);
      }
      if (isNew) {
        const { admission, waitedMs } = await this.makeRoom(runnerId, sessionId);
        if (waitedMs !== undefined) phases.space_wait = waitedMs;
        if (admission.verdict !== 'ok') {
          const { verdict: _verdict, message, ...detail } = admission;
          this.event('admission.refused', { runnerId, sessionId, detail });
          const error = new ControlError('runner_full', message);
          this.recordOperation({ ...startOp, outcome: 'refused', source: source(false, false), phases, error });
          throw error;
        }
        await ready();
      }
      const now = this.iso();
      // Read again: the wait may have been long, and what the runner and the desktop reported meanwhile stands.
      const rec: StoredSession = this.store.getSession(sessionId)
        ?? { sessionId, runnerId, state: 'creating', createdAt: now, lastActiveAt: now, turn: 0, bytes: { ws: 0, home: 0, docker: 0 }, processes: 0 };
      rec.runnerId = runnerId;
      rec.lastActiveAt = now;
      rec.state = 'creating';
      if (repo) {
        rec.repoId = repo.repoId;
        rec.baseSha = repo.baseSha;
        rec.branch = repo.branch;
        if (repo.envKey) rec.envKey = repo.envKey;
      }
      delete rec.lastError;
      this.store.putSession(rec);
      this.absent.delete(sessionId);
      // A rebuild stays "rebuilt" until a conversation.restore succeeds, even across a failed create, a lost reply or a retry.
      if (everRan && isNew) this.store.setRestorePending(sessionId, true);

      // Rev 4: a ready base for the environment. The daemon clones only missing disks (all of a new
      // session, docker.img of a slim one) and ignores fromBase for a host that still exists.
      let fromBase: string | undefined;
      const create = async (): Promise<RunnerRpcMethods['session.create']['result']> => {
        const chosen = repo?.envKey ? await this.chooseBase(runnerId, sessionId, repo as SessionRepoSpec & { envKey: string }, isNew || prior.state === 'slim') : {};
        fromBase = chosen.baseId;
        if (chosen.waitedMs !== undefined) phases.base_wait = (phases.base_wait ?? 0) + chosen.waitedMs;
        const send = async (): Promise<RunnerRpcMethods['session.create']['result']> => {
          const createStart = this.now();
          try {
            return await this.link.call(runnerId, 'session.create', { sessionId, setup: setupSpec(repo, image as string | undefined), ...(rec.turn > 0 ? { turn: rec.turn } : {}), ...(fromBase ? { fromBase } : {}) }, this.createTimeoutMs);
          } finally {
            phases.runner_create = Math.max(0, this.now() - createStart);
          }
        };
        try {
          // After the wait for a base: a queued session would block that prebuild's own VM.
          return await this.createWhenItFits({ runnerId, sessionId, phases, place, endsWith: 'queued', vmIsUp: !isNew && prior.state === 'running' }, send);
        } finally {
          if (fromBase) this.unpinBase(fromBase);
        }
      };
      let session: RunnerRpcMethods['session.create']['result'];
      try {
        session = await create().catch(async (err: unknown) => {
          if (!this.cutOff(runnerId, toControlError(err))) throw err;
          await ready();
          return create();
        });
      } catch (err) {
        const error = toControlError(err);
        if (error.code === 'queued') {
          // Not a failed start: nothing was made, and the desktop asks again.
          if (isNew && !everRan) this.neverMade.add(sessionId);
          this.patch(sessionId, (r) => {
            if (r.state === 'creating') r.state = prior?.state ?? 'failed';
            r.lastError = error.message;
          });
          throw error;
        }
        // A timed-out create may still finish on the runner; inventory settles the state.
        this.patch(sessionId, (r) => {
          if (error.code !== 'timeout') r.state = 'failed';
          r.lastError = `session.create: ${error.message}`;
        });
        this.event('session.create_failed', { runnerId, sessionId, detail: { code: error.code, message: error.message, ...(fromBase ? { fromBase } : {}) } });
        this.recordOperation({ ...startOp, outcome: outcomeOf(error.code), source: source(!!fromBase, phases.base_wait !== undefined), phases, error, ...(fromBase ? { baseId: fromBase } : {}) });
        throw error;
      }
      this.neverMade.delete(sessionId);
      if (everRan && session.freshWorkspace === true) this.store.setRestorePending(sessionId, true);
      const rebuilt = this.store.isRestorePending(sessionId);
      // Only a disk really cloned counts as a use of the base.
      const cloned = typeof session.fromBase === 'string' && session.fromBase ? session.fromBase : undefined;
      if (cloned) {
        const base = this.store.getBase(cloned);
        if (base) this.store.putBase({ ...base, lastUsedAt: this.iso(), useCount: base.useCount + 1 });
      }
      const record = this.patch(sessionId, (r) => {
        r.state = 'running';
        r.processes = session.processes.length;
        if (cloned) r.baseId = cloned;
        delete r.lastError;
        r.lastActiveAt = this.iso();
      });
      this.starting.add(sessionId);
      this.event(!prior || (isNew && !everRan) ? 'session.created' : rebuilt ? 'session.rebuilt' : 'session.started', { runnerId, sessionId, detail: { from: prior?.state ?? null, repo: repo ?? null, ...(cloned ? { fromBase: cloned } : {}) } });
      this.recordOperation({
        ...startOp, outcome: 'ok', source: source(!!cloned, phases.base_wait !== undefined),
        phases: { ...sanitizeTimings(session.timings), ...phases }, ...(cloned ? { baseId: cloned } : {}),
      });
      return { session, record: this.view(record), rebuilt };
    });
  }

  private requireOnline(runnerId: string): void {
    if (!this.link.isOnline(runnerId)) throw new ControlError('runner_offline', `runner ${runnerId} is not connected`);
  }

  /**
   * Whether the runner has the space for a new session or a prebuild, after waiting for cleanup to
   * make it when that can. Refused at once when nothing is left to free. While it
   * waits every inventory is a new look, and it is refused when two in a row leave
   * nothing to free (the first may be older than the last step), or after spaceWaitMs.
   */
  private async makeRoom(runnerId: string, sessionId: string): Promise<{ admission: Admission; waitedMs?: number }> {
    const check = (): Admission => checkAdmission(this.runnerFacts(runnerId), this.sessionFacts(), this.baseFacts(), this.now(), this.policy);
    let admission = check();
    if (admission.verdict === 'ok' || (admission.verdict === 'refuse' && this.runnerFacts(runnerId).inventoryFresh)) return { admission };
    const started = this.now();
    this.event('session.waiting_for_space', { runnerId, sessionId, detail: { usedBytes: admission.usedBytes, working: admission.working, unsaved: admission.unsaved } });
    let wake = (): void => {};
    this.spaceWaiters.set(sessionId, { runnerId, wake: () => wake() });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      wake();
    }, this.spaceWaitMs);
    for (let refusals = 0; admission.verdict !== 'ok' && refusals < 2 && !expired && !this.stopped;) {
      this.requestTick();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      admission = check();
      refusals = admission.verdict === 'refuse' && this.runnerFacts(runnerId).inventoryFresh ? refusals + 1 : 0;
    }
    clearTimeout(timer);
    this.spaceWaiters.delete(sessionId);
    const waitedMs = Math.max(0, this.now() - started);
    this.event('session.waited_for_space', { runnerId, sessionId, detail: { admitted: admission.verdict === 'ok', seconds: Math.round(waitedMs / 1000) } });
    return { admission, waitedMs };
  }

  /**
   * session.create on a runner that may have no memory for the VM: it then answers
   * runner_full, having changed nothing. The session waits in the runner's memory queue,
   * and is told why and how many are ahead of it. Only the first one tries: idle sessions
   * are stopped for it one by one, and every inventory is a new try. One that arrives while
   * others wait goes behind them, unless its VM is up and needs no new memory. After
   * spaceWaitMs it ends with `endsWith`: `queued` for a desktop, which asks again with
   * its place, runner_full for a prebuild.
   */
  private async createWhenItFits<T>(start: MemoryStart, create: () => Promise<T>): Promise<T> {
    const { runnerId, sessionId, phases, place } = start;
    let refusal: ControlError | undefined;
    const attempt = async (): Promise<{ created: T } | null> => {
      try {
        return { created: await create() };
      } catch (err) {
        const error = toControlError(err);
        if (error.code !== 'runner_full') throw err;
        refusal = error;
        return null;
      }
    };
    if (start.vmIsUp || !this.waitingForMemory(runnerId).length) {
      const done = await attempt();
      if (done) return done.created;
    }
    const since = place.since ??= this.now();
    let wake = (): void => {};
    /** Not refused yet, or the runner's memory may have changed since: trying is worth it. */
    let changed = !refusal;
    const waiter: MemoryWaiter = {
      runnerId, sessionId, since, order: ++this.seq, gotIn: false, left: false,
      wake: (memoryChanged) => {
        if (memoryChanged) changed = true;
        wake();
      },
    };
    const reason = (): string => refusal?.message ?? 'The runner is low on memory.';
    const getIn = (): void => {
      if (waiter.gotIn) return;
      waiter.gotIn = true;
      this.event('session.waited_for_memory', { runnerId, sessionId, detail: { admitted: true, seconds: Math.round((this.now() - since) / 1000) } });
      this.wakeMemoryQueue(runnerId);
    };
    let told: number | undefined;
    let expired = false;
    this.memoryQueue.set(sessionId, waiter);
    // Those that asked later are now behind it.
    this.wakeMemoryQueue(runnerId);
    const timer = setTimeout(() => {
      expired = true;
      wake();
    }, this.spaceWaitMs);
    try {
      while (!waiter.left && !expired && !this.stopped) {
        const ahead = this.waitingForMemory(runnerId).indexOf(waiter);
        if (ahead !== told) {
          told = ahead;
          const text = ahead ? `${reason()} ${ahead === 1 ? 'One session is' : `${ahead} sessions are`} ahead of it in the queue.` : reason();
          // The kind of a runner's own progress reports, which every desktop shows in the session.
          this.event('runner.setup.progress', { runnerId, sessionId, detail: { text, waiting: true, ahead, since: new Date(since).toISOString() } });
        }
        if (ahead === 0 && changed) {
          changed = false;
          phases.memory_wait = Math.max(0, this.now() - since);
          // The runner refuses before it makes anything. Without an answer by then the VM is on its way, and the next session can try.
          const slow = setTimeout(getIn, this.memoryAnswerMs);
          const done = await attempt().finally(() => clearTimeout(slow));
          if (done) {
            getIn();
            return done.created;
          }
          if (waiter.gotIn) {
            waiter.gotIn = false;
            told = undefined;
          }
          continue;
        }
        const idle = ahead === 0 ? nextStopForMemory(this.sessionFacts(), runnerId, this.now()) : undefined;
        if (idle) {
          await this.execute({ kind: 'stop', runnerId, sessionId: idle.sessionId, reason: 'to free memory: complete, or idle', expectFreedBytes: 0, early: true });
          changed = true;
          continue;
        }
        const waits = ahead === 0 ? nextParkForMemory(this.sessionFacts(), runnerId, this.now()) : undefined;
        if (waits) {
          await this.park(waits);
          continue; // its VM can be stopped now, if its turn was saved
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      clearTimeout(timer);
      this.memoryQueue.delete(sessionId);
      if (!waiter.gotIn && !this.stopped) this.event('session.waited_for_memory', { runnerId, sessionId, detail: { admitted: false, seconds: Math.round((this.now() - since) / 1000) } });
      this.wakeMemoryQueue(runnerId);
    }
    throw new ControlError(start.endsWith, reason());
  }

  /** Ends the turn of a session that waits for a person. The runner sends an inventory before it answers. */
  private async park({ sessionId, runnerId, waitingMs }: SessionFacts): Promise<void> {
    this.hosted.delete(sessionId); // until the runner says more
    try {
      const { parked } = await this.link.call(runnerId, 'session.park', { sessionId }, this.opTimeoutMs);
      if (parked) this.event('session.parked', { runnerId, sessionId, detail: { waitingMs } });
    } catch (err) {
      this.noteFailure(this.stepRetries, sessionId);
      this.log.warn(`ending the turn of ${sessionId}, which waits for a person, failed: ${errorMessage(err)}`, { sessionId, runnerId, err: errorMessage(err) });
    }
  }

  /** The runner's memory queue, first come, first served. One whose VM is starting is not in it. */
  private waitingForMemory(runnerId: string): MemoryWaiter[] {
    return [...this.memoryQueue.values()].filter((w) => w.runnerId === runnerId && !w.gotIn).sort((a, b) => a.since - b.since || a.order - b.order);
  }

  private wakeMemoryQueue(runnerId: string, memoryChanged = false): void {
    for (const waiter of this.memoryQueue.values()) if (waiter.runnerId === runnerId) waiter.wake(memoryChanged);
  }

  /** Never waits for the session's lock: the start that is queued holds it. */
  private leaveMemoryQueue(sessionId: string): boolean {
    const waiter = this.memoryQueue.get(sessionId);
    if (!waiter) return false;
    waiter.left = true;
    waiter.wake(false);
    return true;
  }

  // ---------- saves ----------

  /**
   * session.save on the runner, once at a time per session. Rejects with what the
   * runner answered, which is recorded and retried after a pause.
   */
  private save(sessionId: string, reason: string, full = false): Promise<void> {
    const inFlight = this.saves.get(sessionId);
    // A save in progress may leave out what a full one has to contain.
    if (inFlight) return full ? inFlight.done.catch(() => {}).then(() => this.save(sessionId, reason, full)) : inFlight.done;
    const rec = this.store.getSession(sessionId)!;
    // Not a failed save: no pause, and nothing to tell the user about the session.
    this.requireOnline(rec.runnerId);
    this.requireCurrent(rec.runnerId);
    const done = this.runSave(rec, reason, full).finally(() => {
      this.saves.delete(sessionId);
      this.requestTick();
    });
    this.saves.set(sessionId, { runnerId: rec.runnerId, done });
    return done;
  }

  private async runSave({ sessionId, runnerId, turn, baseSha, checkpointSha, envKey }: StoredSession, reason: string, full: boolean): Promise<void> {
    const op = { kind: 'session.save' as const, runnerId, sessionId, reason, startedAtMs: this.now(), ...(envKey ? { envKey } : {}) };
    try {
      this.event('session.saving', { runnerId, sessionId, detail: { turn, reason } });
      const reply = await this.link.call(runnerId, 'session.save', {
        sessionId, turn, ...(full ? { full, have: knownCommits({ baseSha }) } : { have: knownCommits({ baseSha, checkpointSha }) }),
      }, SAVE_TIMEOUT_MS);
      const save = validSave(reply?.save);
      if (!save || save.turn < turn) throw new ControlError('internal', `the runner answered session.save for turn ${turn} with ${JSON.stringify(reply?.save ?? null)}`);
      this.takeSave(sessionId, save);
      this.saveRetries.delete(sessionId);
      this.recordOperation({ ...op, outcome: 'ok', bytes: save.bytes });
    } catch (err) {
      const error = toControlError(err);
      // Cut off by a restart it says nothing about the session: tried again once the runner is back.
      if (error.code === 'runner_full') {
        // No memory for the VM it is saved in: that says nothing about the session either.
        this.saveRetries.set(sessionId, { failures: 0, at: this.now() + retryPauseMs(1) });
      } else if (!this.cutOff(runnerId, error)) {
        this.noteSaveError(sessionId, turn, error.message);
        this.noteFailure(this.saveRetries, sessionId);
        this.event('session.save_failed', { runnerId, sessionId, detail: { turn, code: error.code, message: error.message } });
      }
      this.recordOperation({ ...op, outcome: outcomeOf(error.code), error });
      throw error;
    }
  }

  private requireSession(raw: unknown): StoredSession {
    const sessionId = requireSessionId(raw);
    const rec = this.store.getSession(sessionId);
    if (!rec) throw new ControlError('not_found', `no session ${sessionId}`);
    return rec;
  }

  private async saveNow(params: Record<string, unknown>): Promise<ControlRpcMethods['session.save']['result']> {
    const rec = this.requireSession(params.sessionId);
    const { sessionId } = rec;
    const { work } = this.view(rec);
    if (work === 'working') throw new ControlError('bad_request', `Claude is running in session ${sessionId}; it is saved when the turn ends`);
    const full = params.full === true && rec.turn > 0;
    if (work === 'unsaved' || full) {
      if (isGone(this.facts(rec))) throw new ControlError('bad_request', `nothing of session ${sessionId} is left on the runner to save`);
      await this.save(sessionId, full ? 'the desktop lacks what the save builds on' : 'requested by the desktop', full);
    }
    return { record: this.view(this.store.getSession(sessionId)!) };
  }

  /** The desktop holds a save. One for an older turn than it already had is late, and one the runner has replaced says nothing of the new one. */
  private copied(params: Record<string, unknown>): ControlRpcMethods['session.copied']['result'] {
    const rec = this.requireSession(params.sessionId);
    const { turn, saveId, checkpointSha } = params;
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) throw new ControlError('bad_request', 'turn must be a non-negative integer');
    if (typeof saveId !== 'string' || !SHA256.test(saveId)) throw new ControlError('bad_request', 'saveId must be a SHA-256');
    if (checkpointSha !== undefined && (typeof checkpointSha !== 'string' || !SHA.test(checkpointSha))) throw new ControlError('bad_request', 'checkpointSha must be a commit sha');
    const { sessionId, runnerId } = rec;
    if (turn > rec.turn) throw new ControlError('bad_request', `session ${sessionId} is at turn ${rec.turn}, not ${turn}`);
    if (turn < (rec.copiedTurn ?? 0) || (rec.save?.turn === turn && rec.save.saveId !== saveId)) return { record: this.view(rec) };
    const isCurrent = rec.save?.saveId === saveId;
    const record = this.patch(sessionId, (r) => {
      r.copiedTurn = turn;
      r.copiedSaveId = saveId;
      if (checkpointSha !== undefined) r.checkpointSha = checkpointSha as string;
      if (isCurrent) {
        delete r.save;
        delete r.savedTurn;
      }
      if (turn === r.turn) delete r.saveError;
    });
    this.event('session.copied', { runnerId, sessionId, detail: { turn, saveId, checkpointSha: checkpointSha ?? null } });
    if (isCurrent) {
      this.missingSaves.delete(sessionId);
      this.dropCopiedSave(runnerId, sessionId, saveId);
    }
    return { record: this.view(record) };
  }

  private setCompleted(params: Record<string, unknown>): ControlRpcMethods['session.setCompleted']['result'] {
    const current = this.requireSession(params.sessionId);
    const { completed } = params;
    if (typeof completed !== 'boolean') throw new ControlError('bad_request', 'completed must be a boolean');
    if (current.completed === completed) return { record: this.view(current) };
    const record = this.patch(current.sessionId, (r) => {
      r.completed = completed;
      r.completedAt = completed ? this.iso() : undefined;
      r.completedTurn = completed ? r.turn : undefined;
    });
    if (completed) this.starting.delete(record.sessionId);
    this.event(completed ? 'session.completed' : 'session.reopened', { runnerId: record.runnerId, sessionId: record.sessionId });
    this.requestTick();
    return { record: this.view(record) };
  }

  /** Throws unless `rule` (canFree, canArchive) finds that nothing is lost. Call it under the session's lock. */
  private requireFreeable(rec: StoredSession, rule: (s: SessionFacts) => boolean): SessionFacts {
    const facts = this.facts(rec, true);
    if (rule(facts)) return facts;
    const why = facts.work === 'unsaved' ? `its last turn is not saved${rec.saveError ? `: ${rec.saveError}` : ''}`
      : facts.work === 'saved' ? 'the runner no longer lists its save'
        : 'Claude is running in it';
    throw new ControlError('bad_request', `session ${rec.sessionId} cannot be freed: ${why}`);
  }

  private async free(params: Record<string, unknown>): Promise<ControlRpcMethods['session.free']['result']> {
    const { sessionId } = this.requireSession(params.sessionId);
    return this.withLock(sessionId, async () => {
      const rec = this.store.getSession(sessionId)!;
      if (!holdsVolumes(rec.state)) return { record: this.view(rec) };
      const facts = this.requireFreeable(rec, canFree);
      this.requireOnline(rec.runnerId);
      return { record: this.view(await this.step('evict', facts, 'requested by the desktop')) };
    });
  }

  /**
   * Archive: whatever is not saved is saved first, and the save file stays for the
   * desktop. If that fails nothing is removed, and the desktop tries again later.
   * force removes everything.
   */
  private async purge(params: Record<string, unknown>): Promise<ControlRpcMethods['session.purge']['result']> {
    const { sessionId } = this.requireSession(params.sessionId);
    const reason = typeof params.reason === 'string' && params.reason ? params.reason : 'unspecified';
    const force = params.force === true;
    const startedAtMs = this.now();
    this.leaveMemoryQueue(sessionId);
    if (!force) await this.endAndSave(sessionId);
    return this.withLock(sessionId, async () => {
      const rec = this.store.getSession(sessionId)!;
      if (rec.state === 'purged' && !(force && rec.save)) return { record: this.view(rec) };
      let facts: SessionFacts;
      try {
        // Force also removes the save file, which only the runner can do.
        if (holdsVolumes(rec.state) || (force && rec.save)) this.requireOnline(rec.runnerId);
        facts = force ? this.facts(rec, true) : this.requireFreeable(rec, canArchive);
      } catch (err) {
        const error = toControlError(err);
        this.recordOperation({ kind: 'session.purge', runnerId: rec.runnerId, sessionId, startedAtMs, reason, outcome: outcomeOf(error.code), error, ...(rec.envKey ? { envKey: rec.envKey } : {}) });
        throw error;
      }
      return { record: this.view(await this.step('purge', facts, reason, { force, startedAtMs })) };
    });
  }

  /** Before archiving: ends a running turn and saves what is not saved. The stop and the save record their own failures. */
  private async endAndSave(sessionId: string): Promise<void> {
    const facts = () => this.facts(this.store.getSession(sessionId)!, true);
    if (facts().work === 'working') {
      await this.withLock(sessionId, async () => {
        const now = facts();
        this.requireOnline(now.runnerId);
        if (now.work === 'working') await this.step('stop', now, 'archived while Claude was running');
      });
    }
    // Outside the lock: a save may take long, and the user may come back to the session meanwhile.
    const ended = facts();
    if (ended.work === 'unsaved' && !isGone(ended)) await this.save(sessionId, 'before archiving');
  }

  // ---------- policy tick ----------

  /** No more passes. Steps in flight end with their connections; nothing waits for them. */
  shutdown(): void {
    this.stopped = true;
    for (const waiter of this.spaceWaiters.values()) waiter.wake();
    for (const waiter of this.memoryQueue.values()) waiter.wake(false);
    for (const { restarting } of this.runtime.values()) clearTimeout(restarting);
    for (const waiter of this.restartWaiters) waiter.wake();
  }

  /**
   * One policy pass: plans now, starts every step at once, and resolves when these
   * steps are done. Passes may overlap: a session with a step in flight is not
   * planned again, and what that step will free counts in the plan.
   */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const runners = this.store.listRunners().map((r) => this.runnerFacts(r.runnerId));
    const actions = planPolicy(this.now(), this.policy, runners, this.sessionFacts(), this.baseFacts());
    await Promise.all(actions.map((action) => (action.kind === 'deleteBase' ? this.executeBaseDelete(action)
      : action.kind === 'endProcess' ? this.endLeftover(action) : this.execute(action))));
  }

  /** Soon, once: after a report that may give the policy something to do. */
  requestTick(): void {
    if (this.tickRequested) return;
    this.tickRequested = true;
    setImmediate(() => {
      this.tickRequested = false;
      void this.tick().catch((err: unknown) => this.log.error(`policy tick failed: ${errorMessage(err)}`, { err: errorMessage(err) }));
    });
  }

  private async executeBaseDelete(action: BaseAction): Promise<void> {
    const { baseId, runnerId, reason } = action;
    const facts = this.baseFacts();
    const base = facts.find((b) => b.baseId === baseId);
    // Re-verify on fresh facts, synchronously with marking it busy: an ensure may have pinned or used it since the plan.
    const still = !!base && base.runnerId === runnerId && !base.busy && base.state === 'ready' && this.link.isOnline(runnerId) && (
      action.forSpace ? canDeleteBaseForSpace(base, this.now(), facts)
        : baseExpiry(base, this.now(), this.policy, facts) !== null);
    if (!still || !base) {
      this.log.info(`skipped deleting base ${baseId}: no longer applies`, { baseId, runnerId });
      return;
    }
    this.baseOps.add(baseId);
    this.freeing.set(baseId, { runnerId, space: { store: base.exclusiveBytes, system: 0 } });
    try {
      this.event('base.deleting', { runnerId, detail: { baseId, reason, repoId: base.repoId, envKey: base.envKey, useCount: base.useCount, lastUsedAt: base.lastUsedAt ?? null, exclusiveBytes: base.exclusiveBytes } });
      const deleteOp = { kind: 'base.delete' as const, runnerId, baseId, envKey: base.envKey, reason, startedAtMs: this.now() };
      let freedBytes: number;
      try {
        ({ freedBytes } = await this.link.call(runnerId, 'base.delete', { baseId }, this.opTimeoutMs));
      } catch (err) {
        const error = toControlError(err);
        const current = this.store.getBase(baseId);
        if (current) this.store.putBase({ ...current, lastError: `base.delete: ${error.message}` });
        this.event('base.delete_failed', { runnerId, detail: { baseId, code: error.code, message: error.message } });
        this.recordOperation({ ...deleteOp, outcome: outcomeOf(error.code), error });
        return;
      }
      this.sizesChanged(runnerId);
      const current = this.store.getBase(baseId);
      if (current) {
        const { lastError: _ignored, ...rest } = current;
        this.store.putBase({ ...rest, state: 'deleted', deletedAt: this.iso(), exclusiveBytes: 0 });
      }
      this.event('base.deleted', { runnerId, detail: { baseId, reason, freedBytes } });
      this.recordOperation({ ...deleteOp, outcome: 'ok', bytes: freedBytes });
      this.log.info(`base.deleted ${baseId} on ${runnerId} (${reason})`, { baseId, runnerId, reason, freedBytes });
    } finally {
      this.freeing.delete(baseId);
      this.baseOps.delete(baseId);
      this.notifyBase(baseId);
    }
  }

  /** The runner saves the turn when its process ends, and the next passes stop the session. */
  private async endLeftover({ runnerId, sessionId, processId, reason }: ProcessAction): Promise<void> {
    const rec = this.store.getSession(sessionId);
    const leftovers = this.leftovers.get(sessionId) ?? [];
    const process = leftovers.find((p) => p.processId === processId);
    if (!rec || !process || !this.link.isOnline(runnerId) || !leftoverReason(this.facts(rec), process, this.policy.idleStopMs)) return;
    // Not again before the next inventory still lists it.
    this.leftovers.set(sessionId, leftovers.filter((p) => p !== process));
    try {
      const { killed } = await this.link.call(runnerId, 'process.kill', { processId, ifUnattachedMs: process.unattachedMs }, this.opTimeoutMs);
      if (killed) this.event('session.leftover_ended', { runnerId, sessionId, detail: { processId, reason, unattachedMs: process.unattachedMs } });
    } catch (err) {
      this.log.warn(`ending the forgotten process ${processId} of ${sessionId} failed: ${errorMessage(err)}`, { sessionId, runnerId, processId, err: errorMessage(err) });
    }
  }

  private async execute(action: SessionAction): Promise<void> {
    const { sessionId, runnerId, kind, reason } = action;
    if (kind === 'save') return this.save(sessionId, reason).catch(() => undefined);
    await this.withLock(sessionId, async () => {
      const rec = this.store.getSession(sessionId);
      const facts = rec && this.facts(rec, true);
      // Re-verify on fresh facts: something may have happened to the session since the plan.
      const still = !!facts && facts.runnerId === runnerId && this.link.isOnline(runnerId) && (
        kind === 'stop' ? (action.early ? canStopEarly(facts, this.now()) : canIdleStop(facts, this.now(), this.policy.idleStopMs))
          : kind === 'slim' ? canSlim(facts) : canEvict(facts));
      if (!still) {
        this.log.info(`skipped ${kind} of ${sessionId}: no longer applies`, { kind, sessionId, runnerId });
        return;
      }
      // A failure is recorded and retried after a pause.
      await this.step(kind, facts, reason).catch(() => undefined);
    });
  }

  /**
   * One step on a session, under its lock, once the caller found that it may run.
   * Rejects with what the runner answered. The save file is left for the desktop
   * unless forced. A purge of a session whose runner is offline, and which has
   * nothing there any more, is only recorded.
   */
  private async step(kind: keyof typeof STEPS, facts: SessionFacts, reason: string, opts: { force?: boolean; startedAtMs?: number } = {}): Promise<StoredSession> {
    const { sessionId, runnerId } = facts;
    const { method, op: opKind, state, events: [intent, done, failed] } = STEPS[kind];
    const hasStore = !!this.store.getRunner(runnerId)?.store;
    const space = sessionSpace(kind, facts, hasStore);
    const op = { kind: opKind, runnerId, sessionId, reason, startedAtMs: opts.startedAtMs ?? this.now(), ...(facts.envKey ? { envKey: facts.envKey } : {}) };
    const keepSave = method === 'session.purge' && !opts.force && !!facts.save;
    this.event(intent, { runnerId, sessionId, detail: { reason, state: facts.state, work: facts.work, bytes: facts.bytes, expectFreedBytes: space.store + space.system, lastActiveAt: facts.lastActiveAt, ...(keepSave ? { keepSave } : {}) } });
    let freedBytes = 0;
    if (this.link.isOnline(runnerId)) {
      if (kind !== 'stop') this.freeing.set(sessionId, { runnerId, space });
      else if (canFree(facts) && !facts.workAhead) this.freeing.set(sessionId, { runnerId, space: sessionSpace('evict', facts, hasStore), stopping: true });
      try {
        const result = await this.link.call(runnerId, method, { sessionId, ...(keepSave ? { keepSave } : {}), ...(kind === 'evict' ? { evict: true } : {}) }, this.opTimeoutMs);
        freedBytes = (result as { freedBytes?: number }).freedBytes ?? 0;
        this.stepRetries.delete(sessionId);
      } catch (err) {
        const error = toControlError(err);
        this.patch(sessionId, (r) => {
          r.lastError = `${method}: ${error.message}`;
        });
        this.noteFailure(this.stepRetries, sessionId);
        this.event(failed, { runnerId, sessionId, detail: { reason, code: error.code, message: error.message } });
        this.recordOperation({ ...op, outcome: outcomeOf(error.code), error });
        throw error;
      } finally {
        this.freeing.delete(sessionId);
        if (kind !== 'stop') this.sizesChanged(runnerId);
      }
    }
    const rec = this.patch(sessionId, (r) => {
      delete r.lastError;
      r.state = state;
      if (kind === 'slim') {
        r.slimmedAt = this.iso();
        r.bytes = { ...r.bytes, docker: 0 };
        return;
      }
      r.processes = 0;
      if (kind === 'stop') {
        r.stoppedAt = this.iso();
        return;
      }
      r[kind === 'evict' ? 'evictedAt' : 'purgedAt'] = this.iso();
      r.bytes = { ws: 0, home: 0, docker: 0 };
      if (opts.force) {
        delete r.save;
        delete r.savedTurn;
      }
    });
    this.event(done, { runnerId, sessionId, detail: { reason, freedBytes } });
    this.recordOperation({ ...op, outcome: 'ok', bytes: freedBytes });
    this.log.info(`${done} ${sessionId} on ${runnerId} (${reason})`, { event: done, sessionId, runnerId, reason, freedBytes });
    // Now it can be slimmed or evicted.
    if (kind === 'stop') this.requestTick();
    return rec;
  }

  // ---------- facts ----------

  private runtimeFor(runnerId: string): RunnerRuntime {
    let rt = this.runtime.get(runnerId);
    if (!rt) {
      rt = { inventorySeq: 0, actionSeq: 0, cleaning: { store: false, budget: false } };
      this.runtime.set(runnerId, rt);
    }
    return rt;
  }

  /** A destructive step ended, well or not: the sizes reported before are not acted on any more. */
  private sizesChanged(runnerId: string): void {
    this.runtimeFor(runnerId).actionSeq = ++this.seq;
  }

  private runnerFacts(runnerId: string): RunnerFacts {
    const rt = this.runtimeFor(runnerId);
    const { store, disk } = this.store.getRunner(runnerId) ?? {};
    const freeing: Space = { store: 0, system: 0 };
    const stopping: Space = { store: 0, system: 0 };
    for (const step of this.freeing.values()) {
      if (step.runnerId !== runnerId) continue;
      const sum = step.stopping ? stopping : freeing;
      sum.store += step.space.store;
      sum.system += step.space.system;
    }
    const holding = this.store.listSessions({ runnerId }).filter((s) => holdsVolumes(s.state) && !isBuilderSession(s.sessionId));
    // Sizes from the records: they already reflect steps finished since the last inventory.
    // Rev 4: shared extents are in nobody's exclusive count, so the store's used bytes stand in for the disks.
    const nimBytes = store
      ? store.used + holding.reduce((n, s) => n + (s.homeInStore ? 0 : s.bytes.home), 0)
      : holding.reduce((n, s) => n + totalBytes(s), 0);
    return {
      runnerId,
      online: this.link.isOnline(runnerId),
      budgetBytes: this.budgetFor(runnerId),
      nimBytes,
      ...(store ? { store: { total: store.total, free: store.free, used: store.used } } : {}),
      ...(disk ? { disk } : {}),
      inventoryFresh: rt.inventorySeq > rt.actionSeq,
      freeing,
      stopping,
      cleaning: rt.cleaning,
      saving: [...this.saves.values()].some((s) => s.runnerId === runnerId),
      ...(rt.outdated ? { outdated: true } : {}),
      ...(rt.restarting ? { restarting: true } : {}),
    };
  }

  private sessionFacts(): SessionFacts[] {
    return this.store.listSessions().filter((s) => !isBuilderSession(s.sessionId)).map((s) => this.facts(s));
  }

  /** locked: the caller holds the session's lock, which then does not make it busy. */
  private facts(rec: StoredSession, locked = false): SessionFacts {
    const { sessionId } = rec;
    const saveRetryAt = this.saveRetries.get(sessionId)?.at;
    const stepRetryAt = this.stepRetries.get(sessionId)?.at;
    const hosted = this.hosted.get(sessionId);
    return {
      ...this.view(rec),
      openChannels: this.link.openChannels(sessionId).filter((op) => op !== 'save.fetch').length,
      busy: this.saves.has(sessionId) || (!locked && this.locks.has(sessionId)),
      ...(this.starting.has(sessionId) ? { starting: true } : {}),
      ...(this.missingSaves.has(sessionId) ? { saveMissing: true } : {}),
      ...(this.leftovers.has(sessionId) ? { leftovers: this.leftovers.get(sessionId) } : {}),
      ...(hosted?.ahead ? { workAhead: true } : {}),
      ...(hosted?.waitingMs !== undefined ? { waitingMs: hosted.waitingMs } : {}),
      ...(this.absent.has(sessionId) ? { absentCount: this.absent.get(sessionId) } : {}),
      ...(saveRetryAt !== undefined ? { saveRetryAt } : {}),
      ...(stepRetryAt !== undefined ? { stepRetryAt } : {}),
    };
  }

  private baseFacts(): BaseFacts[] {
    return this.store.listBases().map((b) => ({ ...b, busy: (this.basePins.get(b.baseId) ?? 0) > 0 || this.baseOps.has(b.baseId) || this.prebuildActive(b.baseId) }));
  }

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.locks.set(sessionId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    }
  }
}

export function toControlError(err: unknown): ControlError {
  if (err instanceof ControlError) return err;
  const e = err as { code?: unknown; message?: unknown };
  const codes: RpcError['code'][] = ['not_found', 'runner_offline', 'runner_full', 'queued', 'restarting', 'save_pending', 'unauthorized', 'bad_request', 'timeout', 'internal'];
  const code = codes.includes(e?.code as RpcError['code']) ? (e.code as RpcError['code']) : 'internal';
  return new ControlError(code, typeof e?.message === 'string' ? e.message : String(err));
}
