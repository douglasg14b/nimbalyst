// Lifecycle policy as pure functions: facts in, plan out (README "Tiers and
// policy"). This path deletes session volumes, so every rule that protects
// data lives here and is unit-tested:
// - only stopped or slim sessions are slimmed or evicted, never one with a live
//   process, an open channel or a lifecycle step in flight;
// - eviction needs a confirmed kit (kitConfirmedAt >= lastActiveAt);
// - nothing destructive is planned for a runner that is offline, busy, or whose
//   inventory predates its last lifecycle step (its sizes could be stale);
// - budget work stops at lowWater x budget.
// Rev 4 adds bases: prebuild builder sessions (`pb-*`) are exempt from every
// session rule; ready bases are deleted when unused, idle or superseded, and
// under budget pressure only after sessions were slimmed and evicted; a
// building base is never deleted.
import type { ControlBaseRecord, ControlSessionRecord } from '../protocol/messages.ts';

export interface PolicyConfig {
  idleStopMs: number;
  /** A stopped session idle this long is slimmed regardless of the budget. 0 or omitted: only under budget pressure. */
  slimAfterMs?: number;
  /** Eviction stops once usage is at or below lowWater x budget. */
  lowWater: number;
  /** A ready base never used this long after it became ready is deleted; also the grace of a superseded base. Default 24 h. */
  baseUnusedTtlMs?: number;
  /** A base whose last use is older than this is deleted. Default 7 days. */
  baseIdleTtlMs?: number;
  /** Rev 4 runners: keep at least this fraction of the disk store free (admission and budget). Default 0.1. */
  storeFloor?: number;
}

export const DEFAULT_BASE_UNUSED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_BASE_IDLE_TTL_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_STORE_FLOOR = 0.1;
/** Under budget pressure, a ready base not used for this long may be deleted (after every evictable session). */
const BASE_BUDGET_IDLE_MS = 60 * 60_000;
/** ...and only when that frees at least this share of it. The rest is shared with sessions and stays on disk, while the next prebuild costs all of it again. */
const BASE_BUDGET_MIN_FREED = 0.5;

export interface RunnerFacts {
  runnerId: string;
  online: boolean;
  budgetBytes: number;
  /** Bytes the runner holds for Nimbalyst: store used plus home volumes (rev 4), or all session volumes (rev 3). */
  nimBytes: number;
  /** Rev 4: the disk store from the last inventory. Sparse disks overcommit it, hence the free-space floor. */
  store?: { total: number; free: number; used: number };
  /** An inventory arrived after the runner's last lifecycle step finished. */
  inventoryFresh: boolean;
  /** A lifecycle step is in flight on this runner. */
  busy: boolean;
}

export interface SessionFacts extends ControlSessionRecord {
  /** Channels the control server has open to this session right now. */
  openChannels: number;
  /** A lifecycle step (ensure, stop, slim, evict, purge) is in flight for it. */
  busy: boolean;
  /** Rev 4 runner reports it in the rev 3 layout (absent, zero bytes): only its legacy volumes are left. */
  legacy?: boolean;
}

export interface BaseFacts extends ControlBaseRecord {
  /** A session.ensure is about to clone from it, or a step on it is in flight. */
  busy: boolean;
}

export type PolicyActionKind = 'stop' | 'slim' | 'evict' | 'deleteBase';

export interface SessionAction {
  kind: 'stop' | 'slim' | 'evict';
  runnerId: string;
  sessionId: string;
  reason: string;
  /** Bytes the plan expects this step to free (0 for stop). */
  expectFreedBytes: number;
}

export interface BaseAction {
  kind: 'deleteBase';
  runnerId: string;
  baseId: string;
  reason: string;
  expectFreedBytes: number;
  /** Planned for the budget (not a TTL): re-verified with canDeleteBaseForBudget. */
  budget?: true;
}

export type PolicyAction = SessionAction | BaseAction;

const ms = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

/** Prebuild builder sessions: internal to the control server, never listed, exempt from every session rule. */
export function isBuilderSession(sessionId: string): boolean {
  return sessionId.startsWith('pb-');
}

export function builderSessionId(baseId: string): string {
  return `pb-${baseId}`;
}

export function totalBytes(s: Pick<ControlSessionRecord, 'bytes'>): number {
  return s.bytes.ws + s.bytes.home + s.bytes.docker;
}

