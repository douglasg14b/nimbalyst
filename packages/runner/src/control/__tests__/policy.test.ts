// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkAdmission, isKitConfirmed, planPolicy, type BaseFacts, type PolicyAction, type PolicyConfig, type RunnerFacts, type SessionFacts } from '../policy.ts';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const CONFIG: PolicyConfig = { idleStopMs: 15 * 60_000, lowWater: 0.85 };
const GB = 1_000_000_000;

function session(id: string, over: Partial<SessionFacts> = {}): SessionFacts {
  return {
    sessionId: id,
    runnerId: 'r1',
    state: 'stopped',
    createdAt: ago(600),
    lastActiveAt: ago(60),
    bytes: { ws: 1 * GB, home: 0.1 * GB, docker: 2 * GB },
    processes: 0,
    openChannels: 0,
    busy: false,
    ...over,
  };
}
const confirmed = (minutesAgo: number, lastActiveMinutesAgo = minutesAgo + 1) => ({ lastActiveAt: ago(lastActiveMinutesAgo), kitConfirmedAt: ago(minutesAgo) });

function runner(nimBytes: number, over: Partial<RunnerFacts> = {}): RunnerFacts {
  return { runnerId: 'r1', online: true, budgetBytes: 10 * GB, nimBytes, inventoryFresh: true, busy: false, ...over };
}
const sum = (sessions: SessionFacts[]) => sessions.reduce((n, s) => n + s.bytes.ws + s.bytes.home + s.bytes.docker, 0);
const kinds = (actions: PolicyAction[]) => actions.map((a) => `${a.kind}:${a.kind === 'deleteBase' ? a.baseId : a.sessionId}`);
const HOUR = 60;
function base(id: string, over: Partial<BaseFacts> = {}): BaseFacts {
  return {
    baseId: id, runnerId: 'r1', repoId: 'repo', envKey: 'dc1:x', commit: 'c', state: 'ready',
    createdAt: ago(3 * HOUR), readyAt: ago(2 * HOUR), useCount: 0, bytes: 4 * GB, exclusiveBytes: 4 * GB, busy: false,
    ...over,
  };
}
/** A rev 4 runner: nimBytes is store used plus homes. */
function storeRunner(nimBytes: number, store: { total: number; free: number }, over: Partial<RunnerFacts> = {}): RunnerFacts {
  return runner(nimBytes, { store: { ...store, used: store.total - store.free }, ...over });
}

describe('isKitConfirmed', () => {
  it('is true only when the kit was confirmed at or after the last activity', () => {
    expect(isKitConfirmed({ lastActiveAt: ago(5), kitConfirmedAt: ago(5) })).toBe(true);
    expect(isKitConfirmed({ lastActiveAt: ago(5), kitConfirmedAt: ago(6) })).toBe(false);
    expect(isKitConfirmed({ lastActiveAt: ago(5) })).toBe(false);
  });
});

describe('idle stop', () => {
  it('stops a running session idle past idleStopMs with no process and no channel, and nothing else', () => {
    const sessions = [
      session('idle', { state: 'running', lastActiveAt: ago(16) }),
      session('recent', { state: 'running', lastActiveAt: ago(14) }),
      session('process', { state: 'running', lastActiveAt: ago(60), processes: 1 }),
      session('channel', { state: 'running', lastActiveAt: ago(60), openChannels: 1 }),
      session('busy', { state: 'running', lastActiveAt: ago(60), busy: true }),
    ];
    expect(kinds(planPolicy(NOW, CONFIG, [runner(0)], sessions))).toEqual(['stop:idle']);
  });

  it('does nothing for a runner that is offline', () => {
    const sessions = [session('idle', { state: 'running', lastActiveAt: ago(60) })];
    expect(planPolicy(NOW, CONFIG, [runner(0, { online: false })], sessions)).toEqual([]);
  });
});

