// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { canArchive, canFree, checkAdmission, cleaningNow, leftoverReason, nextParkForMemory, nextStopForMemory, planPolicy, retryPauseMs, workState, type BaseFacts, type PolicyAction, type PolicyConfig, type ProcessAction, type RunnerFacts, type SessionFacts } from '../policy.ts';
import type { LeftoverProcess } from '../../protocol/messages.ts';
import { isCompleted } from '../../protocol/records.ts';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const CONFIG: PolicyConfig = { idleStopMs: 15 * 60_000, lowWater: 0.85 };
const GB = 1_000_000_000;

/** A stopped session at turn 3 that nobody saved, unless `over` says otherwise. */
function session(id: string, over: Partial<SessionFacts> = {}): SessionFacts {
  const s: SessionFacts = {
    sessionId: id,
    runnerId: 'r1',
    state: 'stopped',
    createdAt: ago(600),
    lastActiveAt: ago(60),
    turn: 3,
    work: 'unsaved',
    bytes: { ws: 1 * GB, home: 0.1 * GB, docker: 2 * GB },
    processes: 0,
    openChannels: 0,
    busy: false,
    ...over,
  };
  return { ...s, work: over.work ?? workState(s, false) };
}
const COPIED = { copiedTurn: 3 };
const SAVED = { savedTurn: 3 };
/** Marked complete half an hour ago, at the turn it is at. */
const DONE = { completed: true, completedAt: ago(30), completedTurn: 3 };
const ws = (gb: number) => ({ bytes: { ws: gb * GB, home: 0, docker: 0 } });

function runner(nimBytes: number, over: Partial<RunnerFacts> = {}): RunnerFacts {
  return { runnerId: 'r1', online: true, budgetBytes: 10 * GB, nimBytes, inventoryFresh: true, ...over };
}
const sum = (sessions: SessionFacts[]) => sessions.reduce((n, s) => n + s.bytes.ws + s.bytes.home + s.bytes.docker, 0);
const kinds = (actions: PolicyAction[]) => actions.map((a) => `${a.kind}:${a.kind === 'deleteBase' ? a.baseId : a.sessionId}`);
/** Without the saves: they are planned next to any cleanup. */
const plan = (runners: RunnerFacts[], sessions: SessionFacts[], bases: BaseFacts[] = [], config = CONFIG) =>
  planPolicy(NOW, config, runners, sessions, bases).filter((a): a is Exclude<PolicyAction, ProcessAction> => a.kind !== 'save' && a.kind !== 'endProcess');
const HOUR = 60;
function base(id: string, over: Partial<BaseFacts> = {}): BaseFacts {
  return {
    baseId: id, runnerId: 'r1', repoId: 'repo', envKey: 'dc1:x', commit: 'c', state: 'ready',
    createdAt: ago(3 * HOUR), readyAt: ago(2 * HOUR), useCount: 0, bytes: 4 * GB, exclusiveBytes: 4 * GB, busy: false,
    ...over,
  };
}
/** A runner with a 100 GB disk store and a budget that is out of the way. */
function storeRunner(usedGb: number, over: Partial<RunnerFacts> = {}): RunnerFacts {
  return runner(usedGb * GB, { budgetBytes: 1000 * GB, store: { total: 100 * GB, free: (100 - usedGb) * GB, used: usedGb * GB }, ...over });
}

describe('leftover processes', () => {
  const working = session('s', { state: 'running', processes: 1, work: 'working' });
  const process = (over: Partial<LeftoverProcess> = {}): LeftoverProcess => ({ processId: 'p', unattachedMs: 60 * 60_000, hadInput: true, superseded: false, turnOver: false, waiting: false, ...over });
  const reason = (p: Partial<LeftoverProcess>, s: Partial<SessionFacts> = {}) => leftoverReason({ ...working, ...s }, process(p), CONFIG.idleStopMs);

  it('are ended when nobody ever used them, when the session went on without them, when their turn is over, or when a complete session waits for an answer', () => {
    expect(reason({ hadInput: false, unattachedMs: 6 * 60_000 })).toBe('nobody ever used it');
    expect(reason({ superseded: true, waiting: true, unattachedMs: 6 * 60_000 })).toBe('its session went on without it');
    expect(reason({ turnOver: true })).toContain('turn is over');
    expect(reason({ waiting: true }, DONE)).toContain('marked complete');
  });

  it('are left alone in the middle of a turn, however long, and while someone may still come back', () => {
    expect(reason({ unattachedMs: 20 * 60 * 60_000 })).toBeNull();
    expect(reason({ unattachedMs: 20 * 60 * 60_000 }, DONE)).toBeNull(); // it works: an agent may mark its own session
    expect(reason({ waiting: true })).toBeNull(); // the desktop may only be asleep
    expect(reason({ waiting: true }, { ...DONE, turn: 4 })).toBeNull(); // a new turn started after it was marked
    expect(reason({ hadInput: false, superseded: true, unattachedMs: 60_000 })).toBeNull();
    expect(reason({ turnOver: true, waiting: true, unattachedMs: 14 * 60_000 }, DONE)).toBeNull();
    expect(reason({ turnOver: true }, { busy: true })).toBeNull();
  });

  it('are planned on a runner that is there, and nothing is for a runner that reports none', () => {
    const s = { ...working, leftovers: [process({ processId: 'old', turnOver: true }), process({ processId: 'live' })] };
    const ended = (over: Partial<RunnerFacts>, facts: SessionFacts) => planPolicy(NOW, CONFIG, [runner(0, over)], [facts]);
    expect(ended({}, s)).toEqual([expect.objectContaining({ kind: 'endProcess', runnerId: 'r1', sessionId: 's', processId: 'old' })]);
    expect(ended({ online: false }, s)).toEqual([]);
    expect(ended({ restarting: true }, s)).toEqual([]);
    expect(ended({}, { ...working, ...DONE })).toEqual([]);
  });
});