/** The desktop holds everything the session did: evictable. */
export function isKitConfirmed(s: Pick<ControlSessionRecord, 'kitConfirmedAt' | 'lastActiveAt'>): boolean {
  const confirmed = ms(s.kitConfirmedAt);
  const active = ms(s.lastActiveAt);
  return Number.isFinite(confirmed) && Number.isFinite(active) && confirmed >= active;
}

/** No process, no channel, nothing in flight: safe to touch its volumes. */
function quiet(s: SessionFacts): boolean {
  return !s.busy && s.processes === 0 && s.openChannels === 0;
}

/** States whose volumes are (or may be) on the runner. */
export function holdsVolumes(state: ControlSessionRecord['state']): boolean {
  return state !== 'evicted' && state !== 'purged';
}

export function canSlim(s: SessionFacts): boolean {
  return s.state === 'stopped' && quiet(s) && s.bytes.docker > 0;
}

export function canEvict(s: SessionFacts): boolean {
  return (s.state === 'stopped' || s.state === 'slim') && quiet(s) && isKitConfirmed(s) && totalBytes(s) > 0;
}

/** Timed slim: a stopped session nobody has used for slimAfterMs. */
export function canSlimAfterIdle(s: SessionFacts, now: number, slimAfterMs: number): boolean {
  return canSlim(s) && now - ms(s.lastActiveAt) > slimAfterMs;
}

export function canIdleStop(s: SessionFacts, now: number, idleStopMs: number): boolean {
  return s.state === 'running' && quiet(s) && now - ms(s.lastActiveAt) > idleStopMs;
}

/**
 * A rev 3 session on a rev 4 runner: nothing usable is left, only legacy
 * volumes (about 700 MB). Purged once the desktop holds its kit; the next turn
 * rebuilds it. Its zero byte count is why canEvict does not cover it.
 */
export function canPurgeLegacy(s: SessionFacts): boolean {
  return !!s.legacy && (s.state === 'stopped' || s.state === 'slim') && quiet(s) && isKitConfirmed(s);
}

/** When a base was last useful: its last clone, else when it became ready. */
export function baseLastUse(b: Pick<ControlBaseRecord, 'lastUsedAt' | 'readyAt' | 'createdAt'>): number {
  return ms(b.lastUsedAt ?? b.readyAt ?? b.createdAt);
}

/** The runner has a newer ready base of the same repo (its dev container changed since). */
function isSuperseded(b: BaseFacts, bases: BaseFacts[]): boolean {
  const readyAt = ms(b.readyAt ?? b.createdAt);
  return bases.some((o) => o.baseId !== b.baseId && o.runnerId === b.runnerId && o.repoId === b.repoId && o.state === 'ready' && ms(o.readyAt ?? o.createdAt) > readyAt);
}

/** Under budget pressure: ready, nothing about to clone from it, not used in the last hour, and deleting it frees most of it. */
export function canDeleteBaseForBudget(b: BaseFacts, now: number): boolean {
  return b.state === 'ready' && !b.busy && now - baseLastUse(b) > BASE_BUDGET_IDLE_MS
    && b.exclusiveBytes > 0 && b.exclusiveBytes >= BASE_BUDGET_MIN_FREED * b.bytes;
}

/**
 * Why a base should be deleted now, or null. Only ready bases that nothing is
 * about to clone from:
 * - never used for baseUnusedTtlMs after it became ready;
 * - last used more than baseIdleTtlMs ago;
 * - superseded (a newer ready base of the same repo on the same runner) and not used for baseUnusedTtlMs.
 */
export function baseExpiry(b: BaseFacts, now: number, config: Pick<PolicyConfig, 'baseUnusedTtlMs' | 'baseIdleTtlMs'>, bases: BaseFacts[]): string | null {
  if (b.state !== 'ready' || b.busy) return null;
  const unusedTtl = config.baseUnusedTtlMs ?? DEFAULT_BASE_UNUSED_TTL_MS;
  const idleTtl = config.baseIdleTtlMs ?? DEFAULT_BASE_IDLE_TTL_MS;
  const readyAt = ms(b.readyAt ?? b.createdAt);
  if (b.useCount === 0 && now - readyAt > unusedTtl) return `unused: never used in ${unusedTtl} ms`;
  if (b.lastUsedAt && now - ms(b.lastUsedAt) > idleTtl) return `idle: not used for ${idleTtl} ms`;
  if (isSuperseded(b, bases) && now - baseLastUse(b) > unusedTtl) return `superseded: a newer base of the repo exists and this one was not used for ${unusedTtl} ms`;
  return null;
}

