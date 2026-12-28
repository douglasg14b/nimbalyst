// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { SessionMemory } from '@nimbalyst/runner/protocol';
import type { RunnerBaseRecord, RunnerRecord, RunnerSessionRecord } from '../../../store/atoms/runners';
import {
  cleanupView,
  deleteFromRunnerWarning,
  forceUpdateMessage,
  formatRunnerBytes,
  isReplacedBase,
  listedSessions,
  memoryView,
  onlyOnRunnerText,
  runnerStateLabel,
  sessionMemoryLabel,
  sessionMemoryRows,
  sessionRefusals,
  sessionNotes,
  sessionWork,
  sessionsUsingBase,
  storeSegments,
  systemSegments,
  type DiskSegment,
} from '../runnerFormat';

const GB = 1e9;
const save = (bytes = 5e6) => ({ saveId: 'a'.repeat(64), turn: 3, bytes, at: '2026-12-24T15:00:00.000Z' });

function runner(over: Partial<RunnerRecord> = {}): RunnerRecord {
  return {
    runnerId: 'r1', name: 'proxmox-1', online: true, lastSeenAt: '', nimBytes: 57 * GB, budgetBytes: 80 * GB,
    store: { total: 60 * GB, free: 3 * GB, used: 57 * GB, reflink: true },
    cleanup: { startBytes: 48 * GB, stopBytes: 42 * GB },
    ...over,
  };
}

function session(sessionId: string, over: Partial<RunnerSessionRecord> = {}): RunnerSessionRecord {
  return {
    sessionId, runnerId: 'r1', state: 'stopped', createdAt: '', lastActiveAt: '2026-12-24T10:00:00.000Z', turn: 3, work: 'copied',
    bytes: { ws: 2 * GB, docker: GB, home: GB }, processes: 0, ...over,
  };
}

function base(baseId: string, over: Partial<RunnerBaseRecord> = {}): RunnerBaseRecord {
  return {
    baseId, runnerId: 'r1', repoId: 'repo', envKey: 'default2', commit: 'c', state: 'ready', createdAt: '2026-12-20T00:00:00.000Z',
    readyAt: '2026-12-20T01:00:00.000Z', useCount: 0, bytes: 9 * GB, exclusiveBytes: GB, ...over,
  };
}

const sizes = (segments: DiskSegment[] | null) => Object.fromEntries(segments!.map((s) => [s.key, s.bytes / GB]));
const sum = (segments: DiskSegment[] | null) => segments!.reduce((n, s) => n + s.bytes, 0);

it('formats sizes in the units of the budget and the control server', () => {
  expect([80 * GB, 60.13 * GB, 2 * GB, 163.4 * GB, 0.9 * GB, 48e6, 512, 0, -5, undefined].map(formatRunnerBytes))
    .toEqual(['80 GB', '60.1 GB', '2.0 GB', '163 GB', '0.9 GB', '48 MB', '512 B', '0 B', '0 B', '0 B']);
});

it('shows a restart for an update instead of offline', () => {
  expect([{}, { online: false }, { restarting: true }, { restarting: true, online: false }].map((over) => runnerStateLabel(runner(over))))
    .toEqual(['online', 'offline', 'restarting to update', 'restarting to update']);
});

it('counts the running turns a forced update stops', () => {
  const idle = session('idle', { processes: 1 });
  const working = (id: string) => session(id, { work: 'working', processes: 1 });
  expect(forceUpdateMessage([idle])).toMatch(/^No turn is running/);
  expect(forceUpdateMessage([idle, working('a')])).toMatch(/^1 running turn is stopped/);
  expect(forceUpdateMessage([idle, working('a'), working('b')])).toMatch(/^2 running turns are stopped/);
});