describe('nextStopForMemory', () => {
  it('takes the completed session first, then the one idle longest, and none that works, is not saved or failed to stop', () => {
    const idle = (id: string, minutes: number, over: Partial<SessionFacts> = {}) => session(id, { state: 'running', lastActiveAt: ago(minutes), ...SAVED, ...over });
    const left = [idle('recent', 1), idle('unsaved', 60, { savedTurn: 2 }), idle('works', 60, { processes: 1 }), idle('stuck', 60, { stepRetryAt: NOW + 1 }), idle('elsewhere', 60, { runnerId: 'r2' }), session('stopped', SAVED)];
    const next = (sessions: SessionFacts[]) => nextStopForMemory(sessions, 'r1', NOW)?.sessionId;
    expect(next([...left, idle('b', 5), idle('a', 9), idle('done', 0, DONE)])).toBe('done');
    expect(next([...left, idle('b', 5), idle('a', 9)])).toBe('a');
    expect(next(left)).toBeUndefined();
  });
});

describe('sessions the turn host drives', () => {
  const MIN = 60_000;

  it('parks the one that has waited longest for a person, and stops it at once after that', () => {
    const waits = (id: string, minutes: number, over: Partial<SessionFacts> = {}) => session(id, { state: 'running', processes: 1, waitingMs: minutes * MIN, lastActiveAt: ago(0), ...over });
    const next = (sessions: SessionFacts[]) => nextParkForMemory(sessions, 'r1', NOW)?.sessionId;
    expect(next([waits('asked-now', 1), session('works', { state: 'running', processes: 1 }), waits('a', 5), waits('b', 9), waits('elsewhere', 60, { runnerId: 'r2' })])).toBe('b');
    expect(next([waits('asked-now', 1), waits('refused', 9, { stepRetryAt: NOW + 1 })])).toBeUndefined();
    const parked = waits('b', 9, { processes: 0, ...SAVED });
    expect(next([parked])).toBeUndefined();
    expect(nextStopForMemory([parked], 'r1', NOW)?.sessionId).toBe('b');
  });

  it('keeps the disks of one with work ahead, which nobody else could rebuild', () => {
    const copied = (id: string, over: Partial<SessionFacts> = {}) => session(id, { ...COPIED, state: 'stopped', ...ws(30), ...over });
    const evicted = (over: Partial<SessionFacts>) => kinds(plan([storeRunner(92)], [copied('s', over)]));
    expect(evicted({})).toEqual(['evict:s']);
    expect(evicted({ workAhead: true })).not.toContain('evict:s');
    // Nor is its VM stopped early for space that would then not be freed.
    const running = { state: 'running' as const, lastActiveAt: ago(9) };
    expect(evicted(running)).toEqual(['stop:s']);
    expect(evicted({ ...running, workAhead: true })).toEqual([]);
  });
});

describe('workState', () => {
  const at = (turn: number, over: Partial<SessionFacts> = {}) => ({ turn, processes: 0, ...over });

  it('compares the turn with the one the runner saved and the one the desktop copied', () => {
    expect(workState(at(0), false)).toBe('none');
    expect(workState(at(4), false)).toBe('unsaved');
    expect(workState(at(4, { savedTurn: 3, copiedTurn: 3 }), false)).toBe('unsaved');
    expect(workState(at(4, { savedTurn: 4, copiedTurn: 3 }), false)).toBe('saved');
    expect(workState(at(4, { savedTurn: 4, copiedTurn: 4 }), false)).toBe('copied');
  });

  it('is working while a process lives or a claude channel is open, whatever is saved', () => {
    expect(workState(at(4, { copiedTurn: 4, processes: 1 }), false)).toBe('working');
    expect(workState(at(4, { copiedTurn: 4 }), true)).toBe('working');
  });

  it('never reads an unknown turn as nothing to lose', () => {
    for (const turn of [undefined, null, Number.NaN]) expect(workState({ ...at(1), turn } as never, false)).toBe('unsaved');
  });
});