type BudgetRunner = Pick<RunnerFacts, 'runnerId' | 'budgetBytes' | 'nimBytes' | 'store'>;
interface BudgetOptions {
  /** Ready bases may be deleted once no session is left to slim or evict. */
  bases?: BaseFacts[];
  now?: number;
  storeFloor?: number;
}

function storeFloorBytes(runner: BudgetRunner, storeFloor: number | undefined): number {
  return runner.store ? (storeFloor ?? DEFAULT_STORE_FLOOR) * runner.store.total : 0;
}

/**
 * Budget steps for one runner, until usage is at or below lowWater x budget and
 * the disk store is back above its free-space floor. Least recently used first
 * within each step:
 * 1. sessions marked complete: slim the stopped ones, then evict the
 *    kit-confirmed stopped or slim ones;
 * 2. the same for every other session;
 * 3. ready bases (rev 4, canDeleteBaseForBudget), superseded ones first. They
 *    come last because an evicted session is rebuilt from its base in seconds,
 *    while a deleted base has to be built again.
 * Returns the steps and the usage they would leave.
 */
export function planBudget(runner: BudgetRunner, sessions: SessionFacts[], lowWater: number, opts: BudgetOptions = {}): { actions: PolicyAction[]; projectedBytes: number } {
  let used = runner.nimBytes;
  const actions: PolicyAction[] = [];
  const floorDeficit = runner.store ? Math.max(0, storeFloorBytes(runner, opts.storeFloor) - runner.store.free) : 0;
  const overBudget = used > runner.budgetBytes;
  if (!overBudget && floorDeficit <= 0) return { actions, projectedBytes: used };
  const target = Math.min(overBudget ? lowWater * runner.budgetBytes : used, used - floorDeficit);
  const mine = sessions.filter((s) => s.runnerId === runner.runnerId && !isBuilderSession(s.sessionId));
  const lru = (a: SessionFacts, b: SessionFacts) => ms(a.lastActiveAt) - ms(b.lastActiveAt) || a.sessionId.localeCompare(b.sessionId);
  const slimmed = new Map<string, PolicyAction>();
  for (const completed of [true, false]) {
    const group = mine.filter((s) => !!s.completed === completed).sort(lru);
    const which = completed ? 'completed' : 'least recently used';
    for (const s of group.filter(canSlim)) {
      if (used <= target) break;
      const action: PolicyAction = { kind: 'slim', runnerId: runner.runnerId, sessionId: s.sessionId, reason: `over budget: ${which} stopped session`, expectFreedBytes: s.bytes.docker };
      actions.push(action);
      slimmed.set(s.sessionId, action);
      used -= s.bytes.docker;
    }
    for (const s of group.filter(canEvict)) {
      if (used <= target) break;
      const slim = slimmed.get(s.sessionId);
      const rest = slim ? s.bytes.ws + s.bytes.home : totalBytes(s);
      if (slim) {
        // Evicting drops every volume; the slim step for it is redundant.
        actions.splice(actions.indexOf(slim), 1);
      }
      actions.push({ kind: 'evict', runnerId: runner.runnerId, sessionId: s.sessionId, reason: `over budget after slimming: ${which} kit-confirmed session`, expectFreedBytes: totalBytes(s) });
      used -= rest;
    }
  }
  if (opts.bases && opts.now !== undefined) {
    const { bases, now } = opts;
    const idle = bases
      .filter((b) => b.runnerId === runner.runnerId && canDeleteBaseForBudget(b, now))
      .map((b) => ({ b, superseded: isSuperseded(b, bases) }))
      .sort((x, y) => Number(y.superseded) - Number(x.superseded) || baseLastUse(x.b) - baseLastUse(y.b) || x.b.baseId.localeCompare(y.b.baseId));
    for (const { b, superseded } of idle) {
      if (used <= target) break;
      actions.push({ kind: 'deleteBase', runnerId: runner.runnerId, baseId: b.baseId, reason: `over budget after evicting: ${superseded ? 'superseded' : 'least recently used'} base`, expectFreedBytes: b.exclusiveBytes, budget: true });
      used -= b.exclusiveBytes;
    }
  }
  return { actions, projectedBytes: used };
}

