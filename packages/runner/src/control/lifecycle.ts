// The control server's authority over session lifecycle (README "Revision 3").
// It keeps the persistent record (store.ts), reconciles it with runner
// inventories, answers control_rpc methods, and runs the policy tick: the plan
// comes from policy.ts, and every step is re-verified under the session's lock
// right before it runs. A destructive step writes its intent event before the
// runner RPC and changes state only on success.
//
// Rev 4 (README "Revision 4"): it also keeps the environment registry and the
// bases on each runner. env.observe schedules prebuilds (one at a time per
// runner, through an internal `pb-<baseId>` builder session that is never
// listed and never subject to session policy), session.ensure clones new and
// slim sessions from a ready base, and the tick deletes unused bases.
//
// Every step that reaches a runner (start, stop, slim, evict, purge, base build
// and delete) is also written to the operations record with its duration,
// outcome and phases (recordOperation), at the point that decides its outcome.
import { randomBytes } from 'node:crypto';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { conversationRole } from '../protocol/transfer.ts';
import type {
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
  RpcError,
  RunnerBaseInfo,
  RunnerInventorySession,
  RunnerRpcMethod,
  RunnerRpcMethods,
  RunnerToControl,
  SessionRepoSpec,
  SessionSetupSpec,
} from '../protocol/messages.ts';
import {
  DEFAULT_STORE_FLOOR,
  baseExpiry,
  builderSessionId,
  canDeleteBaseForBudget,
  canEvict,
  canIdleStop,
  canPurgeLegacy,
  canSlim,
  checkAdmission,
  holdsVolumes,
  isBuilderSession,
  isKitConfirmed,
  planPolicy,
  totalBytes,
  type BaseAction,
  type BaseFacts,
  type PolicyConfig,
  type RunnerFacts,
  type SessionAction,
  type SessionFacts,
} from './policy.ts';
import { errorText, outcomeOf, sanitizeTimings, startSource } from './operations.ts';
import type { ControlStore } from './store.ts';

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
  /** Channels currently open to the session through this control server. */
  openChannels(sessionId: string): number;
}