describe('canFree', () => {
  it('needs work that is saved, copied or never started, and nothing going on', () => {
    expect(canFree(session('s'))).toBe(false);
    expect(canFree(session('s', { turn: 0 }))).toBe(true);
    expect(canFree(session('s', SAVED))).toBe(true);
    expect(canFree(session('s', COPIED))).toBe(true);
    expect(canFree(session('s', { ...COPIED, processes: 1 }))).toBe(false);
    expect(canFree(session('s', { turn: 0, processes: 1 }))).toBe(false);
    expect(canFree(session('s', { ...COPIED, busy: true }))).toBe(false);
  });

  it('does not trust a save the last inventory did not list, but a copy stands', () => {
    expect(canFree(session('s', { ...SAVED, saveMissing: true }))).toBe(false);
    expect(canFree(session('s', { ...SAVED, ...COPIED, saveMissing: true }))).toBe(true);
  });
});

describe('canArchive', () => {
  it('lets unsaved work go only when two inventories in a row had nothing of the session, and never a running Claude', () => {
    expect(canArchive(session('s'))).toBe(false);
    expect(canArchive(session('s', SAVED))).toBe(true);
    expect(canArchive(session('s', { absentCount: 1 }))).toBe(false);
    expect(canArchive(session('s', { absentCount: 2 }))).toBe(true);
    expect(canArchive(session('s', { absentCount: 2, work: 'working' }))).toBe(false);
    expect(canArchive(session('s', { absentCount: 2, busy: true }))).toBe(false);
    expect(canArchive(session('s', { state: 'evicted' }))).toBe(true);
  });
});

describe('idle stop', () => {
  it('stops a running session idle past idleStopMs with no process and no channel, and nothing else', () => {
    const running = { state: 'running' as const, lastActiveAt: ago(60), ...COPIED };
    const sessions = [
      session('idle', { ...running, lastActiveAt: ago(16) }),
      session('recent', { ...running, lastActiveAt: ago(14) }),
      session('process', { ...running, processes: 1 }),
      session('channel', { ...running, openChannels: 1 }),
      session('busy', { ...running, busy: true }),
      session('failed-before', { ...running, stepRetryAt: NOW + 1 }),
    ];
    expect(kinds(planPolicy(NOW, CONFIG, [runner(0)], sessions))).toEqual(['stop:idle']);
  });

  it('does nothing for a runner that is offline', () => {
    const sessions = [session('idle', { state: 'running', lastActiveAt: ago(60) })];
    expect(planPolicy(NOW, CONFIG, [runner(0, { online: false })], sessions)).toEqual([]);
  });
});

describe('saves', () => {
  it('asks for one unsaved quiet session per runner, least recently used first, and stops the others meanwhile', () => {
    const sessions = [
      session('newer', { state: 'running', lastActiveAt: ago(30) }),
      session('older', { state: 'running', lastActiveAt: ago(90) }),
      session('working', { state: 'running', lastActiveAt: ago(300), processes: 1 }),
      session('saved', { lastActiveAt: ago(300), ...SAVED }),
      session('gone', { state: 'evicted', lastActiveAt: ago(300) }),
      session('paused', { lastActiveAt: ago(300), saveRetryAt: NOW + 1 }),
      session('elsewhere', { runnerId: 'r2' }),
    ];
    expect(kinds(planPolicy(NOW, CONFIG, [runner(0), runner(0, { runnerId: 'r2' })], sessions))).toEqual(['save:older', 'stop:newer', 'save:elsewhere']);
  });

  it('waits while another save runs, while the runner restarts, and until an outdated runner updated itself', () => {
    const sessions = [session('a')];
    for (const over of [{ saving: true }, { restarting: true }, { outdated: true }, { online: false }]) {
      expect(planPolicy(NOW, CONFIG, [runner(0, over)], sessions)).toEqual([]);
    }
    expect(kinds(planPolicy(NOW, CONFIG, [runner(0)], [session('a', { saveRetryAt: NOW })]))).toEqual(['save:a']);
  });

  it('takes turns: a session whose save keeps failing does not hold up the others', () => {
    const next = (...sessions: SessionFacts[]) => kinds(planPolicy(NOW, CONFIG, [runner(0)], sessions));
    const failing = session('failing', { lastActiveAt: ago(900), saveRetryAt: NOW - 1 });
    expect(next(failing, session('fresh'))).toEqual(['save:fresh']);
    expect(next(failing, session('due-longer', { saveRetryAt: NOW - 2 }))).toEqual(['save:due-longer']);
  });

  it('retries after 1 min, doubling to 30', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => retryPauseMs(n) / 60_000)).toEqual([1, 2, 4, 8, 16, 30, 30]);
  });
});