describe('memory', () => {
  const GIB = 1024 ** 3;
  const memory = (over: Partial<NonNullable<RunnerRecord['memory']>>) => runner({
    memory: { totalBytes: 97 * GIB, freeBytes: 60 * GIB, heldBytes: 30 * GIB, usedBytes: 20 * GIB, reservedBytes: 42 * GIB, limitBytes: 84 * GIB, ...over },
  });
  const gib = (r: RunnerRecord) => Object.fromEntries(memoryView(r)!.segments.map((s) => [s.key, s.bytes / GIB]));
  const run = (over: Partial<SessionMemory>): SessionMemory => ({
    since: '2026-12-27T10:00:00.000Z', at: '', readings: 10, limitBytes: 12 * GIB, heldBytes: 6 * GIB, peakHeldBytes: 8 * GIB, avgHeldBytes: 5 * GIB,
    usedBytes: 2 * GIB, peakUsedBytes: 4 * GIB, avgUsedBytes: 3 * GIB, ...over,
  });

  it('stacks what is used, held, reserved and possible, each on top of the one before', () => {
    expect(gib(memory({}))).toEqual({ programs: 20, fileCache: 10, reserved: 12, growth: 42, free: 13 });
    expect(memoryView(memory({}))).toMatchObject({ scaleBytes: 97 * GIB, text: expect.stringContaining('84 GB of 97 GB') });
    // More promised than there is: the bar grows past the runner's memory.
    const over = memory({ limitBytes: 120 * GIB });
    expect(gib(over)).toEqual({ programs: 20, fileCache: 10, reserved: 12, growth: 78 });
    expect(memoryView(over)).toMatchObject({ scaleBytes: 120 * GIB, text: expect.stringContaining('120 GB, more than the 97 GB') });
    expect(memoryView(runner())).toBeNull();
  });

  it('shows a VM of 12 GiB as 12 GB, what it uses while it runs, and its peak once it ended', () => {
    expect(sessionMemoryLabel(session('s', { state: 'running', memory: run({}) }))).toEqual({ text: '2 GB of 12 GB', running: true });
    expect(sessionMemoryLabel(session('s', { memory: run({}) }))).toEqual({ text: 'at most 4 GB of 12 GB', running: false });
    expect(sessionMemoryLabel(session('s'))).toBeNull();
  });

  it('sums a session up over every start of its VM', () => {
    const earlier = run({ since: '2026-12-26T10:00:00.000Z', readings: 30, peakUsedBytes: 9 * GIB, peakHeldBytes: 11 * GIB, avgUsedBytes: 7 * GIB });
    // The stored row of the current run is older than the session's own numbers.
    const rows = sessionMemoryRows(session('s', { memory: run({}) }), [run({ peakUsedBytes: 1 * GIB }), earlier]);
    expect(Object.fromEntries(rows.map((r) => [r.label, r.bytes / GIB]))).toEqual({
      'Used by programs, average': 6, 'Used by programs, at most': 9, 'Taken from the runner, at most': 11, 'Size of its VM': 12,
    });
    expect(sessionMemoryRows(session('s', { state: 'running', memory: run({}) }), []).slice(0, 2).map((r) => r.bytes / GIB)).toEqual([2, 6]);
  });
});

describe('disk bars', () => {
  it('splits the session storage into environments, sessions, what is shared, and free', () => {
    // Claude files count where they are: s1's are on the system disk.
    const segments = storeSegments(runner(), [session('s1'), session('s2', { homeInStore: true })], [base('b1'), base('b2', { state: 'building', bytes: 4 * GB })]);
    expect(sizes(segments)).toEqual({ bases: 9, sessions: 7, shared: 41, free: 3 });
  });

  it('splits the system disk, leaving out what is empty', () => {
    const disk = { total: 163 * GB, free: 58 * GB };
    const system = { storeFile: 60 * GB, dockerImages: 20 * GB, imageCache: 6 * GB, projectHistory: 3 * GB, saves: GB, sessionHomes: 0 };
    expect(sizes(systemSegments(runner({ disk, system })))).toEqual({ store: 60, docker: 26, history: 4, other: 15, free: 58 });
    expect(sizes(systemSegments(runner({ disk, system: { ...system, sessionHomes: 10 * GB } })))).toMatchObject({ homes: 10, other: 5 });
  });

  it('adds up to the disk, without a negative part, when the numbers do not', () => {
    const crowded = storeSegments(runner(), [session('s1', { bytes: { ws: 70 * GB, docker: 0, home: 0 } })], [base('b1')]);
    const overfull = systemSegments(runner({
      disk: { total: 100 * GB, free: 120 * GB },
      system: { storeFile: 60 * GB, dockerImages: 0, imageCache: 0, projectHistory: -1, saves: 0, sessionHomes: 0 },
    }));
    expect(sum(crowded)).toBe(60 * GB);
    expect(sum(overfull)).toBe(100 * GB);
    for (const segment of [...crowded!, ...overfull!]) expect(segment.bytes).toBeGreaterThanOrEqual(0);
  });

  it('shows only what a runner reports', () => {
    expect(storeSegments(runner({ store: undefined }), [], [])).toBeNull();
    // What the runner sends when it could not read the disk.
    expect(storeSegments(runner({ store: { total: 0, free: 0, used: 0, reflink: true } }), [], [])).toBeNull();
    expect(systemSegments(runner())).toBeNull();
    expect(sizes(systemSegments(runner({ disk: { total: 100 * GB, free: 40 * GB } })))).toEqual({ used: 60, free: 40 });
    expect(cleanupView(runner({ store: undefined }), [])).toBeNull();
    expect(cleanupView(runner({ cleanup: undefined }), [])).toBeNull();
  });
});