export interface LifecycleOptions {
  store: ControlStore;
  link: RunnerLink;
  /** Default 15 min. */
  idleStopMs?: number;
  /** Slim a stopped session idle this long, budget or not. Default 24 h; 0 disables. */
  slimAfterMs?: number;
  /** Default 0.85. */
  lowWater?: number;
  /** Budget for runners without their own. Default 48 GB (a runner with about 60 GB usable). */
  defaultBudgetBytes?: number;
  budgets?: Record<string, number>;
  /** session.create through session.ensure. Default 30 min. */
  createTimeoutMs?: number;
  /** stop, slim, purge. Default 5 min. */
  opTimeoutMs?: number;
  /** Activity is persisted at most this often per session (immediately when it un-confirms a kit). Default 2 s. */
  activityWriteMs?: number;
  /** Rev 4: delete a ready base never used this long (and a superseded one unused this long). Default 24 h. */
  baseUnusedTtlMs?: number;
  /** Rev 4: delete a base last used longer ago than this. Default 7 days. */
  baseIdleTtlMs?: number;
  /** Rev 4: fraction of the disk store kept free (admission and budget). Default 0.1. */
  storeFloor?: number;
  /** Every recorded operation, after it is written (the control server's metrics). Must not throw. */
  onOperation?: (op: ControlOperationRecord) => void;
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
/** dc2:<tree sha>:<runtime key>, dcj2:<blob sha>:<runtime key>, default2:<runtime key> (earlier: no runtime key, or ...1); kept loose so the desktop can add schemes. */
const ENV_KEY = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
/** Ids this control server mints; only these are cleaned up when found unknown on a runner. */
const OWN_BASE_ID = /^b-[0-9a-f]{12}$/;
const OWN_BUILDER_ID = /^pb-b-[0-9a-f]{12}$/;
const PREBUILD_BRANCH = 'nimbalyst/prebuild';
/** A failed prebuild is retried for the same commit only after this long. */
const PREBUILD_RETRY_MS = 60 * 60_000;
/** A ready base missing from an inventory is treated as gone only after this long (an inventory may predate its snapshot). */
const BASE_VANISH_GRACE_MS = 5 * 60_000;
const STATES: ControlSessionState[] = ['creating', 'running', 'stopped', 'slim', 'evicted', 'purged', 'failed'];

interface Activity {
  last: number;
  persisted: number;
  confirmedAt: number | null;
}

interface RunnerRuntime {
  lastInventoryAt: number;
  lastActionAt: number;
}

const parseMs = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

function sanitizeBytes(raw: unknown): ControlSessionRecord['bytes'] {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return { ws: n(b.ws), home: n(b.home), docker: n(b.docker) };
}

/** What a runner's report says the tier is. Evicted and purged records only change when the session runs again. */
export function observedState(current: ControlSessionState, host: RunnerInventorySession['hostState'], bytes: ControlSessionRecord['bytes']): ControlSessionState {
  if (host === 'running') return 'running';
  if (!holdsVolumes(current)) return current;
  if (host === 'stopped') return 'stopped';
  return bytes.docker > 0 ? 'stopped' : 'slim';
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
  private readonly idleStopMs: number;
  private readonly slimAfterMs: number;
  private readonly lowWater: number;
  private readonly defaultBudgetBytes: number;
  private readonly budgets: Record<string, number>;
  private readonly createTimeoutMs: number;
  private readonly opTimeoutMs: number;
  private readonly activityWriteMs: number;
  private readonly baseUnusedTtlMs: number | undefined;
  private readonly baseIdleTtlMs: number | undefined;
  private readonly storeFloor: number;
  private readonly onOperation: ((op: ControlOperationRecord) => void) | undefined;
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
  /** Sessions a rev 4 runner reports in the rev 3 layout (absent, zero bytes). */
  private readonly legacy = new Set<string>();
  private readonly legacyReported = new Set<string>();

  /** Session id -> runner id of a lifecycle step in flight (held under the session lock). */
  private readonly inflight = new Map<string, string>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly activity = new Map<string, Activity>();
  private readonly runtime = new Map<string, RunnerRuntime>();
  /** Open channels that save a conversation to the desktop: channel id -> session and open time. */
  private readonly kitExports = new Map<number, { sessionId: string; openedAt: number }>();
  /** Session -> open time of its last save that exited 0: what a confirmation can vouch for. */
  private readonly lastKitExport = new Map<string, number>();
  private ticking: Promise<void> | null = null;
  private tickRequested = false;
  private stopped = false;

  constructor(opts: LifecycleOptions) {
    this.store = opts.store;
    this.link = opts.link;
    this.idleStopMs = opts.idleStopMs ?? 15 * 60_000;
    this.slimAfterMs = opts.slimAfterMs ?? 24 * 60 * 60_000;
    this.lowWater = opts.lowWater ?? 0.85;
    this.defaultBudgetBytes = opts.defaultBudgetBytes ?? DEFAULT_BUDGET_BYTES;
    this.budgets = opts.budgets ?? {};
    this.createTimeoutMs = opts.createTimeoutMs ?? 30 * 60_000;
    this.opTimeoutMs = opts.opTimeoutMs ?? 5 * 60_000;
    this.activityWriteMs = opts.activityWriteMs ?? 2000;
    this.baseUnusedTtlMs = opts.baseUnusedTtlMs;
    this.baseIdleTtlMs = opts.baseIdleTtlMs;
    this.storeFloor = opts.storeFloor ?? DEFAULT_STORE_FLOOR;
    this.onOperation = opts.onOperation;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? noopLogger;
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

  /**
   * Control server start. Activity seen by a previous process is unknown, so
   * every session that may be running counts as active now: a confirmation
   * from before the restart cannot make it evictable. Every runner is offline
   * until it says hello again.
   */
  start(): void {
    const now = this.iso();
    for (const rec of this.store.listSessions()) {
      if (rec.state === 'running' || rec.state === 'creating') this.store.setLastActive(rec.sessionId, now);
    }
    for (const runner of this.store.listRunners()) if (runner.online) this.store.putRunner({ ...runner, online: false });
  }

  // ---------- runner reports ----------

  runnerOnline(runnerId: string, hello: { name: string; daemonVersion?: string; capacity?: Record<string, number> }): void {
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
    this.runtime.set(runnerId, { lastInventoryAt: 0, lastActionAt: this.now() });
    this.event('runner.online', { runnerId, detail: { name: hello.name, daemonVersion: hello.daemonVersion } });
  }

  runnerOffline(runnerId: string): void {
    const rec = this.store.getRunner(runnerId);
    if (rec) this.store.putRunner({ ...rec, online: false, lastSeenAt: this.iso() });
    this.event('runner.offline', { runnerId });
  }

  inventory(runnerId: string, inv: Extract<RunnerToControl, { type: 'inventory' }>): void {
    const items = Array.isArray(inv.sessions) ? inv.sessions : [];
    // Rev 4 runners report their disk store; everything rev 4 below is gated on it.
    const store = validStore(inv.store);
    const seen = new Set<string>();
    const builders = new Set<string>();
    let nimBytes = 0;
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
      seen.add(sessionId);
      homeBytes += bytes.home;
      const processes = typeof item.processes === 'number' && item.processes > 0 ? Math.round(item.processes) : 0;
      const host = item.hostState === 'running' || item.hostState === 'stopped' ? item.hostState : 'absent';
      // The daemon reports a rev 3 session (legacy volumes, no disks) absent with zero bytes.
      if (store && host === 'absent' && totalBytes({ bytes }) === 0) this.legacy.add(sessionId);
      else this.legacy.delete(sessionId);
      const rec = this.store.getSession(sessionId);
      if (!rec) {
        // Created around the control server (a raw session.create) or before it kept state: adopt, unconfirmed.
        const state = observedState('stopped', host, bytes);
        this.store.putSession({ sessionId, runnerId, state, createdAt: this.iso(), lastActiveAt: this.iso(), bytes, processes });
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
      rec.processes = processes;
      if (!this.inflight.has(sessionId)) {
        const next = observedState(rec.state, host, bytes);
        if (next !== rec.state) {
          this.event('session.observed', { runnerId, sessionId, detail: { from: rec.state, to: next, hostState: host } });
          if (next === 'stopped') rec.stoppedAt = this.iso();
          if (next === 'slim') rec.slimmedAt = this.iso();
          rec.state = next;
        }
      }
      this.mergeActivity(rec);
      this.store.putSession(rec);
      if (this.legacy.has(sessionId) && holdsVolumes(rec.state) && !isKitConfirmed(rec) && !this.legacyReported.has(sessionId)) {
        // Purged by the policy only once the desktop confirms its kit; until then its volumes stay.
        this.legacyReported.add(sessionId);
        this.event('session.legacy_unconfirmed', { runnerId, sessionId, detail: { state: rec.state } });
        this.log.warn(`session ${sessionId} on ${runnerId} is in the rev 3 layout and has no confirmed kit; its legacy volumes are kept`, { sessionId, runnerId });
      }
    }
    for (const rec of this.store.listSessions({ runnerId })) {
      if (seen.has(rec.sessionId) || this.inflight.has(rec.sessionId) || !holdsVolumes(rec.state)) continue;
      if (rec.state === 'failed' && totalBytes(rec) === 0 && rec.processes === 0) continue;
      this.event('session.vanished', { runnerId, sessionId: rec.sessionId, detail: { state: rec.state } });
      this.mergeActivity(rec);
      this.store.putSession({ ...rec, state: 'failed', bytes: { ws: 0, home: 0, docker: 0 }, processes: 0, lastError: 'no longer on the runner: its volumes were removed outside the control server' });
    }
    // Rev 4: clones share extents, so the store's used bytes (plus home volumes) is the real footprint.
    if (store) nimBytes = store.used + homeBytes;
    const runner = this.store.getRunner(runnerId);
    if (runner) {
      const disk = inv.disk && typeof inv.disk.total === 'number' && typeof inv.disk.free === 'number' ? { total: inv.disk.total, free: inv.disk.free } : runner.disk;
      this.store.putRunner({ ...runner, nimBytes, ...(disk ? { disk } : {}), ...(store ? { store } : {}), lastSeenAt: this.iso() });
      if (nimBytes > runner.budgetBytes || (store && store.free < this.storeFloor * store.total)) this.requestTick();
    }
    if (store && Array.isArray(inv.bases)) this.reconcileBases(runnerId, inv.bases, builders);
    const rt = this.runtimeFor(runnerId);
    rt.lastInventoryAt = this.now();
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
      this.runtimeFor(runnerId).lastActionAt = this.now();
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
      this.runtimeFor(runnerId).lastActionAt = this.now();
    }).catch(() => undefined);
  }