describe('budget', () => {
  it('does nothing at or under budget', () => {
    expect(plan([runner(10 * GB)], [session('a', COPIED)])).toEqual([]);
  });

  it('slims least recently used stopped sessions first and stops at the low water mark', () => {
    // 4 x 3.1 GB = 12.4 GB over a 10 GB budget; target 8.5 GB. Each slim frees 2 GB.
    const sessions = [session('newest', { lastActiveAt: ago(10) }), session('oldest', { lastActiveAt: ago(300) }), session('mid', { lastActiveAt: ago(100) }), session('old', { lastActiveAt: ago(200) })];
    const actions = plan([runner(sum(sessions))], sessions);
    expect(kinds(actions)).toEqual(['slim:oldest', 'slim:old']);
    expect(actions[0].expectFreedBytes).toBe(2 * GB);
  });

  it('evicts least recently used only after slimming is not enough, and never an unsaved session', () => {
    const sessions = [
      session('unsaved-oldest', { state: 'slim', lastActiveAt: ago(900), ...ws(5) }),
      session('old', { state: 'slim', lastActiveAt: ago(500), ...COPIED, ...ws(3) }),
      session('new', { state: 'slim', lastActiveAt: ago(200), ...COPIED, ...ws(3) }),
    ];
    // 11 GB over a 10 GB budget; target 8.5 GB: evicting old (3 GB) reaches 8 GB.
    expect(kinds(plan([runner(11 * GB)], sessions))).toEqual(['evict:old']);
    expect(kinds(plan([runner(60 * GB)], sessions))).toEqual(['evict:old', 'evict:new']);
  });

  it('evicts what the desktop has, or what never ran, before what is saved on the runner only', () => {
    const slim = { state: 'slim' as const, ...ws(3) };
    const sessions = [
      session('saved', { ...slim, ...SAVED, lastActiveAt: ago(900) }),
      session('never-ran', { ...slim, turn: 0, lastActiveAt: ago(800) }),
      session('copied', { ...slim, ...COPIED, lastActiveAt: ago(100) }),
      session('completed-saved', { ...slim, ...SAVED, ...DONE, lastActiveAt: ago(50) }),
    ];
    expect(kinds(plan([runner(60 * GB)], sessions))).toEqual(['evict:completed-saved', 'evict:never-ran', 'evict:copied', 'evict:saved']);
  });

  it('turns a planned slim into an eviction instead of doing both', () => {
    // Slimming frees 2 GB (12 -> 10), still above the 8.5 GB target.
    const sessions = [session('a', { ...COPIED, bytes: { ws: 10 * GB, home: 0, docker: 2 * GB } })];
    const actions = plan([runner(12 * GB)], sessions);
    expect(kinds(actions)).toEqual(['evict:a']);
    expect(actions[0].expectFreedBytes).toBe(12 * GB);
  });

  it('never slims or evicts a running, busy, channel-holding or process-holding session', () => {
    const big = { bytes: { ws: 5 * GB, home: 0, docker: 5 * GB }, ...COPIED };
    const sessions = [
      session('running', { ...big, state: 'running' }),
      session('busy', { ...big, busy: true }),
      session('channel', { ...big, openChannels: 1 }),
      session('process', { ...big, processes: 1 }),
      session('failed', { ...big, state: 'failed' }),
      session('creating', { ...big, state: 'creating' }),
    ];
    expect(plan([runner(60 * GB)], sessions).filter((a) => a.kind !== 'stop')).toEqual([]);
  });

  it('plans nothing destructive on a runner that is offline or whose inventory predates its last step', () => {
    const sessions = [session('a', COPIED)];
    expect(plan([runner(60 * GB, { inventoryFresh: false })], sessions)).toEqual([]);
    expect(plan([runner(60 * GB, { online: false })], sessions)).toEqual([]);
  });

  it('only plans for sessions on the runner that is over budget', () => {
    const sessions = [session('other', { runnerId: 'r2', ...COPIED })];
    expect(plan([runner(60 * GB), runner(0, { runnerId: 'r2' })], sessions)).toEqual([]);
  });

  it('passes over a session whose last step failed until its pause is over', () => {
    const sessions = [session('stuck', { ...COPIED, ...ws(5), state: 'slim', lastActiveAt: ago(900), stepRetryAt: NOW + 1 }), session('next', { ...COPIED, ...ws(5), state: 'slim' })];
    expect(kinds(plan([runner(12 * GB)], sessions))).toEqual(['evict:next']);
    sessions[0].stepRetryAt = NOW;
    expect(kinds(plan([runner(12 * GB)], sessions))).toEqual(['evict:stuck']);
  });
});

