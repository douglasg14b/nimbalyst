// Lifecycle policy as pure functions: facts in, plan out (README "Tiers and
// policy"). This path deletes session volumes, so every rule that protects
// data lives here and is unit-tested:
// - only stopped or slim sessions are slimmed or evicted, never one with a live
//   process, an open channel or a step in flight;
// - eviction needs a work state of none, saved or copied (workState);
// - nothing destructive is planned for a runner that is offline or whose
//   inventory predates its last destructive step (its sizes could be stale).
// Cleanup has three measures: the session storage, the budget, and the system
// disk. It goes on until each one that was exceeded is back at its stop mark,
// and only takes steps that help one of those. When what is stopped cannot make
// the room a new session needs, idle running sessions are stopped early, so that
// cleanup can go on with them.
// A Claude process that nobody comes back for would keep its session working for ever:
// leftoverReason is the one place that says which those are. Ending one is all it takes;
// the runner then saves the turn, and the rules here stop and free the session.
// A session marked complete is stopped and slimmed at once and evicted an hour
// later, until a new turn starts in it.
// Rev 4 adds bases: prebuild builder sessions (`pb-*`) are exempt from every
// session rule. A current base goes only when nothing used it for a week; a
// superseded one after a day, or for space once sessions were slimmed and
// evicted. A building base is never deleted.
import type { ControlBaseRecord, ControlSessionRecord, LeftoverProcess, WorkState } from '../protocol/messages.ts';
import { baseLastUse, isCompleted, isSuperseded } from '../protocol/records.ts';

/** Cleanup marks, as fractions. */
export interface CleanupConfig {
  /** A runner over its budget is cleaned up until usage is at or below lowWater x budget. */
  lowWater: number;
  /** Keep at least this fraction of the disk store free: no new session starts below it. Default 0.1. */
  storeFloor?: number;
  /** Cleanup starts when more than this fraction of the disk store is used. Default 0.8. */
  cleanupStart?: number;
  /** ...and stops once no more than this fraction is. Default 0.7. */
  cleanupStop?: number;
}

export interface PolicyConfig extends CleanupConfig {
  idleStopMs: number;
  /** A stopped session idle this long is slimmed whether or not space is short. 0 or omitted: only to make room. */
  slimAfterMs?: number;
  /** A superseded base not used for this long is deleted. Default 24 h. */
  baseUnusedTtlMs?: number;
  /** Any base not used for this long is deleted, counted from when it became ready if nothing ever used it. Default 7 days. */
  baseIdleTtlMs?: number;
}

export const DEFAULT_BASE_UNUSED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_BASE_IDLE_TTL_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_STORE_FLOOR = 0.1;
export const DEFAULT_CLEANUP_START = 0.8;
export const DEFAULT_CLEANUP_STOP = 0.7;
/** Claude files, project history and saves live on the runner's system disk: this fraction of it stays free. */
const SYSTEM_FLOOR = 0.1;
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** A session marked complete is evicted this long after it was marked or last active. */
export const COMPLETED_EVICT_MS = 60 * 60_000;
/** When a session cannot start for lack of space, a running one idle for this long is stopped. */
export const EARLY_STOP_IDLE_MS = 2 * 60_000;
/** A Claude process that lost its client is left alone for this long, whatever it does. */
export const ABANDONED_PROCESS_MS = 5 * 60_000;
/** To make room, a superseded base not used for this long may be deleted (after every evictable session). */
const BASE_SPACE_IDLE_MS = 60 * 60_000;
/** ...and only when that frees at least this share of it. The rest is shared with sessions and stays on disk, while the next prebuild costs all of it again. */
const BASE_SPACE_MIN_FREED = 0.5;