describe('budget', () => {
  it('does nothing at or under budget', () => {
    const sessions = [session('a', confirmed(1, 90))];
    expect(planPolicy(NOW, CONFIG, [runner(10 * GB)], sessions)).toEqual([]);
  });

  it('slims least recently used stopped sessions first and stops at the low water mark', () => {
    // 4 x 3.1 GB = 12.4 GB over a 10 GB budget; target 8.5 GB. Each slim frees 2 GB.
    const sessions = [session('newest', { lastActiveAt: ago(10) }), session('oldest', { lastActiveAt: ago(300) }), session('mid', { lastActiveAt: ago(100) }), session('old', { lastActiveAt: ago(200) })];
    const actions = planPolicy(NOW, CONFIG, [runner(sum(sessions))], sessions);
    expect(kinds(actions)).toEqual(['slim:oldest', 'slim:old']);
    expect(actions[0].expectFreedBytes).toBe(2 * GB);
  });

  it('evicts kit-confirmed sessions LRU only after slimming is not enough, and never an unconfirmed one', () => {
    const sessions = [
      session('unconfirmed-oldest', { state: 'slim', lastActiveAt: ago(900), bytes: { ws: 5 * GB, home: 0, docker: 0 } }),
      session('confirmed-old', { state: 'slim', ...confirmed(400, 500), bytes: { ws: 3 * GB, home: 0, docker: 0 } }),
      session('confirmed-new', { state: 'slim', ...confirmed(100, 200), bytes: { ws: 3 * GB, home: 0, docker: 0 } }),
    ];
    // 11 GB over a 10 GB budget; target 8.5 GB: evicting confirmed-old (3 GB) reaches 8 GB.
    expect(kinds(planPolicy(NOW, CONFIG, [runner(11 * GB)], sessions))).toEqual(['evict:confirmed-old']);
  });

  it('turns a planned slim into an eviction instead of doing both', () => {
    // Slimming frees 2 GB (12 -> 10), still above the 8.5 GB target.
    const sessions = [session('a', { ...confirmed(100, 200), bytes: { ws: 10 * GB, home: 0, docker: 2 * GB } })];
    const actions = planPolicy(NOW, CONFIG, [runner(12 * GB)], sessions);
    expect(kinds(actions)).toEqual(['evict:a']);
    expect(actions[0].expectFreedBytes).toBe(12 * GB);
  });

  it('never slims or evicts a running, busy, channel-holding or process-holding session', () => {
    const big = { bytes: { ws: 5 * GB, home: 0, docker: 5 * GB }, ...confirmed(1, 300) };
    const sessions = [
      session('running', { ...big, state: 'running' }),
      session('busy', { ...big, busy: true }),
      session('channel', { ...big, openChannels: 1 }),
      session('process', { ...big, processes: 1 }),
      session('failed', { ...big, state: 'failed' }),
      session('creating', { ...big, state: 'creating' }),
    ];
    expect(planPolicy(NOW, CONFIG, [runner(60 * GB)], sessions).filter((a) => a.kind !== 'stop')).toEqual([]);
  });

  it('treats activity after the confirmation as unconfirmed', () => {
    const sessions = [session('a', { state: 'slim', lastActiveAt: ago(30), kitConfirmedAt: ago(31), bytes: { ws: 20 * GB, home: 0, docker: 0 } })];
    expect(planPolicy(NOW, CONFIG, [runner(20 * GB)], sessions)).toEqual([]);
  });

  it('plans nothing destructive on a busy runner or one whose inventory predates its last step', () => {
    const sessions = [session('a', confirmed(100, 200))];
    expect(planPolicy(NOW, CONFIG, [runner(60 * GB, { busy: true })], sessions)).toEqual([]);
    expect(planPolicy(NOW, CONFIG, [runner(60 * GB, { inventoryFresh: false })], sessions)).toEqual([]);
    expect(planPolicy(NOW, CONFIG, [runner(60 * GB, { online: false })], sessions)).toEqual([]);
  });

  it('only plans for sessions on the runner that is over budget', () => {
    const sessions = [session('other', { runnerId: 'r2', ...confirmed(100, 200) })];
    expect(planPolicy(NOW, CONFIG, [runner(60 * GB), runner(0, { runnerId: 'r2' })], sessions)).toEqual([]);
  });
});