describe('cleanup by the size of the storage and the system disk', () => {
  /** 5 GB in the storage and 2 GB of Claude files on the system disk each, least recently used first. */
  const sessions = ['a', 'b', 'c', 'd'].map((id, i) => session(id, { state: 'slim', ...COPIED, lastActiveAt: ago(900 - i), bytes: { ws: 5 * GB, home: 2 * GB, docker: 0 } }));

  it('starts above 80% of the storage, under budget or not, and goes on to 70%', () => {
    expect(plan([storeRunner(80)], sessions)).toEqual([]);
    // 81 -> 70 takes three sessions of 5 GB in the storage.
    expect(kinds(plan([storeRunner(81)], sessions))).toEqual(['evict:a', 'evict:b', 'evict:c']);
    expect(kinds(plan([storeRunner(61)], sessions, [], { ...CONFIG, cleanupStart: 0.6, cleanupStop: 0.55 }))).toEqual(['evict:a', 'evict:b']);
  });

  it('once started, goes on to the stop mark even when a step freed less than expected', () => {
    expect(plan([storeRunner(75)], sessions)).toEqual([]);
    expect(kinds(plan([storeRunner(75, { cleaning: { store: true, budget: false } })], sessions))).toEqual(['evict:a']);
    expect(cleaningNow(storeRunner(75, { cleaning: { store: true, budget: true } }), CONFIG)).toEqual({ store: true, budget: false });
    expect(cleaningNow(storeRunner(70, { cleaning: { store: true, budget: false } }), CONFIG).store).toBe(false);
    expect(cleaningNow(runner(9 * GB, { cleaning: { store: false, budget: true } }), CONFIG).budget).toBe(true);
    expect(cleaningNow(runner(8.5 * GB, { cleaning: { store: false, budget: true } }), CONFIG).budget).toBe(false);
  });

  it('counts what the steps in flight will free, so it does not plan too much', () => {
    expect(kinds(plan([storeRunner(81, { freeing: { store: 5 * GB, system: 2 * GB } })], sessions.slice(1)))).toEqual(['evict:b', 'evict:c']);
    expect(plan([storeRunner(81, { freeing: { store: 11 * GB, system: 0 } })], sessions)).toEqual([]);
  });

  it('frees the system disk only with steps that free something there', () => {
    const disk = { total: 100 * GB, free: 7 * GB }; // 3 GB short of 10%
    const inStore = session('home-in-store', { state: 'slim', ...COPIED, homeInStore: true, lastActiveAt: ago(999), bytes: { ws: 5 * GB, home: 2 * GB, docker: 0 } });
    const slimmable = session('docker-only', { lastActiveAt: ago(998), bytes: { ws: GB, home: GB, docker: 9 * GB } });
    const bases = [base('superseded', { readyAt: ago(5 * HOUR) }), base('current')];
    expect(kinds(plan([storeRunner(50, { disk })], [inStore, slimmable, ...sessions], bases))).toEqual(['evict:a', 'evict:b']);
    expect(plan([storeRunner(50, { disk: { total: 100 * GB, free: 10 * GB } })], sessions)).toEqual([]);
  });

  it('does not free Claude files on the system disk for the sake of the storage', () => {
    const homeOnly = session('home-only', { state: 'slim', ...COPIED, lastActiveAt: ago(999), bytes: { ws: 0, home: 2 * GB, docker: 0 } });
    const homeInStore = session('home-in-store', { state: 'slim', ...COPIED, homeInStore: true, lastActiveAt: ago(998), bytes: { ws: 0, home: 12 * GB, docker: 0 } });
    expect(kinds(plan([storeRunner(81)], [homeOnly, homeInStore]))).toEqual(['evict:home-in-store']);
  });
});

describe('timed slim', () => {
  const TIMED: PolicyConfig = { ...CONFIG, slimAfterMs: 24 * 60 * 60_000 };

  it('slims a stopped session idle past slimAfterMs under budget, but not a recent, running or already slim one', () => {
    const sessions = [
      session('old', { lastActiveAt: ago(25 * 60) }),
      session('recent', { lastActiveAt: ago(23 * 60) }),
      session('running', { state: 'running', lastActiveAt: ago(25 * 60), processes: 1 }),
      session('slim', { state: 'slim', lastActiveAt: ago(25 * 60), ...ws(1) }),
    ];
    expect(kinds(plan([runner(GB)], sessions, [], TIMED))).toEqual(['slim:old']);
    expect(plan([runner(GB)], sessions)).toEqual([]);
  });

  it('does not plan a second step for a session the budget already acts on', () => {
    const sessions = [session('a', { lastActiveAt: ago(25 * 60) }), session('b', { lastActiveAt: ago(26 * 60) })];
    const actions = planPolicy(NOW, TIMED, [runner(sum(sessions) + 9 * GB)], sessions);
    expect(actions.length).toBeGreaterThan(0);
    expect(new Set(kinds(actions).map((k) => k.split(':')[1])).size).toBe(actions.length);
  });
});