  runnerEvent(runnerId: string, msg: Extract<RunnerToControl, { type: 'event' }>): void {
    if (typeof msg.kind !== 'string' || !msg.kind) return;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
    const detail = msg.detail && typeof msg.detail === 'object' ? msg.detail : undefined;
    this.event(`runner.${msg.kind}`, { runnerId, ...(sessionId ? { sessionId } : {}), ...(detail ? { detail } : {}) });
  }

  // ---------- activity (from channels the control server forwards) ----------

  channelOpened(channelId: number, sessionId: string, op: string): void {
    if (conversationRole(op) === 'save') this.kitExports.set(channelId, { sessionId, openedAt: this.now() });
    else if (op === 'claude') this.touch(sessionId);
  }

  channelTraffic(sessionId: string, op: string): void {
    if (op === 'claude') this.touch(sessionId);
  }

  channelClosed(channelId: number, sessionId: string, op: string, exitCode: number | null | undefined): void {
    if (op === 'claude') this.touch(sessionId);
    if (conversationRole(op) === 'restore' && exitCode === 0 && this.store.getSession(sessionId)) {
      this.store.setKitImportPending(sessionId, false);
      this.event('kit.imported', { sessionId });
    }
    const exp = this.kitExports.get(channelId);
    this.kitExports.delete(channelId);
    if (exp && exitCode === 0) this.lastKitExport.set(exp.sessionId, exp.openedAt);
  }

  /** Claude traffic. Persisted at most every activityWriteMs, but at once when it un-confirms a kit. */
  touch(sessionId: string): void {
    const now = this.now();
    const a = this.activityFor(sessionId);
    if (!a) return;
    a.last = Math.max(a.last, now);
    if (a.last - a.persisted >= this.activityWriteMs || (a.confirmedAt !== null && a.persisted <= a.confirmedAt)) this.persistActivity(sessionId, a);
  }

  private activityFor(sessionId: string): Activity | null {
    let a = this.activity.get(sessionId);
    if (!a) {
      const rec = this.store.getSession(sessionId);
      if (!rec) return null;
      const last = parseMs(rec.lastActiveAt);
      a = { last, persisted: last, confirmedAt: rec.kitConfirmedAt ? parseMs(rec.kitConfirmedAt) : null };
      this.activity.set(sessionId, a);
    }
    return a;
  }

  private persistActivity(sessionId: string, a: Activity): void {
    this.store.setLastActive(sessionId, this.iso(a.last));
    a.persisted = a.last;
  }

  /** Writes every unpersisted activity; called before anything reads or decides on lastActiveAt. */
  flushActivity(): void {
    for (const [sessionId, a] of this.activity) if (a.last > a.persisted) this.persistActivity(sessionId, a);
  }

  /** Before writing a record read earlier: never let it carry an older lastActiveAt than the cache. */
  private mergeActivity(rec: ControlSessionRecord): void {
    const a = this.activity.get(rec.sessionId);
    if (a && a.last > parseMs(rec.lastActiveAt)) {
      rec.lastActiveAt = this.iso(a.last);
      a.persisted = a.last;
    }
  }

  private markActive(rec: ControlSessionRecord, at: number): void {
    rec.lastActiveAt = this.iso(at);
    const a = this.activity.get(rec.sessionId);
    if (a) {
      a.last = Math.max(a.last, at);
      a.persisted = a.last;
    }
  }