export interface RunnerFacts {
  runnerId: string;
  online: boolean;
  budgetBytes: number;
  /** Bytes the runner holds for Nimbalyst: store used plus home volumes (rev 4), or all session volumes (rev 3). */
  nimBytes: number;
  /** Rev 4: the disk store from the last inventory. Sparse disks overcommit it, hence the free-space floor. */
  store?: { total: number; free: number; used: number };
  /** The system disk from the last inventory. */
  disk?: { total: number; free: number };
  /** An inventory arrived after the runner's last destructive step finished. */
  inventoryFresh: boolean;
  /** What the slims, evictions and base deletions in flight will free: still in the sizes above. */
  freeing?: Space;
  /** What evicting the sessions being stopped now will free. */
  stopping?: Space;
  /** Which measures were being cleaned up as of the last inventory. */
  cleaning?: Cleaning;
  /** A session.save is in flight on this runner. */
  saving?: boolean;
  outdated?: boolean;
  /** Its daemon is restarting: no step is planned on it. */
  restarting?: boolean;
}

/** Bytes by the disk they are on. */
export interface Space {
  store: number;
  system: number;
}

/** Measures that passed their start mark and are not back at their stop mark. */
export interface Cleaning {
  store: boolean;
  budget: boolean;
}

export interface SessionFacts extends ControlSessionRecord {
  /** Channels the control server has open to this session right now, without save.fetch (it reads no disk of the session). */
  openChannels: number;
  /** A step (ensure, save, stop, slim, evict, purge) is in flight for it. */
  busy: boolean;
  /** A session.ensure brought it up and Claude was not opened in it since: the desktop is about to do that. */
  starting?: boolean;
  /** The last inventory did not list the save on record: nothing may be freed on its word. */
  saveMissing?: boolean;
  /** From the runner's turn host, as of the last inventory; see HostedReport. */
  workAhead?: boolean;
  waitingMs?: number;
  /** Inventories in a row that had nothing of it. */
  absentCount?: number;
  /** Its Claude processes without a client, as of the last inventory. */
  leftovers?: LeftoverProcess[];
  /** After a failed save, or a failed stop, slim or evict: when to try again. */
  saveRetryAt?: number;
  stepRetryAt?: number;
}

export interface BaseFacts extends ControlBaseRecord {
  /** A session.ensure is about to clone from it, or a step on it is in flight. */
  busy: boolean;
}

export interface SessionAction {
  kind: 'save' | 'stop' | 'slim' | 'evict';
  runnerId: string;
  sessionId: string;
  reason: string;
  /** Bytes the plan expects this step to free (0 for save and stop). */
  expectFreedBytes: number;
  /** A stop before idleStopMs: re-verified with canStopEarly. */
  early?: true;
}

export interface BaseAction {
  kind: 'deleteBase';
  runnerId: string;
  baseId: string;
  reason: string;
  expectFreedBytes: number;
  /** Planned to make room (not a TTL): re-verified with canDeleteBaseForSpace. */
  forSpace?: true;
}

/** Ends one Claude process; re-verified with leftoverReason. */
export interface ProcessAction {
  kind: 'endProcess';
  runnerId: string;
  sessionId: string;
  processId: string;
  reason: string;
}

export type PolicyAction = SessionAction | BaseAction | ProcessAction;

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

/** Where the session's work is (messages.ts WorkState). none only for a turn count of exactly 0: an unknown one is unsaved. */
export function workState(s: Pick<ControlSessionRecord, 'turn' | 'savedTurn' | 'copiedTurn' | 'processes'>, claudeOpen: boolean): WorkState {
  if (s.turn === 0) return 'none';
  if (s.processes > 0 || claudeOpen) return 'working';
  if (!Number.isInteger(s.turn)) return 'unsaved';
  if (s.copiedTurn === s.turn) return 'copied';
  return s.savedTurn === s.turn ? 'saved' : 'unsaved';
}