describe('completed sessions', () => {
  const running = { ...DONE, state: 'running' as const, lastActiveAt: ago(1) };

  it('stops one at once when its work may be freed, saves it first otherwise, and leaves one that is about to start a turn', () => {
    const sessions = [
      session('saved', { ...running, ...SAVED }),
      session('unsaved', running),
      session('working', { ...running, processes: 1 }),
      session('starting', { ...running, ...COPIED, starting: true }),
      session('not-due', { ...running, ...COPIED, stepRetryAt: NOW + 1 }),
    ];
    expect(kinds(planPolicy(NOW, CONFIG, [runner(0)], sessions))).toEqual(['stop:saved', 'save:unsaved']);
  });

  it('slims a stopped one at once and evicts it an hour after it was marked or last used', () => {
    const over = (completedAt: string, lastActiveAt: string) => ({ ...DONE, completedAt, lastActiveAt });
    const sessions = [
      session('fresh', { ...over(ago(1), ago(300)), ...SAVED }),
      session('used-since', { ...over(ago(300), ago(59)), ...COPIED }),
      session('unsaved', over(ago(300), ago(300))),
      session('slim', { ...over(ago(59), ago(300)), ...COPIED, state: 'slim', ...ws(1) }),
      session('slim-hour', { ...over(ago(61), ago(61)), ...SAVED, state: 'slim', ...ws(1) }),
      session('hour', { ...over(ago(61), ago(300)), ...COPIED }),
    ];
    expect(kinds(plan([runner(0)], sessions))).toEqual(['slim:fresh', 'slim:used-since', 'evict:slim-hour', 'evict:hour']);
  });

  it('counts the turn that marked it, and treats it like any other once a later turn started', () => {
    const again = { ...DONE, completedTurn: 2, ...COPIED };
    expect(isCompleted(session('s', DONE))).toBe(true);
    expect(isCompleted(session('s', again))).toBe(false);
    expect(isCompleted(session('s', { ...DONE, completed: false }))).toBe(false);
    expect(plan([runner(0)], [session('a', { ...again, state: 'running', lastActiveAt: ago(14) }), session('b', again)])).toEqual([]);
    // Nor does cleanup take it first.
    const slim = { state: 'slim' as const, ...ws(3), ...COPIED };
    expect(kinds(plan([runner(11 * GB)], [session('again', { ...slim, ...again }), session('older', { ...slim, lastActiveAt: ago(90) })]))).toEqual(['evict:older']);
  });
});

describe('early stops', () => {
  const idle = (id: string, minutes: number, over: Partial<SessionFacts> = {}) => session(id, { state: 'running', ...COPIED, lastActiveAt: ago(minutes), ...ws(3), ...over });

  it('stops idle running sessions when cleanup cannot get back above the floor or under the budget, least recently used first and no more than needed', () => {
    const sessions = [idle('b', 5), idle('a', 9), idle('recent', 1), idle('unsaved', 14, { copiedTurn: 2 }), idle('starting', 14, { starting: true }), idle('port', 14, { openChannels: 1 })];
    // 8 GB free of 100, and 10 are needed: one session of 3 GB.
    expect(kinds(plan([storeRunner(92)], sessions))).toEqual(['stop:a']);
    expect(kinds(plan([storeRunner(95)], sessions))).toEqual(['stop:a', 'stop:b']);
    expect(kinds(plan([runner(12 * GB)], sessions))).toEqual(['stop:a']);
    // What a stopped session, a step in flight or a stop in flight frees counts first.
    expect(kinds(plan([storeRunner(92)], [...sessions, session('stopped', { ...COPIED, state: 'slim', ...ws(3) })]))).toEqual(['evict:stopped']);
    expect(plan([storeRunner(92, { freeing: { store: 3 * GB, system: 0 } })], sessions)).toEqual([]);
    expect(plan([storeRunner(92, { stopping: { store: 3 * GB, system: 0 } })], sessions)).toEqual([]);
    expect(plan([storeRunner(92, { inventoryFresh: false })], sessions)).toEqual([]);
  });

  it('does not stop anything early just because the cleanup mark is passed, nor a session that frees nothing of what is short', () => {
    expect(plan([storeRunner(85)], [idle('a', 9)])).toEqual([]);
    expect(plan([storeRunner(92)], [idle('a', 9, { bytes: { ws: 0, home: 5 * GB, docker: 0 } })])).toEqual([]);
  });

  it('lets a start wait for them instead of refusing it', () => {
    const admit = (r: RunnerFacts, ...sessions: SessionFacts[]) => checkAdmission(r, sessions, [], NOW, CONFIG).verdict;
    expect(admit(storeRunner(92), idle('a', 5))).toBe('wait');
    expect(admit(runner(12 * GB), idle('a', 5))).toBe('wait');
    expect(admit(storeRunner(92), idle('a', 1))).toBe('refuse');
    expect(admit(storeRunner(92), idle('a', 5, { copiedTurn: 2 }))).toBe('refuse');
    // Being stopped, it is busy, and still about to be freed.
    expect(admit(storeRunner(92, { stopping: { store: 3 * GB, system: 0 } }), idle('a', 5, { busy: true }))).toBe('wait');
  });
});

describe('prebuild builder sessions', () => {
  it('are exempt from saves, idle stop, timed slim, budget slim and eviction', () => {
    const TIMED: PolicyConfig = { ...CONFIG, slimAfterMs: 60_000 };
    const sessions = [
      session('pb-b-000000000001', { state: 'running', lastActiveAt: ago(600) }),
      session('pb-b-000000000002', { ...COPIED, lastActiveAt: ago(600), bytes: { ws: 20 * GB, home: 0, docker: 20 * GB } }),
    ];
    expect(planPolicy(NOW, TIMED, [runner(60 * GB)], sessions)).toEqual([]);
  });

  it('do not count as working or unsaved sessions in an admission refusal', () => {
    const sessions = [session('pb-b-000000000001', { state: 'running', ...ws(12) }), session('u1', { state: 'running', ...ws(12) })];
    expect(checkAdmission(runner(24 * GB), sessions, [], NOW, CONFIG)).toMatchObject({ verdict: 'refuse', working: 0, unsaved: 1 });
  });
});