/** Every step the policy wants now, across runners. */
export function planPolicy(now: number, config: PolicyConfig, runners: RunnerFacts[], allSessions: SessionFacts[], bases: BaseFacts[] = []): PolicyAction[] {
  const actions: PolicyAction[] = [];
  const sessions = allSessions.filter((s) => !isBuilderSession(s.sessionId));
  const online = new Map(runners.map((r) => [r.runnerId, r]));
  for (const s of sessions) {
    if (!online.get(s.runnerId)?.online) continue;
    if (canIdleStop(s, now, config.idleStopMs)) {
      actions.push({ kind: 'stop', runnerId: s.runnerId, sessionId: s.sessionId, reason: `idle for more than ${config.idleStopMs} ms`, expectFreedBytes: 0 });
    }
  }
  for (const runner of runners) {
    if (!runner.online) continue;
    const planned = new Set<string>();
    if (!runner.busy && runner.inventoryFresh) {
      const budget = planBudget(runner, sessions, config.lowWater, { bases, now, ...(config.storeFloor !== undefined ? { storeFloor: config.storeFloor } : {}) }).actions;
      actions.push(...budget);
      for (const a of budget) planned.add(a.kind === 'deleteBase' ? a.baseId : a.sessionId);
      for (const s of sessions) {
        if (s.runnerId !== runner.runnerId || planned.has(s.sessionId)) continue;
        if (config.slimAfterMs && canSlimAfterIdle(s, now, config.slimAfterMs)) {
          actions.push({ kind: 'slim', runnerId: runner.runnerId, sessionId: s.sessionId, reason: `stopped and idle for more than ${config.slimAfterMs} ms`, expectFreedBytes: s.bytes.docker });
        } else if (canPurgeLegacy(s)) {
          actions.push({ kind: 'evict', runnerId: runner.runnerId, sessionId: s.sessionId, reason: 'rev 3 layout on a rev 4 runner: purge its legacy volumes', expectFreedBytes: 0 });
        }
      }
    }
    // Base TTLs need no fresh sizes: deleting a base never touches a session.
    const mine = bases.filter((b) => b.runnerId === runner.runnerId);
    for (const b of mine) {
      if (planned.has(b.baseId)) continue;
      const reason = baseExpiry(b, now, config, mine);
      if (reason) actions.push({ kind: 'deleteBase', runnerId: runner.runnerId, baseId: b.baseId, reason, expectFreedBytes: b.exclusiveBytes });
    }
  }
  return actions;
}

export type Admission =
  | { ok: true }
  | { ok: false; usedBytes: number; projectedBytes: number; budgetBytes: number; unconfirmed: number; storeFreeBytes?: number; message: string };

/**
 * Whether a new (or rebuilt) session may start on the runner: refused while
 * usage stays over budget, or (rev 4) the disk store stays below its free-space
 * floor, even after every possible slim, base deletion and eviction.
 * Restarting an existing session is never refused.
 */
export function checkAdmission(runner: BudgetRunner, sessions: SessionFacts[], lowWater: number, opts: BudgetOptions = {}): Admission {
  const { projectedBytes } = planBudget(runner, sessions, lowWater, opts);
  const floor = storeFloorBytes(runner, opts.storeFloor);
  const storeFree = runner.store ? runner.store.free + (runner.nimBytes - projectedBytes) : undefined;
  const storeOk = storeFree === undefined || storeFree >= floor;
  if (projectedBytes <= runner.budgetBytes && storeOk) return { ok: true };
  const unconfirmed = sessions.filter((s) => s.runnerId === runner.runnerId && !isBuilderSession(s.sessionId) && holdsVolumes(s.state) && !isKitConfirmed(s)).length;
  const why = projectedBytes > runner.budgetBytes
    ? `${formatBytes(runner.nimBytes)} used of a ${formatBytes(runner.budgetBytes)} budget, ${formatBytes(projectedBytes)} even after slimming and evicting`
    : `its disk store would have ${formatBytes(storeFree!)} free of ${formatBytes(runner.store!.total)} even after slimming and evicting, under the ${formatBytes(floor)} floor`;
  return {
    ok: false,
    usedBytes: runner.nimBytes,
    projectedBytes,
    budgetBytes: runner.budgetBytes,
    unconfirmed,
    ...(storeFree !== undefined ? { storeFreeBytes: storeFree } : {}),
    message: `runner ${runner.runnerId} is full: ${why}; ${unconfirmed} session(s) hold state the desktop has not confirmed and cannot be evicted`,
  };
}

export function formatBytes(n: number): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 0;
  while (Math.abs(value) >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