/** How long to wait after this many failures in a row: 1 min, doubling to 30 min. */
export function retryPauseMs(failures: number): number {
  return Math.min(RETRY_MIN_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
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

/** Nothing would be lost: Claude never started, or the runner's save or the desktop holds its last turn. */
export function canFree(s: SessionFacts): boolean {
  if (s.busy || s.processes > 0) return false;
  return s.work === 'none' || s.work === 'copied' || (s.work === 'saved' && !s.saveMissing);
}

/** Nothing of it is left on the runner besides its save file. One inventory without it may be older than the session's start. */
export function isGone(s: SessionFacts): boolean {
  return !holdsVolumes(s.state) || (s.work !== 'working' && (s.absentCount ?? 0) >= 2);
}

/** Archiving without force: loses nothing, or there is nothing left to lose. */
export function canArchive(s: SessionFacts): boolean {
  return canFree(s) || (!s.busy && isGone(s));
}

/** Not with work ahead: no desktop may be there to rebuild it for its next turn. */
export function canEvict(s: SessionFacts): boolean {
  return (s.state === 'stopped' || s.state === 'slim') && quiet(s) && canFree(s) && !s.workAhead && totalBytes(s) > 0;
}

/** The runner saves by itself when Claude ends; this is for what it could not save. */
export function canSave(s: SessionFacts): boolean {
  return (s.state === 'running' || s.state === 'stopped' || s.state === 'slim') && quiet(s) && s.work === 'unsaved' && totalBytes(s) > 0;
}

/** Timed slim: a stopped session nobody has used for slimAfterMs. */
export function canSlimAfterIdle(s: SessionFacts, now: number, slimAfterMs: number): boolean {
  return canSlim(s) && now - ms(s.lastActiveAt) > slimAfterMs;
}

export function canIdleStop(s: SessionFacts, now: number, idleStopMs: number): boolean {
  return s.state === 'running' && quiet(s) && now - ms(s.lastActiveAt) > idleStopMs;
}

/**
 * A running session that loses nothing when it is freed, and that is complete, or idle or parked for
 * EARLY_STOP_IDLE_MS. Also with work ahead: a stop frees memory and keeps the disks. Only a stop that
 * leads to an eviction leaves those out.
 */
export function canStopEarly(s: SessionFacts, now: number): boolean {
  return s.state === 'running' && quiet(s) && canFree(s) && !s.starting
    && (isCompleted(s) || waitsLong(s) || now - ms(s.lastActiveAt) > EARLY_STOP_IDLE_MS);
}

/** It asked a person something, who does not seem to be there. */
function waitsLong(s: SessionFacts): boolean {
  return (s.waitingMs ?? 0) > EARLY_STOP_IDLE_MS;
}

/**
 * Why a Claude process without a client should be ended now, or null:
 * 1. a step on the session is in flight, or it had a client within ABANDONED_PROCESS_MS: null, look again later;
 * 2. it never got any input: end it, its desktop never learned that it started;
 * 3. the session went on with another process after this one lost its client, as Nimbalyst
 *    does after a restart: end it, nobody comes back to it;
 * 4. it had a client within idleStopMs: null;
 * 5. its turn is over: end it. A desktop that comes back still gets its output;
 * 6. it waits for an answer in a session marked complete: end it;
 * 7. else null: it works, or waits for a desktop that is only asleep. The runner ends it after a day (DETACHED_TTL_MS).
 * The runner saves the session's work once its last process ended.
 */
export function leftoverReason(s: SessionFacts, p: LeftoverProcess, idleStopMs: number): string | null {
  if (s.busy || p.unattachedMs <= ABANDONED_PROCESS_MS) return null;
  if (!p.hadInput) return 'nobody ever used it';
  if (p.superseded) return 'its session went on without it';
  if (p.unattachedMs <= idleStopMs) return null;
  if (p.turnOver) return 'its turn is over and nobody is attached to it';
  if (p.waiting && isCompleted(s)) return 'it waits for an answer in a session marked complete';
  return null;
}

/** To make room: ready and superseded, nothing about to clone from it, not used in the last hour, and deleting it frees most of it. */
export function canDeleteBaseForSpace(b: BaseFacts, now: number, bases: BaseFacts[]): boolean {
  return b.state === 'ready' && !b.busy && now - baseLastUse(b) > BASE_SPACE_IDLE_MS
    && b.exclusiveBytes > 0 && b.exclusiveBytes >= BASE_SPACE_MIN_FREED * b.bytes && isSuperseded(b, bases);
}

/**
 * Why a base should be deleted now, or null. Only ready bases that nothing is
 * about to clone from:
 * - not used for baseIdleTtlMs;
 * - superseded and not used for baseUnusedTtlMs.
 */
export function baseExpiry(b: BaseFacts, now: number, config: Pick<PolicyConfig, 'baseUnusedTtlMs' | 'baseIdleTtlMs'>, bases: BaseFacts[]): string | null {
  if (b.state !== 'ready' || b.busy) return null;
  const unusedTtl = config.baseUnusedTtlMs ?? DEFAULT_BASE_UNUSED_TTL_MS;
  const idleTtl = config.baseIdleTtlMs ?? DEFAULT_BASE_IDLE_TTL_MS;
  const idleMs = now - baseLastUse(b);
  if (idleMs > idleTtl) return `idle: not used for ${idleTtl} ms`;
  if (idleMs > unusedTtl && isSuperseded(b, bases)) return `superseded: a newer base of the repo exists and this one was not used for ${unusedTtl} ms`;
  return null;
}

type CleanupRunner = Omit<RunnerFacts, 'online' | 'inventoryFresh'>;

/** Used bytes of the disk store at which cleanup starts and stops, and the free bytes a new session needs. */
export function storeMarks(total: number, config: CleanupConfig): { startBytes: number; stopBytes: number; floorBytes: number } {
  return {
    startBytes: Math.round((config.cleanupStart ?? DEFAULT_CLEANUP_START) * total),
    stopBytes: Math.round((config.cleanupStop ?? DEFAULT_CLEANUP_STOP) * total),
    floorBytes: Math.round((config.storeFloor ?? DEFAULT_STORE_FLOOR) * total),
  };
}

/**
 * Which measures cleanup works on, given those it worked on before: one that
 * passed its start mark counts until it is back at its stop mark, also when a step
 * freed less than expected.
 */
export function cleaningNow(runner: CleanupRunner, config: CleanupConfig): Cleaning {
  const { store, nimBytes, budgetBytes, cleaning } = runner;
  const marks = storeMarks(store?.total ?? 0, config);
  return {
    store: !!store && (store.used > marks.startBytes || store.free < marks.floorBytes || (!!cleaning?.store && store.used > marks.stopBytes)),
    budget: nimBytes > budgetBytes || (!!cleaning?.budget && nimBytes > config.lowWater * budgetBytes),
  };
}

const systemDeficit = ({ disk }: CleanupRunner): number => (disk ? Math.max(0, SYSTEM_FLOOR * disk.total - disk.free) : 0);

export function needsCleanup(runner: CleanupRunner, cleaning: Cleaning): boolean {
  return cleaning.store || cleaning.budget || systemDeficit(runner) > 0;
}

/** What a step on a session frees, by disk. Without a disk store everything is on the system disk. */
export function sessionSpace(kind: SessionAction['kind'] | 'purge', s: Pick<ControlSessionRecord, 'bytes' | 'homeInStore'>, hasStore: boolean): Space {
  if (kind === 'save' || kind === 'stop') return { store: 0, system: 0 };
  const total = kind === 'slim' ? s.bytes.docker : totalBytes(s);
  const store = !hasStore ? 0 : kind === 'slim' || s.homeInStore ? total : s.bytes.ws + s.bytes.docker;
  return { store, system: total - store };
}

const lru = (a: SessionFacts, b: SessionFacts) => ms(a.lastActiveAt) - ms(b.lastActiveAt) || a.sessionId.localeCompare(b.sessionId);
/** Which idle sessions are stopped first: completed ones, then the least recently used. */
const stopOrder = (a: SessionFacts, b: SessionFacts) => Number(isCompleted(b)) - Number(isCompleted(a)) || lru(a, b);
const isDue = (retryAt: number | undefined, now: number): boolean => retryAt === undefined || now >= retryAt;

/**
 * Cleanup steps for one runner, until every measure that was exceeded is back at
 * its stop mark. A step that helps none of them is skipped. Least recently used
 * first within each step:
 * 1. sessions marked complete: slim the stopped ones, then evict those whose work
 *    is on the desktop (or that have none), then those whose work is saved on the
 *    runner only;
 * 2. the same for every other session;
 * 3. superseded bases (rev 4, canDeleteBaseForSpace). They come last because an
 *    evicted session is rebuilt from its base in seconds, while a deleted base
 *    has to be built again. A current base is never deleted for space.
 * Returns the steps and what they would free. The caller leaves out the sessions
 * whose last step failed and is not due again yet.
 */
export function planCleanup(runner: CleanupRunner, sessions: SessionFacts[], bases: BaseFacts[], now: number, config: CleanupConfig): { actions: PolicyAction[]; freed: Space } {
  const actions: PolicyAction[] = [];
  const freed: Space = { store: 0, system: 0 };
  const cleaning = cleaningNow(runner, config);
  const pending = runner.freeing ?? { store: 0, system: 0 };
  const { store } = runner;
  const marks = storeMarks(store?.total ?? 0, config);
  const need = {
    store: store && cleaning.store ? Math.max(store.used - marks.stopBytes, marks.floorBytes - store.free) - pending.store : 0,
    system: systemDeficit(runner) - pending.system,
    budget: cleaning.budget ? runner.nimBytes - config.lowWater * runner.budgetBytes - pending.store - pending.system : 0,
  };
  const helps = (s: Space): boolean => (need.store > 0 && s.store > 0) || (need.system > 0 && s.system > 0) || (need.budget > 0 && s.store + s.system > 0);
  const take = (s: Space): void => {
    freed.store += s.store;
    freed.system += s.system;
    need.store -= s.store;
    need.system -= s.system;
    need.budget -= s.store + s.system;
  };

  const { runnerId } = runner;
  const mine = sessions.filter((s) => s.runnerId === runnerId && !isBuilderSession(s.sessionId)).sort(lru);
  const slimmed = new Map<string, PolicyAction>();
  for (const completed of [true, false]) {
    const group = mine.filter((s) => isCompleted(s) === completed);
    const which = completed ? 'completed' : 'least recently used';
    for (const s of group.filter(canSlim)) {
      const space = sessionSpace('slim', s, !!store);
      if (!helps(space)) continue;
      const action: PolicyAction = { kind: 'slim', runnerId, sessionId: s.sessionId, reason: `to make room: ${which} stopped session`, expectFreedBytes: s.bytes.docker };
      actions.push(action);
      slimmed.set(s.sessionId, action);
      take(space);
    }
    const evictable = group.filter(canEvict);
    for (const s of [...evictable.filter((s) => s.work !== 'saved'), ...evictable.filter((s) => s.work === 'saved')]) {
      const slim = slimmed.get(s.sessionId);
      const space = sessionSpace('evict', slim ? { ...s, bytes: { ...s.bytes, docker: 0 } } : s, !!store);
      if (!helps(space)) continue;
      // Evicting drops every volume; the slim step for it is redundant.
      if (slim) actions.splice(actions.indexOf(slim), 1);
      actions.push({ kind: 'evict', runnerId, sessionId: s.sessionId, reason: `to make room after slimming: ${which} session, its work is ${s.work}`, expectFreedBytes: totalBytes(s) });
      take(space);
    }
  }
  const superseded = bases
    .filter((b) => b.runnerId === runnerId && canDeleteBaseForSpace(b, now, bases))
    .sort((a, b) => baseLastUse(a) - baseLastUse(b) || a.baseId.localeCompare(b.baseId));
  for (const b of superseded) {
    const space = { store: b.exclusiveBytes, system: 0 };
    if (!helps(space)) continue;
    actions.push({ kind: 'deleteBase', runnerId, baseId: b.baseId, reason: 'to make room after evicting: superseded base', expectFreedBytes: b.exclusiveBytes, forSpace: true });
    take(space);
  }
  return { actions, freed };
}

/** The runner once `freed` and the steps in flight are done, and which of the two needs of a new session it then fails. */
function projected(runner: CleanupRunner, freed: Space, config: CleanupConfig): { usedBytes: number; storeFree?: number; overBudget: boolean; belowFloor: boolean } {
  const { store, freeing } = runner;
  const inStore = freed.store + (freeing?.store ?? 0);
  const usedBytes = runner.nimBytes - inStore - freed.system - (freeing?.system ?? 0);
  const overBudget = usedBytes > runner.budgetBytes;
  if (!store) return { usedBytes, overBudget, belowFloor: false };
  const storeFree = store.free + inStore;
  return { usedBytes, storeFree, overBudget, belowFloor: storeFree < storeMarks(store.total, config).floorBytes };
}

/**
 * Idle running sessions to stop because a new session would still not fit after
 * cleanup freed `freed`: completed ones first, then the least recently used, and
 * no more than needed. The next passes slim or evict them. Returns them and
 * `freed` with what they and the sessions being stopped now will free.
 */
function planEarlyStops(runner: CleanupRunner, sessions: SessionFacts[], freed: Space, now: number, config: CleanupConfig): { stops: SessionFacts[]; freed: Space } {
  const stops: SessionFacts[] = [];
  const total = { store: freed.store + (runner.stopping?.store ?? 0), system: freed.system + (runner.stopping?.system ?? 0) };
  const idle = sessions.filter((s) => canStopEarly(s, now) && !s.workAhead).sort(stopOrder);
  for (const s of idle) {
    const { overBudget, belowFloor } = projected(runner, total, config);
    const space = sessionSpace('evict', s, !!runner.store);
    if (!(belowFloor && space.store > 0) && !(overBudget && space.store + space.system > 0)) continue;
    stops.push(s);
    total.store += space.store;
    total.system += space.system;
  }
  return { stops, freed: total };
}

/** The idle session to stop next when a VM does not fit into the runner's memory. */
export function nextStopForMemory(sessions: SessionFacts[], runnerId: string, now: number): SessionFacts | undefined {
  return sessions.filter((s) => s.runnerId === runnerId && !isBuilderSession(s.sessionId) && canStopEarly(s, now) && isDue(s.stepRetryAt, now)).sort(stopOrder)[0];
}

/** When no session is idle: the one whose turn has waited longest for a person. Parked, it can be stopped. */
export function nextParkForMemory(sessions: SessionFacts[], runnerId: string, now: number): SessionFacts | undefined {
  return sessions
    .filter((s) => s.runnerId === runnerId && s.state === 'running' && !s.busy && s.processes > 0 && waitsLong(s) && isDue(s.stepRetryAt, now))
    .sort((a, b) => b.waitingMs! - a.waitingMs!)[0];
}

/** Every step the policy wants now, across runners. */
export function planPolicy(now: number, config: PolicyConfig, runners: RunnerFacts[], allSessions: SessionFacts[], bases: BaseFacts[] = []): PolicyAction[] {
  const actions: PolicyAction[] = [];
  for (const runner of runners) {
    if (!runner.online || runner.restarting) continue;
    const { runnerId } = runner;
    const sessions = allSessions.filter((s) => s.runnerId === runnerId && !isBuilderSession(s.sessionId));
    const planned = new Set<string>();
    const plan = (kind: SessionAction['kind'], s: SessionFacts, reason: string, expectFreedBytes = 0, early?: true): void => {
      actions.push({ kind, runnerId, sessionId: s.sessionId, reason, expectFreedBytes, ...(early ? { early } : {}) });
      planned.add(s.sessionId);
    };
    for (const s of sessions) {
      for (const p of s.leftovers ?? []) {
        const reason = leftoverReason(s, p, config.idleStopMs);
        if (reason) actions.push({ kind: 'endProcess', runnerId, sessionId: s.sessionId, processId: p.processId, reason });
      }
    }
    const due = sessions.filter((s) => isDue(s.stepRetryAt, now));
    if (runner.inventoryFresh) {
      const cleanup = planCleanup(runner, due, bases, now, config);
      actions.push(...cleanup.actions);
      for (const a of cleanup.actions) planned.add(a.kind === 'deleteBase' ? a.baseId : a.sessionId);
      for (const s of due) {
        if (planned.has(s.sessionId)) continue;
        if (isCompleted(s) && canFree(s)) {
          if (canEvict(s) && now - Math.max(ms(s.completedAt), ms(s.lastActiveAt)) > COMPLETED_EVICT_MS) plan('evict', s, `complete for more than ${COMPLETED_EVICT_MS} ms`, totalBytes(s));
          else if (canSlim(s)) plan('slim', s, 'complete', s.bytes.docker);
        } else if (config.slimAfterMs && canSlimAfterIdle(s, now, config.slimAfterMs)) {
          plan('slim', s, `stopped and idle for more than ${config.slimAfterMs} ms`, s.bytes.docker);
        }
      }
      for (const s of planEarlyStops(runner, due, cleanup.freed, now, config).stops) plan('stop', s, `to make room: complete, or idle for more than ${EARLY_STOP_IDLE_MS} ms`, 0, true);
    }
    for (const s of due) if (!planned.has(s.sessionId) && isCompleted(s) && canStopEarly(s, now)) plan('stop', s, 'complete', 0, true);
    // One at a time: a save may copy a lot, and may have to start the session's VM. Those that
    // failed come after the rest, the longest due first, so none holds up the others. A runner that
    // paused its sessions for space saves too: that is what makes them freeable.
    if (!runner.outdated && !runner.saving) {
      const next = sessions
        .filter((s) => !planned.has(s.sessionId) && canSave(s) && isDue(s.saveRetryAt, now))
        .sort((a, b) => (a.saveRetryAt ?? 0) - (b.saveRetryAt ?? 0) || lru(a, b))[0];
      if (next) plan('save', next, 'its last turn is not saved');
    }
    // After the saves: a session about to be saved needs its VM.
    for (const s of due) {
      if (!planned.has(s.sessionId) && canIdleStop(s, now, config.idleStopMs)) plan('stop', s, `idle for more than ${config.idleStopMs} ms`);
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

/** wait: too full now, but cleanup can make the room. refuse: it cannot. */
export type Admission =
  | { verdict: 'ok' }
  | { verdict: 'wait' | 'refuse'; usedBytes: number; projectedBytes: number; budgetBytes: number; working: number; unsaved: number; storeFreeBytes?: number; message: string };

/**
 * Whether a new (or rebuilt) session may start on the runner now. It needs the
 * disk store above its free-space floor, and usage that cleanup can bring under
 * the budget. Cleanup counts everything it could still free, also sessions whose
 * last step failed and is waiting to be retried. When that is not enough, a start
 * waits if stopping idle sessions early makes the room.
 * Restarting an existing session is never refused for space. Memory is checked by the
 * runner, which alone knows what is free and how large the session's VM is.
 */
export function checkAdmission(runner: CleanupRunner, allSessions: SessionFacts[], bases: BaseFacts[], now: number, config: CleanupConfig): Admission {
  const sessions = allSessions.filter((s) => s.runnerId === runner.runnerId && !isBuilderSession(s.sessionId) && holdsVolumes(s.state));
  const { freed } = planCleanup(runner, sessions, bases, now, config);
  const { store } = runner;
  const { floorBytes } = storeMarks(store?.total ?? 0, config);
  const cleaned = projected(runner, freed, config);
  const enough = !cleaned.overBudget && !cleaned.belowFloor;
  if (enough && (!store || store.free >= floorBytes)) return { verdict: 'ok' };
  const after = enough ? cleaned : projected(runner, planEarlyStops(runner, sessions, freed, now, config).freed, config);
  const working = sessions.filter((s) => s.work === 'working').length;
  const unsaved = sessions.filter((s) => s.work === 'unsaved').length;
  // Once stopping idle sessions helps, what cleanup alone could not bring down is why it waits.
  const why = after.overBudget || (cleaned.overBudget && !after.belowFloor)
    ? `${formatBytes(runner.nimBytes)} used of a ${formatBytes(runner.budgetBytes)} budget, ${formatBytes(after.usedBytes)} even after cleanup`
    : `its disk store has ${formatBytes(store!.free)} free of ${formatBytes(store!.total)}, ${formatBytes(after.storeFree!)} after cleanup, and a new session needs ${formatBytes(floorBytes)}`;
  return {
    verdict: after.overBudget || after.belowFloor ? 'refuse' : 'wait',
    usedBytes: runner.nimBytes,
    projectedBytes: after.usedBytes,
    budgetBytes: runner.budgetBytes,
    working,
    unsaved,
    ...(after.storeFree !== undefined ? { storeFreeBytes: after.storeFree } : {}),
    message: `runner ${runner.runnerId} is full: ${why}; ${working} session(s) are working and ${unsaved} are not saved yet`,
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