describe('base purge', () => {
  const TTL: PolicyConfig = { ...CONFIG, baseUnusedTtlMs: 24 * HOUR * 60_000, baseIdleTtlMs: 7 * 24 * HOUR * 60_000 };

  it('deletes a current base only when nothing used it for baseIdleTtlMs, counted from when it was ready if nothing ever did', () => {
    const bases = [
      base('idle', { useCount: 3, readyAt: ago(30 * 24 * HOUR), lastUsedAt: ago(8 * 24 * HOUR) }),
      base('recent', { repoId: 'r2', useCount: 3, readyAt: ago(30 * 24 * HOUR), lastUsedAt: ago(6 * 24 * HOUR) }),
      base('never-used', { repoId: 'r3', readyAt: ago(8 * 24 * HOUR) }),
      base('never-used-younger', { repoId: 'r4', readyAt: ago(6 * 24 * HOUR) }),
    ];
    const actions = planPolicy(NOW, TTL, [runner(0)], [], bases);
    expect(kinds(actions)).toEqual(['deleteBase:idle', 'deleteBase:never-used']);
    expect(actions[0].reason).toMatch(/^idle/);
  });

  it('keeps both bases of a repo when sessions of two dev containers alternate', () => {
    const bases = [
      base('first', { envKey: 'dc1:a', readyAt: ago(5 * 24 * HOUR), useCount: 2, lastUsedAt: ago(2 * 24 * HOUR) }),
      base('second', { envKey: 'dc1:b', readyAt: ago(4 * 24 * HOUR), useCount: 2, lastUsedAt: ago(3 * 24 * HOUR) }),
    ];
    expect(planPolicy(NOW, TTL, [runner(60 * GB)], [], bases)).toEqual([]);
    bases[0].lastUsedAt = ago(4.5 * 24 * HOUR); // not since the second was ready
    expect(kinds(planPolicy(NOW, TTL, [runner(0)], [], bases))).toEqual(['deleteBase:first']);
  });

  it('deletes a superseded base of the same repo on the same runner once it is unused for baseUnusedTtlMs', () => {
    const bases = [
      base('newer', { envKey: 'dc1:new', readyAt: ago(2 * HOUR), useCount: 1, lastUsedAt: ago(1 * HOUR) }),
      base('older-stale', { envKey: 'dc1:old', readyAt: ago(30 * 24 * HOUR), useCount: 5, lastUsedAt: ago(25 * HOUR) }),
      base('older-unused', { envKey: 'dc1:older', readyAt: ago(26 * HOUR) }),
      base('older-fresh', { envKey: 'dc1:mid', readyAt: ago(4 * HOUR), useCount: 1, lastUsedAt: ago(3 * HOUR) }),
      base('other-runner', { runnerId: 'r2', envKey: 'dc1:old', readyAt: ago(30 * 24 * HOUR), useCount: 5, lastUsedAt: ago(25 * HOUR) }),
    ];
    const actions = planPolicy(NOW, TTL, [runner(0), runner(0, { runnerId: 'r2' })], [], bases);
    expect(kinds(actions)).toEqual(['deleteBase:older-stale', 'deleteBase:older-unused']);
    expect(actions[0].reason).toMatch(/^superseded/);
  });

  it('never deletes a building, failed, busy base, or one on an offline runner', () => {
    const stale = { readyAt: ago(30 * 24 * HOUR), createdAt: ago(30 * 24 * HOUR) };
    const bases = [
      base('building', { ...stale, state: 'building', readyAt: undefined }),
      base('failed', { ...stale, state: 'failed', repoId: 'r2' }),
      base('pinned', { ...stale, busy: true, repoId: 'r3' }),
      base('offline', { ...stale, runnerId: 'r2', repoId: 'r4' }),
    ];
    expect(planPolicy(NOW, TTL, [runner(0), runner(0, { runnerId: 'r2', online: false })], [], bases)).toEqual([]);
  });
});