describe('cleanup', () => {
  const blocked = [session('w', { work: 'working', processes: 1 }), session('u', { work: 'unsaved' })];
  const calm = { store: { total: 60 * GB, free: 30 * GB, used: 30 * GB, reflink: true }, nimBytes: 30 * GB };

  it('says when it starts, whether it runs, and which sessions it cannot free', () => {
    expect(cleanupView(runner(calm), [session('s')])!.text).toBe('Cleanup starts at 48 GB.');
    expect(cleanupView(runner(), [session('s'), ...blocked])!.text)
      .toBe('Cleanup starts at 48 GB, and is freeing space now. It cannot free 2 sessions: 1 is working, 1 is not saved.');
    expect(cleanupView(runner(), blocked)!.text).toBe('Cleanup starts at 48 GB. It has no session left to free: 1 is working, 1 is not saved.');
    // Without files on the runner there is nothing to free.
    expect(cleanupView(runner(calm), [session('gone', { work: 'unsaved', bytes: { ws: 0, docker: 0, home: 0 } })])!.text).toBe('Cleanup starts at 48 GB.');
  });

  it('warns about a budget larger than the storage, unless the budget starts cleanup first', () => {
    expect(cleanupView(runner(), [])!.budgetWarning).toContain('(80 GB) is larger than this storage (60 GB)');

    const small = cleanupView(runner({ ...calm, budgetBytes: 40 * GB }), [])!;
    expect(small).toMatchObject({ startBytes: 40 * GB, text: 'Cleanup starts at 40 GB, because of its budget of 40 GB.' });
    expect(small.budgetWarning).toBeUndefined();

    // 25 GB of Claude files on the system disk count against the budget too.
    const homes = cleanupView(runner({ ...calm, nimBytes: 55 * GB, budgetBytes: 65 * GB }), [])!;
    expect(homes.startBytes).toBe(40 * GB);
    expect(homes.budgetWarning).toBeUndefined();
  });
});