describe('timed slim', () => {
  const TIMED: PolicyConfig = { ...CONFIG, slimAfterMs: 24 * 60 * 60_000 };

  it('slims a stopped session idle past slimAfterMs under budget, but not a recent, running or already slim one', () => {
    const sessions = [
      session('old', { lastActiveAt: ago(25 * 60) }),
      session('recent', { lastActiveAt: ago(23 * 60) }),
      session('running', { state: 'running', lastActiveAt: ago(25 * 60), processes: 1 }),
      session('slim', { state: 'slim', lastActiveAt: ago(25 * 60), bytes: { ws: GB, home: 0, docker: 0 } }),
    ];
    expect(kinds(planPolicy(NOW, TIMED, [runner(GB)], sessions))).toEqual(['slim:old']);
    expect(planPolicy(NOW, CONFIG, [runner(GB)], sessions)).toEqual([]);
  });

  it('does not plan a second step for a session the budget already acts on', () => {
    const sessions = [session('a', { lastActiveAt: ago(25 * 60) }), session('b', { lastActiveAt: ago(26 * 60) })];
    const actions = planPolicy(NOW, TIMED, [runner(sum(sessions) + 9 * GB)], sessions);
    expect(new Set(kinds(actions).map((k) => k.split(':')[1])).size).toBe(actions.length);
  });
});

describe('prebuild builder sessions', () => {
  it('are exempt from idle stop, timed slim, budget slim and eviction', () => {
    const TIMED: PolicyConfig = { ...CONFIG, slimAfterMs: 60_000 };
    const sessions = [
      session('pb-b-000000000001', { state: 'running', lastActiveAt: ago(600) }),
      session('pb-b-000000000002', { ...confirmed(100, 200), lastActiveAt: ago(600), kitConfirmedAt: ago(500), bytes: { ws: 20 * GB, home: 0, docker: 20 * GB } }),
    ];
    expect(planPolicy(NOW, TIMED, [runner(60 * GB)], sessions)).toEqual([]);
  });

  it('do not count as unconfirmed sessions in an admission refusal', () => {
    const sessions = [session('pb-b-000000000001', { state: 'running', bytes: { ws: 6 * GB, home: 0, docker: 6 * GB } }), session('u1', { state: 'running', bytes: { ws: 12 * GB, home: 0, docker: 0 } })];
    const result = checkAdmission(runner(24 * GB), sessions, 0.85);
    expect(result).toMatchObject({ ok: false, unconfirmed: 1 });
  });
});