  /** Re-reads the record, applies `fn` and writes it, synchronously, so no await can interleave. */
  private patch(sessionId: string, fn: (rec: ControlSessionRecord) => void): ControlSessionRecord {
    const rec = this.store.getSession(sessionId);
    if (!rec) throw new ControlError('not_found', `no session ${sessionId}`);
    this.mergeActivity(rec);
    fn(rec);
    this.store.putSession(rec);
    return rec;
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
        return this.stateSessions({ ...(runnerId ? { runnerId } : {}), ...(state ? { state: state as ControlSessionState } : {}) }) as R;
      }
      case 'state.events': {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
        const limit = typeof params.limit === 'number' ? params.limit : undefined;
        return this.store.listEvents({ ...(sessionId ? { sessionId } : {}), ...(limit ? { limit } : {}) }) as R;
      }
      case 'session.ensure':
        return (await this.ensure(params)) as R;
      case 'session.kitConfirmed':
        return this.kitConfirmed(params) as R;
      case 'session.setCompleted':
        return this.setCompleted(params) as R;
      case 'session.purge':
        return (await this.purge(params)) as R;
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
    return this.store.listRunners().map((r) => ({ ...r, online: this.link.isOnline(r.runnerId) }));
  }

  stateSessions(filter: { runnerId?: string; state?: ControlSessionState } = {}): ControlSessionRecord[] {
    this.flushActivity();
    return this.store.listSessions(filter).filter((s) => !isBuilderSession(s.sessionId));
  }

  stateEnvironments(filter: { repoId?: string } = {}): ControlEnvironmentRecord[] {
    return this.store.listEnvironments(filter);
  }

  stateBases(filter: { runnerId?: string; includeDeleted?: boolean } = {}): ControlBaseRecord[] {
    return this.store.listBases(filter);
  }

  // ---------- environments and prebuilds (rev 4) ----------

  private observe(params: Record<string, unknown>): ControlRpcMethods['env.observe']['result'] {
    const { runnerId, repoId, envKey, commit } = params;
    if (typeof runnerId !== 'string' || !runnerId) throw new ControlError('bad_request', 'runnerId is required');
    if (typeof repoId !== 'string' || !SHA.test(repoId)) throw new ControlError('bad_request', 'repoId must be a commit sha');
    if (typeof envKey !== 'string' || !ENV_KEY.test(envKey)) throw new ControlError('bad_request', 'envKey must be an environment key such as dc1:<sha>');
    if (typeof commit !== 'string' || !SHA.test(commit)) throw new ControlError('bad_request', 'commit must be a commit sha');
    return { base: this.observeEnv(runnerId, repoId, envKey, commit) };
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
    if (failed && failed.commit === commit && this.now() - parseMs(failed.failedAt ?? failed.createdAt) < PREBUILD_RETRY_MS) return failed;
    if (!this.link.isOnline(runnerId) || !this.store.getRunner(runnerId)?.store?.reflink) return failed;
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

  /** Builder session -> stop -> base.snapshot -> purge the builder (always). Never retries the snapshot. */
  private async runPrebuild(baseId: string): Promise<void> {
    const base = this.store.getBase(baseId);
    if (!base || base.state !== 'building') return;
    const { runnerId } = base;
    const builder = builderSessionId(baseId);
    const started = this.now();
    let error: ControlError | null = null;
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
      if (!this.link.isOnline(runnerId)) throw new ControlError('runner_offline', `runner ${runnerId} is not connected`);
      const setup: SessionSetupSpec = { repo: { repoId: base.repoId, baseSha: base.commit, branch: PREBUILD_BRANCH } };
      const created = await timed('runner_create', () => this.link.call(runnerId, 'session.create', { sessionId: builder, setup }, this.createTimeoutMs));
      runnerPhases = sanitizeTimings(created?.timings) ?? {};
      await timed('runner_stop', () => this.link.call(runnerId, 'session.stop', { sessionId: builder }, this.opTimeoutMs));
      // Not idempotent: a lost reply is settled by the inventory (bases[]), never by a retry.
      ({ bytes } = await timed('base_snapshot', () => this.link.call(runnerId, 'base.snapshot', { sessionId: builder, baseId }, this.opTimeoutMs)));
    } catch (err) {
      error = toControlError(err);
    }
    try {
      await timed('builder_purge', () => this.link.call(runnerId, 'session.purge', { sessionId: builder }, this.opTimeoutMs));
    } catch (err) {
      const e = toControlError(err);
      // The next inventory that lists the builder purges it again.
      this.event('base.builder_purge_failed', { runnerId, sessionId: builder, detail: { baseId, code: e.code, message: e.message } });
    }
    this.runtimeFor(runnerId).lastActionAt = this.now();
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
        this.store.putBase({ ...current, state: 'failed', failedAt: this.iso(), lastError: `${error.code}: ${error.message}` });
        this.event('base.failed', { runnerId, sessionId: builder, detail: { baseId, code: error.code, message: error.message, seconds } });
        this.log.warn(`prebuild of ${baseId} on ${runnerId} failed: ${error.message}`, { baseId, runnerId, code: error.code, err: error.message, seconds });
      }
    }
    this.notifyBase(baseId);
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
   * Only a new session waits: for a base being built, or for a prebuild it
   * starts itself, up to the create timeout; then it is created cold.
   */
  private async chooseBase(runnerId: string, sessionId: string, repo: SessionRepoSpec & { envKey: string }, isNew: boolean): Promise<{ baseId?: string; waitedMs?: number }> {
    if (!this.store.getRunner(runnerId)?.store?.reflink) return {};
    const ready = (): ControlBaseRecord | undefined =>
      this.store.listBases({ runnerId, repoId: repo.repoId, envKey: repo.envKey }).find((b) => b.state === 'ready' && !this.baseOps.has(b.baseId));
    let base = ready();
    let waitedMs: number | undefined;
    if (!base && isNew) {
      const pending = this.observeEnv(runnerId, repo.repoId, repo.envKey, repo.baseSha);
      if (pending?.state === 'building') {
        const started = this.now();
        this.event('session.waiting_for_base', { runnerId, sessionId, detail: { baseId: pending.baseId, envKey: repo.envKey } });
        const done = await this.waitForBase(pending.baseId, this.createTimeoutMs);
        waitedMs = Math.max(0, this.now() - started);
        this.event('session.waited_for_base', { runnerId, sessionId, detail: { baseId: pending.baseId, state: done?.state ?? null, seconds: Math.round(waitedMs / 1000) } });
      }
      base = ready();
    }
    const waited = waitedMs !== undefined ? { waitedMs } : {};
    if (!base) return waited;
    this.pinBase(base.baseId);
    return { baseId: base.baseId, ...waited };
  }

  private async ensure(params: Record<string, unknown>): Promise<ControlRpcMethods['session.ensure']['result']> {
    const sessionId = requireSessionId(params.sessionId);
    if (isBuilderSession(sessionId)) throw new ControlError('bad_request', 'session ids starting with pb- are reserved for prebuilds');
    const runnerId = params.runnerId;
    if (typeof runnerId !== 'string' || !runnerId) throw new ControlError('bad_request', 'runnerId is required');
    const repo = validateRepo(params.repo);
    const image = params.image;
    if (image !== undefined && (typeof image !== 'string' || !image)) throw new ControlError('bad_request', 'image must be a string');
    if (!this.link.isOnline(runnerId)) throw new ControlError('runner_offline', `runner ${runnerId} is not connected`);

    const requestedAt = this.now();
    return this.withLock(sessionId, runnerId, async () => {
      // Control server phases; the runner's timings are merged under them.
      const phases: Record<string, number> = {};
      const lockWait = this.now() - requestedAt;
      if (lockWait > 0) phases.lock_wait = lockWait;
      this.flushActivity();
      const prior = this.store.getSession(sessionId);
      if (prior && prior.runnerId !== runnerId && holdsVolumes(prior.state) && prior.state !== 'failed') {
        throw new ControlError('bad_request', `session ${sessionId} lives on runner ${prior.runnerId}`);
      }
      const isNew = !prior || !holdsVolumes(prior.state) || prior.runnerId !== runnerId || (prior.state === 'failed' && totalBytes(prior) === 0);
      const everRan = !!prior && (prior.kitSeq !== undefined || prior.state !== 'creating');
      const source = (cloned: boolean, waitedForBase: boolean): ControlStartSource =>
        startSource({ priorState: prior?.state ?? null, isNew, everRan, cloned, waitedForBase });
      const startOp = { kind: 'session.start' as const, runnerId, sessionId, startedAtMs: requestedAt, ...(repo?.envKey ? { envKey: repo.envKey } : {}) };
      if (isNew) {
        const admission = checkAdmission(this.runnerFacts(runnerId), this.sessionFacts(), this.lowWater, { bases: this.baseFacts(), now: this.now(), storeFloor: this.storeFloor });
        if (!admission.ok) {
          this.event('admission.refused', { runnerId, sessionId, detail: { usedBytes: admission.usedBytes, projectedBytes: admission.projectedBytes, budgetBytes: admission.budgetBytes, unconfirmed: admission.unconfirmed, ...(admission.storeFreeBytes !== undefined ? { storeFreeBytes: admission.storeFreeBytes } : {}) } });
          const error = new ControlError('runner_full', admission.message);
          this.recordOperation({ ...startOp, outcome: 'refused', source: source(false, false), phases, error });
          throw error;
        }
      }
      const now = this.now();
      const rec: ControlSessionRecord = prior
        ? { ...prior }
        : { sessionId, runnerId, state: 'creating', createdAt: this.iso(now), lastActiveAt: this.iso(now), bytes: { ws: 0, home: 0, docker: 0 }, processes: 0 };
      rec.runnerId = runnerId;
      rec.state = 'creating';
      if (repo) {
        rec.repoId = repo.repoId;
        rec.baseSha = repo.baseSha;
        rec.branch = repo.branch;
        if (repo.envKey) rec.envKey = repo.envKey;
      }
      delete rec.lastError;
      this.markActive(rec, now);
      this.store.putSession(rec);
      // A rebuild stays "rebuilt" until a kit.import succeeds, even across a failed create, a lost reply or a retry.
      if (everRan && isNew) this.store.setKitImportPending(sessionId, true);

      // Rev 4: a ready base for the environment. The daemon clones only missing disks (all of a new
      // session, docker.img of a slim one) and ignores fromBase for a host that still exists.
      const chosen = repo?.envKey ? await this.chooseBase(runnerId, sessionId, repo as SessionRepoSpec & { envKey: string }, isNew) : {};
      const fromBase = chosen.baseId;
      if (chosen.waitedMs !== undefined) phases.base_wait = chosen.waitedMs;
      let session: RunnerRpcMethods['session.create']['result'];
      const createStart = this.now();
      try {
        session = await this.link.call(runnerId, 'session.create', { sessionId, setup: setupSpec(repo, image as string | undefined), ...(fromBase ? { fromBase } : {}) }, this.createTimeoutMs);
      } catch (err) {
        const error = toControlError(err);
        phases.runner_create = Math.max(0, this.now() - createStart);
        // A timed-out create may still finish on the runner; inventory settles the state.
        this.patch(sessionId, (r) => {
          if (error.code !== 'timeout') r.state = 'failed';
          r.lastError = `session.create: ${error.message}`;
        });
        this.event('session.create_failed', { runnerId, sessionId, detail: { code: error.code, message: error.message, ...(fromBase ? { fromBase } : {}) } });
        this.recordOperation({ ...startOp, outcome: outcomeOf(error.code), source: source(!!fromBase, chosen.waitedMs !== undefined), phases, error, ...(fromBase ? { baseId: fromBase } : {}) });
        throw error;
      } finally {
        if (fromBase) this.unpinBase(fromBase);
      }
      phases.runner_create = Math.max(0, this.now() - createStart);
      if (everRan && session.freshWorkspace === true) this.store.setKitImportPending(sessionId, true);
      const rebuilt = this.store.isKitImportPending(sessionId);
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
        this.markActive(r, this.now());
      });
      this.event(!prior ? 'session.created' : rebuilt ? 'session.rebuilt' : 'session.started', { runnerId, sessionId, detail: { from: prior?.state ?? null, repo: repo ?? null, ...(cloned ? { fromBase: cloned } : {}) } });
      this.recordOperation({
        ...startOp, outcome: 'ok', source: source(!!cloned, chosen.waitedMs !== undefined),
        phases: { ...sanitizeTimings(session.timings), ...phases }, ...(cloned ? { baseId: cloned } : {}),
      });
      return { session, record, rebuilt };
    });
  }

  private kitConfirmed(params: Record<string, unknown>): ControlRpcMethods['session.kitConfirmed']['result'] {
    const sessionId = requireSessionId(params.sessionId);
    const { kitSeq, checkpointSha } = params;
    if (typeof kitSeq !== 'number' || !Number.isSafeInteger(kitSeq) || kitSeq < 0) throw new ControlError('bad_request', 'kitSeq must be a non-negative integer');
    if (checkpointSha !== undefined && (typeof checkpointSha !== 'string' || !SHA.test(checkpointSha))) throw new ControlError('bad_request', 'checkpointSha must be a commit sha');
    this.flushActivity();
    const current = this.store.getSession(sessionId);
    if (!current) throw new ControlError('not_found', `no session ${sessionId}`);
    if (current.kitSeq !== undefined && kitSeq < current.kitSeq) return { record: current }; // a late, older confirmation
    // The kit can only vouch for what happened before its export started.
    const exportedAt = this.lastKitExport.get(sessionId);
    const basis = exportedAt ?? this.now();
    const record = this.patch(sessionId, (r) => {
      const prev = r.kitConfirmedAt ? parseMs(r.kitConfirmedAt) : 0;
      const at = Math.max(prev, basis);
      r.kitSeq = kitSeq;
      r.kitConfirmedAt = this.iso(at);
      if (checkpointSha !== undefined) r.checkpointSha = checkpointSha as string;
      const a = this.activityFor(sessionId);
      if (a) a.confirmedAt = at;
    });
    this.event('kit.confirmed', { runnerId: record.runnerId, sessionId, detail: { kitSeq, checkpointSha: checkpointSha ?? null, confirmedAt: record.kitConfirmedAt, basis: exportedAt !== undefined ? 'kit.export' : 'now' } });
    return { record };
  }

  private setCompleted(params: Record<string, unknown>): ControlRpcMethods['session.setCompleted']['result'] {
    const sessionId = requireSessionId(params.sessionId);
    const { completed } = params;
    if (typeof completed !== 'boolean') throw new ControlError('bad_request', 'completed must be a boolean');
    const current = this.store.getSession(sessionId);
    if (!current) throw new ControlError('not_found', `no session ${sessionId}`);
    if (current.completed === completed) return { record: current };
    const record = this.patch(sessionId, (r) => {
      r.completed = completed;
    });
    this.event(completed ? 'session.completed' : 'session.reopened', { runnerId: record.runnerId, sessionId });
    return { record };
  }

  private async purge(params: Record<string, unknown>): Promise<ControlRpcMethods['session.purge']['result']> {
    const sessionId = requireSessionId(params.sessionId);
    const reason = typeof params.reason === 'string' && params.reason ? params.reason : 'unspecified';
    const existing = this.store.getSession(sessionId);
    if (!existing) throw new ControlError('not_found', `no session ${sessionId}`);
    const requestedAt = this.now();
    return this.withLock(sessionId, existing.runnerId, async () => {
      this.flushActivity();
      const rec = this.store.getSession(sessionId)!;
      if (rec.state === 'purged') return { record: rec };
      const { runnerId } = rec;
      const purgeOp = { kind: 'session.purge' as const, runnerId, sessionId, startedAtMs: requestedAt, reason, ...(rec.envKey ? { envKey: rec.envKey } : {}) };
      if (!this.link.isOnline(runnerId)) {
        if (holdsVolumes(rec.state)) {
          const error = new ControlError('runner_offline', `runner ${runnerId} is not connected; session ${sessionId} still has volumes there`);
          this.recordOperation({ ...purgeOp, outcome: 'failed', error });
          throw error;
        }
        const record = this.patch(sessionId, (r) => {
          r.state = 'purged';
          r.purgedAt = this.iso();
        });
        this.event('session.purged', { runnerId, sessionId, detail: { reason, freedBytes: 0, runnerOffline: true } });
        this.recordOperation({ ...purgeOp, outcome: 'ok', bytes: 0 });
        return { record };
      }
      this.event('session.purging', { runnerId, sessionId, detail: { reason, state: rec.state, bytes: rec.bytes } });
      let freedBytes: number;
      try {
        ({ freedBytes } = await this.link.call(runnerId, 'session.purge', { sessionId }, this.opTimeoutMs));
      } catch (err) {
        const error = toControlError(err);
        this.patch(sessionId, (r) => {
          r.lastError = `session.purge: ${error.message}`;
        });
        this.event('session.purge_failed', { runnerId, sessionId, detail: { reason, code: error.code, message: error.message } });
        this.recordOperation({ ...purgeOp, outcome: outcomeOf(error.code), error });
        throw error;
      }
      this.runtimeFor(runnerId).lastActionAt = this.now();
      const record = this.patch(sessionId, (r) => {
        r.state = 'purged';
        r.purgedAt = this.iso();
        r.bytes = { ws: 0, home: 0, docker: 0 };
        r.processes = 0;
        delete r.lastError;
      });
      this.event('session.purged', { runnerId, sessionId, detail: { reason, freedBytes } });
      this.recordOperation({ ...purgeOp, outcome: 'ok', bytes: freedBytes });
      return { record };
    });
  }

  // ---------- policy tick ----------

  /** No more ticks; resolves when the one in progress (if any) is done. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.ticking?.catch(() => undefined);
  }

  /** Runs one policy pass. Concurrent calls share the pass in progress. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Soon, once: after an inventory over budget. */
  requestTick(): void {
    if (this.tickRequested) return;
    this.tickRequested = true;
    setImmediate(() => {
      this.tickRequested = false;
      void this.tick().catch((err: unknown) => this.log.error(`policy tick failed: ${errorMessage(err)}`, { err: errorMessage(err) }));
    });
  }

  private policyConfig(): PolicyConfig {
    return {
      idleStopMs: this.idleStopMs,
      slimAfterMs: this.slimAfterMs,
      lowWater: this.lowWater,
      storeFloor: this.storeFloor,
      ...(this.baseUnusedTtlMs !== undefined ? { baseUnusedTtlMs: this.baseUnusedTtlMs } : {}),
      ...(this.baseIdleTtlMs !== undefined ? { baseIdleTtlMs: this.baseIdleTtlMs } : {}),
    };
  }

  private async runTick(): Promise<void> {
    this.flushActivity();
    const runners = this.store.listRunners().map((r) => this.runnerFacts(r.runnerId));
    const actions = planPolicy(this.now(), this.policyConfig(), runners, this.sessionFacts(), this.baseFacts());
    for (const action of actions) {
      if (this.stopped) return;
      if (action.kind === 'deleteBase') await this.executeBaseDelete(action);
      else await this.execute(action);
    }
  }

  private async executeBaseDelete(action: BaseAction): Promise<void> {
    const { baseId, runnerId, reason } = action;
    const facts = this.baseFacts();
    const base = facts.find((b) => b.baseId === baseId);
    // Re-verify on fresh facts, synchronously with marking it busy: an ensure may have pinned or used it since the plan.
    const still = !!base && base.runnerId === runnerId && !base.busy && base.state === 'ready' && this.link.isOnline(runnerId) && (
      action.budget ? canDeleteBaseForBudget(base, this.now())
        : baseExpiry(base, this.now(), this.policyConfig(), facts.filter((b) => b.runnerId === runnerId)) !== null);
    if (!still || !base) {
      this.log.info(`skipped deleting base ${baseId}: no longer applies`, { baseId, runnerId });
      return;
    }
    this.baseOps.add(baseId);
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
      this.runtimeFor(runnerId).lastActionAt = this.now();
      const current = this.store.getBase(baseId);
      if (current) {
        const { lastError: _ignored, ...rest } = current;
        this.store.putBase({ ...rest, state: 'deleted', deletedAt: this.iso(), exclusiveBytes: 0 });
      }
      this.event('base.deleted', { runnerId, detail: { baseId, reason, freedBytes } });
      this.recordOperation({ ...deleteOp, outcome: 'ok', bytes: freedBytes });
      this.log.info(`base.deleted ${baseId} on ${runnerId} (${reason})`, { baseId, runnerId, reason, freedBytes });
    } finally {
      this.baseOps.delete(baseId);
      this.notifyBase(baseId);
    }
  }

  private async execute(action: SessionAction): Promise<void> {
    const { sessionId, runnerId, kind } = action;
    if (this.inflight.has(sessionId)) return;
    await this.withLock(sessionId, runnerId, async () => {
      this.flushActivity();
      const facts = this.sessionFacts().find((s) => s.sessionId === sessionId);
      // Re-verify on fresh facts: the plan may be a few awaits old.
      const still = !!facts && facts.runnerId === runnerId && this.link.isOnline(runnerId) && (
        kind === 'stop' ? canIdleStop({ ...facts, busy: false }, this.now(), this.idleStopMs)
          : kind === 'slim' ? canSlim({ ...facts, busy: false })
            : canEvict({ ...facts, busy: false }) || canPurgeLegacy({ ...facts, busy: false }));
      if (!still || !facts) {
        this.log.info(`skipped ${kind} of ${sessionId}: no longer applies`, { kind, sessionId, runnerId });
        return;
      }
      const names = {
        stop: ['session.stopping', 'session.stopped', 'session.stop_failed', 'session.stop'],
        slim: ['session.slimming', 'session.slimmed', 'session.slim_failed', 'session.slim'],
        evict: ['session.evicting', 'session.evicted', 'session.evict_failed', 'session.purge'],
      } as const;
      const [intent, done, failed, method] = names[kind];
      this.event(intent, { runnerId, sessionId, detail: { reason: action.reason, expectFreedBytes: action.expectFreedBytes, bytes: facts.bytes, lastActiveAt: facts.lastActiveAt, kitConfirmedAt: facts.kitConfirmedAt ?? null } });
      const opKinds = { stop: 'session.stop', slim: 'session.slim', evict: 'session.evict' } as const;
      const stepOp = { kind: opKinds[kind], runnerId, sessionId, reason: action.reason, startedAtMs: this.now(), ...(facts.envKey ? { envKey: facts.envKey } : {}) };
      let result: { freedBytes?: number; stopped?: boolean };
      try {
        result = (await this.link.call(runnerId, method, { sessionId }, this.opTimeoutMs)) as { freedBytes?: number; stopped?: boolean };
      } catch (err) {
        const error = toControlError(err);
        this.patch(sessionId, (r) => {
          r.lastError = `${method}: ${error.message}`;
        });
        this.event(failed, { runnerId, sessionId, detail: { code: error.code, message: error.message } });
        this.recordOperation({ ...stepOp, outcome: outcomeOf(error.code), error });
        return;
      }
      this.runtimeFor(runnerId).lastActionAt = this.now();
      this.patch(sessionId, (r) => {
        delete r.lastError;
        if (kind === 'stop') {
          r.state = 'stopped';
          r.stoppedAt = this.iso();
          r.processes = 0;
        } else if (kind === 'slim') {
          r.state = 'slim';
          r.slimmedAt = this.iso();
          r.bytes = { ...r.bytes, docker: 0 };
        } else {
          r.state = 'evicted';
          r.evictedAt = this.iso();
          r.bytes = { ws: 0, home: 0, docker: 0 };
        }
      });
      this.event(done, { runnerId, sessionId, detail: { reason: action.reason, freedBytes: result.freedBytes ?? 0 } });
      this.recordOperation({ ...stepOp, outcome: 'ok', bytes: result.freedBytes ?? 0 });
      this.log.info(`${done} ${sessionId} on ${runnerId} (${action.reason})`, { event: done, sessionId, runnerId, reason: action.reason, freedBytes: result.freedBytes ?? 0 });
    });
  }

  // ---------- facts ----------

  private runtimeFor(runnerId: string): RunnerRuntime {
    let rt = this.runtime.get(runnerId);
    if (!rt) {
      rt = { lastInventoryAt: 0, lastActionAt: 0 };
      this.runtime.set(runnerId, rt);
    }
    return rt;
  }

  private runnerFacts(runnerId: string): RunnerFacts {
    const rt = this.runtimeFor(runnerId);
    const store = this.store.getRunner(runnerId)?.store;
    const holding = this.store.listSessions({ runnerId }).filter((s) => holdsVolumes(s.state) && !isBuilderSession(s.sessionId));
    // Sizes from the records: they already reflect steps finished since the last inventory.
    // Rev 4: shared extents are in nobody's exclusive count, so the store's used bytes stand in for the disks.
    const nimBytes = store
      ? store.used + holding.reduce((n, s) => n + s.bytes.home, 0)
      : holding.reduce((n, s) => n + totalBytes(s), 0);
    return {
      runnerId,
      online: this.link.isOnline(runnerId),
      budgetBytes: this.budgetFor(runnerId),
      nimBytes,
      ...(store ? { store: { total: store.total, free: store.free, used: store.used } } : {}),
      inventoryFresh: rt.lastInventoryAt > 0 && rt.lastInventoryAt >= rt.lastActionAt,
      busy: [...this.inflight.values()].includes(runnerId),
    };
  }

  private sessionFacts(): SessionFacts[] {
    return this.store.listSessions()
      .filter((s) => !isBuilderSession(s.sessionId))
      .map((s) => ({ ...s, openChannels: this.link.openChannels(s.sessionId), busy: this.inflight.has(s.sessionId), ...(this.legacy.has(s.sessionId) ? { legacy: true } : {}) }));
  }

  private baseFacts(): BaseFacts[] {
    return this.store.listBases().map((b) => ({ ...b, busy: (this.basePins.get(b.baseId) ?? 0) > 0 || this.baseOps.has(b.baseId) || this.prebuildActive(b.baseId) }));
  }

  private async withLock<T>(sessionId: string, runnerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.locks.set(sessionId, tail);
    await prev;
    this.inflight.set(sessionId, runnerId);
    try {
      return await fn();
    } finally {
      this.inflight.delete(sessionId);
      release();
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    }
  }
}

export function toControlError(err: unknown): ControlError {
  if (err instanceof ControlError) return err;
  const e = err as { code?: unknown; message?: unknown };
  const codes: RpcError['code'][] = ['not_found', 'runner_offline', 'runner_full', 'unauthorized', 'bad_request', 'timeout', 'internal'];
  const code = codes.includes(e?.code as RpcError['code']) ? (e.code as RpcError['code']) : 'internal';
  return new ControlError(code, typeof e?.message === 'string' ? e.message : String(err));
}