describe('budget with bases (rev 4)', () => {
  it('slims, then evicts, and deletes bases only when that is not enough', () => {
    const sessions = [
      session('stopped', { lastActiveAt: ago(300), bytes: { ws: 1 * GB, home: 0, docker: 1 * GB } }),
      session('copied', { state: 'slim', lastActiveAt: ago(500), ...COPIED, ...ws(3) }),
    ];
    const bases = [base('superseded', { readyAt: ago(5 * HOUR) }), base('current')];
    // Target 8.5 GB: slim (1) + evict (3) turns 12 GB into 8, but 14 GB into 10.
    expect(kinds(plan([runner(12 * GB)], sessions, bases))).toEqual(['slim:stopped', 'evict:copied']);
    const actions = plan([runner(14 * GB)], sessions, bases);
    expect(kinds(actions)).toEqual(['slim:stopped', 'evict:copied', 'deleteBase:superseded']);
    expect(actions[2]).toMatchObject({ forSpace: true, expectFreedBytes: 4 * GB });
  });

  it('deletes only superseded bases for space, least recently used first, and none used in the last hour or mostly shared with sessions', () => {
    const newer = (repoId: string, readyAt = ago(2 * HOUR)) => base(`current-${repoId}`, { repoId, envKey: 'dc1:new', readyAt });
    const old = { envKey: 'dc1:old', readyAt: ago(30 * HOUR), useCount: 2 };
    const bases = [
      newer('r1'), base('older', { ...old, repoId: 'r1', lastUsedAt: ago(4 * HOUR) }),
      newer('r2'), base('oldest', { ...old, repoId: 'r2', lastUsedAt: ago(20 * HOUR) }),
      newer('r3', ago(20)), base('recent', { ...old, repoId: 'r3', lastUsedAt: ago(30) }),
      newer('r4'), base('mostly-shared', { ...old, repoId: 'r4', lastUsedAt: ago(22 * HOUR), exclusiveBytes: 1 * GB }),
      base('alone', { repoId: 'r5', readyAt: ago(30 * HOUR), useCount: 2, lastUsedAt: ago(29 * HOUR) }),
    ];
    expect(kinds(plan([runner(60 * GB)], [], bases))).toEqual(['deleteBase:oldest', 'deleteBase:older']);
    // A start does not wait for a current base to go.
    expect(checkAdmission(storeRunner(92), [], [base('current', { readyAt: ago(30 * HOUR) })], NOW, CONFIG)).toMatchObject({ verdict: 'refuse' });
  });

  it('slims and evicts completed sessions before touching any other, but never an unsaved one', () => {
    const sessions = [
      session('old', { ...COPIED, lastActiveAt: ago(900) }),
      session('done', { ...DONE, ...COPIED, lastActiveAt: ago(30) }),
      session('done-unsaved', { ...DONE, lastActiveAt: ago(25) }),
      session('done-running', { ...DONE, state: 'running', processes: 1, lastActiveAt: ago(30) }),
    ];
    // Each session holds 3.1 GB, 2 of them docker. Target 8.5 GB.
    expect(kinds(plan([runner(10.5 * GB)], sessions))).toEqual(['slim:done']);
    expect(kinds(plan([runner(13.6 * GB)], sessions))).toEqual(['slim:done-unsaved', 'evict:done']);
    expect(kinds(plan([runner(15.6 * GB)], sessions))).toEqual(['slim:done-unsaved', 'evict:done', 'slim:old']);
  });
});

describe('admission', () => {
  const admit = (r: RunnerFacts, sessions: SessionFacts[], config = CONFIG) => checkAdmission(r, sessions, [], NOW, config);

  it('admits when under budget, or when eviction can bring usage under budget', () => {
    expect(admit(runner(5 * GB), [])).toEqual({ verdict: 'ok' });
    expect(admit(runner(12 * GB), [session('a', { ...SAVED, ...ws(4), state: 'slim' })])).toEqual({ verdict: 'ok' });
  });

  it('refuses with bytes used, budget and who holds the space when nothing more can be freed', () => {
    const sessions = [
      session('u1', { state: 'running', processes: 1, ...ws(6) }),
      session('u2', { state: 'slim', ...ws(6) }),
      session('gone', { state: 'evicted', ...ws(0) }),
    ];
    const result = admit(runner(12 * GB), sessions);
    expect(result).toMatchObject({ verdict: 'refuse', usedBytes: 12 * GB, budgetBytes: 10 * GB, working: 1, unsaved: 1 });
    if (result.verdict !== 'ok') expect(result.message).toMatch(/12\.0 GB used of a 10\.0 GB budget.*1 session\(s\) are working and 1 are not saved yet/);
  });

  it('below the store floor waits for cleanup that can lift it, and refuses otherwise', () => {
    const unsaved = [session('u1', { state: 'running', ...ws(2) })];
    const refused = admit(storeRunner(92), unsaved);
    expect(refused).toMatchObject({ verdict: 'refuse', storeFreeBytes: 8 * GB });
    if (refused.verdict !== 'ok') expect(refused.message).toMatch(/disk store has 8\.0 GB free of 100\.0 GB.*needs 10\.0 GB/);
    const slimmable = [session('s1', { bytes: { ws: 1 * GB, home: 0, docker: 3 * GB } })];
    expect(admit(storeRunner(92), slimmable)).toMatchObject({ verdict: 'wait', storeFreeBytes: 11 * GB });
    // A session whose last step failed is still something to free; so is a step in flight.
    expect(admit(storeRunner(92), [{ ...slimmable[0], stepRetryAt: NOW + 1 }])).toMatchObject({ verdict: 'wait' });
    expect(admit(storeRunner(92, { freeing: { store: 3 * GB, system: 0 } }), unsaved)).toMatchObject({ verdict: 'wait' });
    expect(admit(storeRunner(92), unsaved, { ...CONFIG, storeFloor: 0.05 })).toEqual({ verdict: 'ok' });
    // Between the cleanup mark and the floor there is room to start at once.
    expect(admit(storeRunner(85), unsaved)).toEqual({ verdict: 'ok' });
  });
});