describe('sessions', () => {
  it('lists the largest first and leaves out what the runner freed, unless its save waits to be fetched', () => {
    const none = { ws: 0, docker: 0, home: 0 };
    const listed = listedSessions([
      session('small', { bytes: { ws: GB, docker: 0, home: 0 } }),
      session('evicted', { state: 'evicted', bytes: none }),
      session('waiting', { state: 'purged', work: 'saved', bytes: none, save: save() }),
      session('large'),
      session('never-started', { state: 'failed', work: 'none', turn: 0, bytes: none }),
    ]);
    expect(listed.map((s) => s.sessionId)).toEqual(['large', 'small', 'waiting', 'never-started']);
  });

  it('says why work is not saved, and calls a copy "on this computer" only for a session that is here', () => {
    expect(sessionWork(session('s', { work: 'unsaved' }), true).label).toBe('Not saved yet');
    expect(sessionWork(session('s', { work: 'unsaved', saveError: 'storage was full' }), true).label).toBe('Not saved: storage was full');
    expect(sessionWork(session('s'), true).label).toBe('On this computer');
    expect(sessionWork(session('s'), false).label).toBe('Copied');
    expect(deleteFromRunnerWarning(session('s'), true)).toMatch(/^Nothing is lost/);
    expect(deleteFromRunnerWarning(session('s'), false)).toContain('not on this computer');
    // The titles were not read yet: nothing is claimed.
    expect(deleteFromRunnerWarning(session('s'), undefined)).toContain('not known yet');
  });

  it('counts the sessions whose work is only on the runner, and those that could not be saved', () => {
    const waiting = [session('a', { work: 'saved' }), session('b', { work: 'unsaved' })];
    const failed = session('c', { work: 'unsaved', saveError: 'full' });
    expect(onlyOnRunnerText([session('ok'), session('w', { work: 'working' })])).toBeNull();
    expect(onlyOnRunnerText([...waiting, failed])).toBe('2 sessions have work only on the runner · 1 could not be saved');
    expect(onlyOnRunnerText([failed])).toBe('1 session could not be saved');
  });

  it('warns that deleting loses work whenever this computer lacks it', () => {
    for (const work of ['saved', 'unsaved'] as const) {
      expect(deleteFromRunnerWarning(session('s', { work, copiedTurn: 2 }), true)).toMatch(/only copy.*This computer has the work up to turn 2 of 3/);
    }
    expect(deleteFromRunnerWarning(session('s', { work: 'working' }), true)).toContain('the work of this turn is lost');
    expect(deleteFromRunnerWarning(session('s', { work: 'none', turn: 0 }), false)).toMatch(/^Nothing is lost/);
  });

  it('names a failed copy in the details, but not for a session of another computer', () => {
    const saved = session('s', { work: 'saved', save: save() });
    const failed = { message: 'connection lost', at: '2026-12-24T15:11:00.000Z' };
    expect(sessionNotes(saved, true, failed)).toEqual([{ text: expect.stringContaining('connection lost'), error: true }]);
    expect(sessionNotes(saved, false)).toEqual([{ text: expect.stringContaining('not on this computer') }]);
  });

  it('says that a completed session is freed soon only until it is used again', () => {
    const notes = (over: Partial<RunnerSessionRecord>) => sessionNotes(session('s', { completed: true, completedTurn: 3, ...over }), true);
    expect(notes({})).toEqual([{ text: expect.stringContaining('Marked complete') }]);
    expect(notes({ turn: 4 })).toEqual([]);
    expect(notes({ state: 'evicted' })).toEqual([{ text: expect.stringContaining('is freed') }]);
  });

  it('allows an action only when the control server would accept it', () => {
    const can = (over: Partial<RunnerSessionRecord>, of: Partial<RunnerRecord> = {}) => {
      const refused = sessionRefusals(session('s', over), runner(of));
      return (['save', 'free', 'remove'] as const).filter((action) => refused[action] === null);
    };
    expect(can({ work: 'working', processes: 1 })).toEqual(['remove']);
    // A detached port forward or the like: Claude has ended, a process has not.
    expect(can({ work: 'copied', processes: 1 })).toEqual(['remove']);
    expect(can({ work: 'unsaved' })).toEqual(['save', 'remove']);
    expect(can({ work: 'unsaved' }, { outdated: true })).toEqual(['remove']);
    expect(can({ work: 'unsaved', state: 'failed', bytes: { ws: 0, docker: 0, home: 0 } })).toEqual(['remove']);
    for (const work of ['none', 'saved', 'copied'] as const) expect(can({ work })).toEqual(['free', 'remove']);
    expect(can({ work: 'saved', state: 'evicted', save: save() })).toEqual(['remove']);
    expect(can({ work: 'copied' }, { online: false })).toEqual([]);
  });
});

it('tells which environment a newer one replaced, and how many sessions still use it', () => {
  const old = base('old');
  const current = base('new', { readyAt: '2026-12-22T00:00:00.000Z', envKey: 'default3' });
  const other = base('other', { repoId: 'another', readyAt: '2026-12-23T00:00:00.000Z' });
  const building = base('building', { state: 'building', readyAt: undefined, createdAt: '2026-12-24T00:00:00.000Z' });
  const all = [old, current, other, building];
  expect(all.filter((b) => isReplacedBase(b, all)).map((b) => b.baseId)).toEqual(['old']);
  // Two dev containers in use side by side.
  const inUse = base('old', { lastUsedAt: '2026-12-23T00:00:00.000Z' });
  expect(isReplacedBase(inUse, [inUse, current])).toBe(false);
  expect(sessionsUsingBase(old, [session('a', { baseId: 'old' }), session('b', { baseId: 'new' }), session('c', { baseId: 'old', state: 'evicted' })])).toBe(1);
});