describe('base purge', () => {
  const TTL: PolicyConfig = { ...CONFIG, baseUnusedTtlMs: 24 * HOUR * 60_000, baseIdleTtlMs: 7 * 24 * HOUR * 60_000 };

  it('deletes a ready base never used for baseUnusedTtlMs, but not a younger or used one', () => {
    const bases = [
      base('old-unused', { readyAt: ago(25 * HOUR) }),
      base('young-unused', { readyAt: ago(23 * HOUR) }),
      base('old-used', { readyAt: ago(25 * HOUR), useCount: 1, lastUsedAt: ago(25 * HOUR), repoId: 'other' }),
    ];
    const actions = planPolicy(NOW, TTL, [runner(0)], [], bases);
    expect(kinds(actions)).toEqual(['deleteBase:old-unused']);
    expect(actions[0].reason).toMatch(/^unused/);
  });

  it('deletes a base last used more than baseIdleTtlMs ago', () => {
    const bases = [base('idle', { useCount: 3, readyAt: ago(30 * 24 * HOUR), lastUsedAt: ago(8 * 24 * HOUR) }), base('recent', { repoId: 'r2', useCount: 3, readyAt: ago(30 * 24 * HOUR), lastUsedAt: ago(6 * 24 * HOUR) })];
    const actions = planPolicy(NOW, TTL, [runner(0)], [], bases);
    expect(kinds(actions)).toEqual(['deleteBase:idle']);
    expect(actions[0].reason).toMatch(/^idle/);
  });

  it('deletes a superseded base of the same repo on the same runner once it is unused for baseUnusedTtlMs', () => {
    const bases = [
      base('newer', { envKey: 'dc1:new', readyAt: ago(2 * HOUR), useCount: 1, lastUsedAt: ago(1 * HOUR) }),
      base('older-stale', { envKey: 'dc1:old', readyAt: ago(30 * 24 * HOUR), useCount: 5, lastUsedAt: ago(25 * HOUR) }),
      base('older-fresh', { envKey: 'dc1:mid', readyAt: ago(3 * HOUR), useCount: 1, lastUsedAt: ago(2 * HOUR) }),
      base('other-runner', { runnerId: 'r2', envKey: 'dc1:old', readyAt: ago(30 * 24 * HOUR), useCount: 5, lastUsedAt: ago(25 * HOUR) }),
    ];
    const actions = planPolicy(NOW, TTL, [runner(0), runner(0, { runnerId: 'r2' })], [], bases);
    expect(kinds(actions)).toEqual(['deleteBase:older-stale']);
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

describe('budget with bases and the store floor (rev 4)', () => {
  it('slims, then evicts, and deletes bases only when that is not enough', () => {
    const sessions = [
      session('stopped', { lastActiveAt: ago(300), bytes: { ws: 1 * GB, home: 0, docker: 1 * GB } }),
      session('confirmed', { state: 'slim', ...confirmed(400, 500), bytes: { ws: 3 * GB, home: 0, docker: 0 } }),
    ];
    const bases = [base('idle', { useCount: 2, lastUsedAt: ago(5 * HOUR) })];
    // Target 8.5 GB: slim (1) + evict (3) turns 12 GB into 8, but 14 GB into 10.
    expect(kinds(planPolicy(NOW, CONFIG, [runner(12 * GB)], sessions, bases))).toEqual(['slim:stopped', 'evict:confirmed']);
    const actions = planPolicy(NOW, CONFIG, [runner(14 * GB)], sessions, bases);
    expect(kinds(actions)).toEqual(['slim:stopped', 'evict:confirmed', 'deleteBase:idle']);
    expect(actions[2]).toMatchObject({ budget: true, expectFreedBytes: 4 * GB });
  });

  it('deletes superseded bases first, then the least recently used, and none used in the last hour or mostly shared with sessions', () => {
    const bases = [
      base('lru', { repoId: 'r2', useCount: 2, lastUsedAt: ago(20 * HOUR) }),
      base('newer', { envKey: 'dc1:new', readyAt: ago(3 * HOUR), useCount: 2, lastUsedAt: ago(2 * HOUR) }),
      base('superseded', { envKey: 'dc1:old', readyAt: ago(9 * HOUR), useCount: 2, lastUsedAt: ago(4 * HOUR) }),
      base('recent', { repoId: 'r3', useCount: 2, lastUsedAt: ago(30) }),
      base('mostly-shared', { repoId: 'r4', useCount: 2, lastUsedAt: ago(22 * HOUR), exclusiveBytes: 1 * GB }),
    ];
    expect(kinds(planPolicy(NOW, CONFIG, [runner(60 * GB)], [], bases))).toEqual(['deleteBase:superseded', 'deleteBase:lru', 'deleteBase:newer']);
  });

  it('slims and evicts completed sessions before touching any other, but never an unconfirmed one', () => {
    const sessions = [
      session('old', { ...confirmed(800, 900) }),
      session('done', { completed: true, ...confirmed(20, 30) }),
      session('done-unconfirmed', { completed: true, lastActiveAt: ago(25) }),
      session('done-running', { completed: true, state: 'running', processes: 1, ...confirmed(20, 30) }),
    ];
    // Each session holds 3.1 GB, 2 of them docker. Target 8.5 GB.
    expect(kinds(planPolicy(NOW, CONFIG, [runner(10.5 * GB)], sessions))).toEqual(['slim:done']);
    expect(kinds(planPolicy(NOW, CONFIG, [runner(13.6 * GB)], sessions))).toEqual(['slim:done-unconfirmed', 'evict:done']);
    expect(kinds(planPolicy(NOW, CONFIG, [runner(15.6 * GB)], sessions))).toEqual(['slim:done-unconfirmed', 'evict:done', 'slim:old']);
  });

  it('frees space when the store is below its floor even under budget', () => {
    const sessions = [session('stopped', { lastActiveAt: ago(300), bytes: { ws: 1 * GB, home: 0, docker: 3 * GB } })];
    // 100 GB store, 5 GB free: 5 GB short of the 10% floor; the budget (10 GB) is not exceeded.
    expect(kinds(planPolicy(NOW, CONFIG, [storeRunner(4 * GB, { total: 100 * GB, free: 5 * GB })], sessions))).toEqual(['slim:stopped']);
    expect(planPolicy(NOW, CONFIG, [storeRunner(4 * GB, { total: 100 * GB, free: 50 * GB })], sessions)).toEqual([]);
  });

  it('admission refuses below the store floor unless slimming and evicting can lift it', () => {
    const unconfirmed = [session('u1', { state: 'running', bytes: { ws: 2 * GB, home: 0, docker: 0 } })];
    const refused = checkAdmission(storeRunner(2 * GB, { total: 100 * GB, free: 8 * GB }), unconfirmed, 0.85);
    expect(refused).toMatchObject({ ok: false, storeFreeBytes: 8 * GB });
    if (!refused.ok) expect(refused.message).toMatch(/disk store would have 8\.0 GB free of 100\.0 GB.*under the 10\.0 GB floor/);
    const slimmable = [session('s1', { lastActiveAt: ago(300), bytes: { ws: 1 * GB, home: 0, docker: 3 * GB } })];
    expect(checkAdmission(storeRunner(4 * GB, { total: 100 * GB, free: 8 * GB }), slimmable, 0.85)).toEqual({ ok: true });
    expect(checkAdmission(storeRunner(2 * GB, { total: 100 * GB, free: 8 * GB }), unconfirmed, 0.85, { storeFloor: 0.05 })).toEqual({ ok: true });
  });
});

describe('legacy (rev 3) sessions on a rev 4 runner', () => {
  it('purges a kit-confirmed legacy session with zero bytes, never an unconfirmed one', () => {
    const zero = { bytes: { ws: 0, home: 0, docker: 0 } };
    const sessions = [
      session('legacy-confirmed', { ...zero, state: 'slim', legacy: true, ...confirmed(100, 200) }),
      session('legacy-unconfirmed', { ...zero, state: 'slim', legacy: true }),
      session('not-legacy', { ...zero, state: 'slim', ...confirmed(100, 200) }),
    ];
    const actions = planPolicy(NOW, CONFIG, [runner(0)], sessions);
    expect(kinds(actions)).toEqual(['evict:legacy-confirmed']);
    expect(planPolicy(NOW, CONFIG, [runner(0, { inventoryFresh: false })], sessions)).toEqual([]);
  });
});

describe('admission', () => {
  it('admits when under budget, or when eviction can bring usage under budget', () => {
    expect(checkAdmission(runner(5 * GB), [], 0.85)).toEqual({ ok: true });
    const sessions = [session('a', { ...confirmed(100, 200), bytes: { ws: 4 * GB, home: 0, docker: 0 }, state: 'slim' })];
    expect(checkAdmission(runner(12 * GB), sessions, 0.85)).toEqual({ ok: true });
  });

  it('refuses with bytes used, budget and the unconfirmed count when nothing more can be freed', () => {
    const sessions = [
      session('u1', { state: 'running', bytes: { ws: 6 * GB, home: 0, docker: 0 } }),
      session('u2', { state: 'slim', bytes: { ws: 6 * GB, home: 0, docker: 0 } }),
      session('gone', { state: 'evicted', bytes: { ws: 0, home: 0, docker: 0 } }),
    ];
    const result = checkAdmission(runner(12 * GB), sessions, 0.85);
    expect(result).toMatchObject({ ok: false, usedBytes: 12 * GB, budgetBytes: 10 * GB, unconfirmed: 2 });
    if (!result.ok) expect(result.message).toMatch(/12\.0 GB used of a 10\.0 GB budget.*2 session/);
  });
});
