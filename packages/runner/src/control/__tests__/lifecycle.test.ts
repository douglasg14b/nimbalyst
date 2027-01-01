// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { ChannelOp, ControlOperationRecord, ControlSessionRecord, RunnerInventorySession, RunnerRpcMethod, RunnerToControl, SaveInfo, SessionMemory, SessionMemoryRun } from '../../protocol/messages.ts';
import { ControlError, Lifecycle, type LifecycleOptions, type RunnerLink } from '../lifecycle.ts';
import { parseSince, sanitizeTimings, startSource, summarizeOperations } from '../operations.ts';
import { ControlStore } from '../store.ts';

const GB = 1_000_000_000;
const MIN = 60_000;
const SHA = 'a'.repeat(40);

type Call = { runnerId: string; method: RunnerRpcMethod; params: any; eventsAtCall: string[] };

function rig(opts: { budget?: number; online?: boolean; path?: string; startAt?: number } & Pick<LifecycleOptions, 'baseIdleTtlMs' | 'spaceWaitMs' | 'memoryAnswerMs' | 'restartHoldMs'> = {}) {
  let now = opts.startAt ?? Date.parse('2026-12-05T12:00:00.000Z');
  const store = new ControlStore(opts.path ?? ':memory:');
  const calls: Call[] = [];
  const online = new Set(opts.online === false ? [] : ['r1']);
  const channels = new Map<string, ChannelOp[]>();
  const replies: Partial<Record<RunnerRpcMethod, (params: any) => unknown>> = {
    // Like the daemon: fromBase comes back only when a disk was cloned.
    'session.create': (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/workspaces/project', state: 'running', processes: [], freshWorkspace: true, ...(p.fromBase ? { fromBase: p.fromBase } : {}) }),
    'session.stop': () => ({ stopped: true }),
    'session.slim': () => ({ freedBytes: 2 * GB }),
    'session.purge': () => ({ freedBytes: 5 * GB }),
    'session.save': (p) => ({ save: save(p.turn, p.sessionId) }),
    'session.saveCopied': () => ({ dropped: true }),
    'base.snapshot': () => ({ bytes: 4 * GB }),
    'base.delete': () => ({ freedBytes: 3 * GB }),
  };
  const link: RunnerLink = {
    isOnline: (id) => online.has(id),
    call: async (runnerId, method, params) => {
      calls.push({ runnerId, method, params, eventsAtCall: store.listEvents({ limit: 1000 }).map((e) => e.kind) });
      const reply = replies[method];
      if (!reply) throw new ControlError('bad_request', `no fake for ${method}`);
      return reply(params) as never;
    },
    openChannels: (sid) => channels.get(sid) ?? [],
  };
  /** What the metrics hook saw, in order. */
  const ops: ControlOperationRecord[] = [];
  /** The session_saved records clients would get, and what they would be told of restarts. */
  const savedRecords: ControlSessionRecord[] = [];
  const restarts: boolean[] = [];
  const memoryRuns: SessionMemoryRun[] = [];
  const lifecycle = new Lifecycle({
    store, link, now: () => now, defaultBudgetBytes: opts.budget ?? 10 * GB, idleStopMs: 15 * MIN, activityWriteMs: 2000,
    ...(opts.baseIdleTtlMs !== undefined ? { baseIdleTtlMs: opts.baseIdleTtlMs } : {}),
    ...(opts.spaceWaitMs !== undefined ? { spaceWaitMs: opts.spaceWaitMs } : {}),
    ...(opts.memoryAnswerMs !== undefined ? { memoryAnswerMs: opts.memoryAnswerMs } : {}),
    ...(opts.restartHoldMs !== undefined ? { restartHoldMs: opts.restartHoldMs } : {}),
    onOperation: (op) => ops.push(op),
    onMemoryRun: (run) => memoryRuns.push(run),
    onSaved: (session) => savedRecords.push(session),
    onRestarting: (_runnerId, restarting) => restarts.push(restarting),
  });
  cleanups.push(() => lifecycle.shutdown());
  lifecycle.start();
  let channelId = 0;
  return {
    store, lifecycle, calls, online, channels, replies, ops, savedRecords, restarts, memoryRuns,
    /** Calls to the runner as method:id, without the saves unless asked. */
    steps: (all = false) => calls.filter((c) => all || !c.method.startsWith('session.save')).map((c) => `${c.method}:${c.params.sessionId ?? c.params.baseId}`),
    work: async (sessionId: string) => (await lifecycle.controlRpc('state.sessions', {})).find((s) => s.sessionId === sessionId)?.work,
    /** A Claude process that ran and ended. */
    turn: (sessionId: string): number => {
      const started = lifecycle.turnStarting(++channelId, 'r1', sessionId)!;
      lifecycle.turnAnswered('r1', channelId, true);
      return started.turn;
    },
    /** The runner reports the session's last turn saved. */
    saved: (sessionId: string): SaveInfo => {
      const s = save(store.getSession(sessionId)!.turn, sessionId);
      lifecycle.saveReported('r1', { type: 'save', sessionId, turn: s.turn, save: s });
      return s;
    },
    /** The desktop holds the session's last turn. */
    copied: (sessionId: string) => {
      const { turn } = store.getSession(sessionId)!;
      return lifecycle.controlRpc('session.copied', { sessionId, turn, saveId: save(turn, sessionId).saveId });
    },
    advance: (ms: number) => { now += ms; },
    get now() { return now; },
    hello: (outdated = false) => lifecycle.runnerOnline('r1', { name: 'one', outdated }),
    inventory: (sessions: RunnerInventorySession[]) => lifecycle.inventory('r1', { type: 'inventory', disk: { total: 100 * GB, free: 50 * GB }, sessions }),
    /** A rev 4 inventory: a reflink store and its bases. */
    inventory4: (sessions: RunnerInventorySession[], { store: size, bases, ...extra }: { bases?: { baseId: string; bytes: number }[]; store?: Partial<{ total: number; free: number; used: number; reflink: boolean }> } & Pick<Extract<RunnerToControl, { type: 'inventory' }>, 'restarting' | 'update' | 'pausedForSpace' | 'memory'> = {}) =>
      lifecycle.inventory('r1', {
        type: 'inventory', disk: { total: 100 * GB, free: 50 * GB }, sessions,
        store: { total: 100 * GB, free: 98 * GB, used: 2 * GB, reflink: true, ...size },
        bases: (bases ?? []).map((b) => ({ ...b, createdAt: new Date(now).toISOString() })),
        ...extra,
      }),
    /** The runner's connection drops. */
    drop: () => {
      online.delete('r1');
      lifecycle.runnerOffline('r1');
    },
    /** ...and it says hello again. Its first inventory is up to the test. */
    back: () => {
      online.add('r1');
      lifecycle.runnerOnline('r1', { name: 'one' });
    },
    kinds: (sessionId?: string) => store.listEvents({ limit: 1000, ...(sessionId ? { sessionId } : {}) }).map((e) => e.kind).reverse(),
    baseKinds: () => store.listEvents({ limit: 1000 }).filter((e) => e.kind.startsWith('base.')).map((e) => `${e.kind}:${String(e.detail?.baseId)}`).reverse(),
  };
}

/** A save of this turn; its id depends on the turn and the session, like the hash of a real one. */
const save = (turn: number, sessionId = ''): SaveInfo => ({
  saveId: Buffer.from(`${turn}-${sessionId}`).toString('hex').padEnd(64, '0').slice(0, 64), turn, bytes: 1000, at: '2026-12-05T12:00:00.000Z',
});

function statePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.sqlite');
}

/** Lets fire-and-forget work (prebuilds, cleanup RPCs) run to completion against the synchronous fakes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T = unknown>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const REPO = 'b'.repeat(40);
const C1 = 'c'.repeat(40);
const C2 = 'd'.repeat(40);
const ENV = 'dc1:' + 'e'.repeat(40);
const observe = (r: ReturnType<typeof rig>, commit = C1, envKey = ENV) => r.lifecycle.controlRpc('env.observe', { runnerId: 'r1', repoId: REPO, envKey, commit });

const inv = (sessionId: string, hostState: RunnerInventorySession['hostState'], gb: { ws?: number; home?: number; docker?: number } = {}, processes = 0): RunnerInventorySession => ({
  sessionId, hostState, processes, bytes: { ws: (gb.ws ?? 0) * GB, home: (gb.home ?? 0) * GB, docker: (gb.docker ?? 0) * GB },
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('session.ensure', () => {
  it('creates a new session through the runner and records it running', async () => {
    const r = rig();
    r.hello();
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo: { repoId: SHA, baseSha: SHA, branch: 'runner/x' }, image: 'img:1' });
    expect(r.calls.map((c) => c.method)).toEqual(['session.create']);
    // Rev 4: the setup spec, never the rev 3 repo/image params.
    expect(r.calls[0].params).toEqual({ sessionId: 's1', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/x' }, defaultImage: 'img:1' } });
    expect(out.rebuilt).toBe(false);
    expect(out.record).toMatchObject({ state: 'running', runnerId: 'r1', repoId: SHA, branch: 'runner/x' });
    expect(r.kinds('s1')).toEqual(['session.created']);
  });

  it('reports rebuilt when an evicted session comes back with a fresh workspace', async () => {
    const r = rig();
    r.hello();
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' });
    r.store.putSession({ ...r.store.getSession('s1')!, state: 'evicted' });
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' });
    expect(out.rebuilt).toBe(true);
    expect(r.kinds('s1').at(-1)).toBe('session.rebuilt');
  });

  it('keeps reporting rebuilt across a failed create and a retry until a conversation.restore exits 0', async () => {
    const r = rig();
    r.hello();
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' });
    r.store.putSession({ ...r.store.getSession('s1')!, state: 'evicted' });
    r.replies['session.create'] = () => { throw new ControlError('internal', 'devcontainer up failed'); };
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rejects.toMatchObject({ code: 'internal' });
    // The failed attempt left the volumes behind, so the retry no longer sees a fresh workspace.
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false });
    expect((await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rebuilt).toBe(true);
    expect((await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rebuilt).toBe(true);
    r.lifecycle.channelClosed('s1', 'conversation.restore', 1); // a failed restore does not count
    expect((await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rebuilt).toBe(true);
    r.lifecycle.channelClosed('s1', 'conversation.restore', 0);
    expect((await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rebuilt).toBe(false);
  });

  it('does not report rebuilt when the runner still had the workspace', async () => {
    const r = rig();
    r.hello();
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false, featuresMissing: ['ghcr.io/x/node@sha256:1'] });
    r.inventory([inv('s1', 'stopped', { ws: 1 })]);
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' });
    expect(out.rebuilt).toBe(false);
    // The runner's facts about the dev container reach the desktop unchanged.
    expect(out.session.featuresMissing).toEqual(['ghcr.io/x/node@sha256:1']);
    expect(r.kinds('s1')).toEqual(['session.adopted', 'session.started']);
  });

  it('refuses a new session with runner_full when unsaved work fills the budget, without calling the runner', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('u1', 'stopped', { ws: 6 }), inv('u2', 'running', { ws: 6 }, 1)]);
    const error = await r.lifecycle.controlRpc('session.ensure', { sessionId: 'new', runnerId: 'r1' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'runner_full' });
    expect((error as Error).message).toMatch(/12\.0 GB used of a 10\.0 GB budget.*1 session\(s\) are working and 1 are not saved/);
    expect(r.calls).toEqual([]);
    expect(r.kinds()).toContain('admission.refused');
    expect(r.store.getSession('new')).toBeNull();
  });

  it('never refuses restarting a session that still has its volumes', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('u1', 'stopped', { ws: 12 })]);
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false });
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'u1', runnerId: 'r1' })).resolves.toMatchObject({ rebuilt: false });
  });

  it('fails fast for an offline runner and for bad parameters', async () => {
    const r = rig({ online: false });
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rejects.toMatchObject({ code: 'runner_offline' });
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: '../x', runnerId: 'r1' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo: { repoId: 'nope', baseSha: SHA, branch: 'b' } })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('marks a failed create failed, but leaves a timed-out create to the inventory', async () => {
    const r = rig();
    r.hello();
    r.replies['session.create'] = () => { throw new ControlError('internal', 'devcontainer up failed'); };
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rejects.toMatchObject({ code: 'internal' });
    expect(r.store.getSession('s1')).toMatchObject({ state: 'failed', lastError: 'session.create: devcontainer up failed' });
    r.replies['session.create'] = () => { throw new ControlError('timeout', 'slow'); };
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 's2', runnerId: 'r1' })).rejects.toMatchObject({ code: 'timeout' });
    expect(r.store.getSession('s2')?.state).toBe('creating');
  });
});

describe('inventory reconciliation', () => {
  it('adopts unknown sessions as unsaved, follows host state, and marks a session whose volumes vanished failed', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }, 1), inv('b', 'absent', { ws: 1, docker: 0 }), inv('nothing-there', 'absent')]);
    expect(r.store.getSession('a')).toMatchObject({ state: 'running', processes: 1, turn: 1 });
    expect(await r.work('a')).toBe('working');
    expect(await r.work('b')).toBe('unsaved');
    expect(r.store.getSession('nothing-there')).toBeNull();
    expect(r.store.getSession('b')?.state).toBe('slim');
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    expect(r.store.getSession('a')?.state).toBe('stopped');
    expect(r.store.getSession('b')).toMatchObject({ state: 'failed', bytes: { ws: 0, home: 0, docker: 0 } });
    expect(r.store.getRunner('r1')).toMatchObject({ nimBytes: 1 * GB, disk: { total: 100 * GB, free: 50 * GB } });
  });

  it('does not resurrect an evicted session from a report that still lists its volumes', () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    r.store.putSession({ ...r.store.getSession('a')!, state: 'evicted' });
    r.inventory([inv('a', 'absent', { ws: 1 })]);
    expect(r.store.getSession('a')?.state).toBe('evicted');
  });
});

describe('memory of session VMs', () => {
  const T1 = '2026-12-05T11:00:00.000Z';
  const T2 = '2026-12-05T13:00:00.000Z';
  const mem = (used: number, readings: number, since = T1): SessionMemory => ({
    since, at: '2026-12-05T12:00:00.000Z', readings, limitBytes: 12 * GB,
    heldBytes: used + GB, peakHeldBytes: used + GB, avgHeldBytes: used + GB, usedBytes: used, peakUsedBytes: used, avgUsedBytes: used,
  });
  const up = (memory?: SessionMemory) => ({ ...inv('a', 'running', { ws: 1 }), ...(memory ? { memory } : {}) });

  it('writes one row per VM run: when it is first seen, in place every 15 minutes, and when it ends', async () => {
    const r = rig();
    r.hello();
    const row = () => r.store.listSessionMemory();
    r.inventory([up(mem(2 * GB, 1))]);
    expect(row()).toMatchObject([{ sessionId: 'a', runnerId: 'r1', ended: false, peakUsedBytes: 2 * GB }]);
    r.advance(5 * MIN);
    r.inventory([up(mem(3 * GB, 20))]);
    expect(row()).toMatchObject([{ peakUsedBytes: 2 * GB }]);
    // What is shown is newer than what is stored.
    expect((await r.lifecycle.controlRpc('state.sessions', {}))[0].memory).toEqual(mem(3 * GB, 20));
    r.advance(10 * MIN);
    r.inventory([up(mem(4 * GB, 60))]);
    expect(row()).toMatchObject([{ peakUsedBytes: 4 * GB, readings: 60, ended: false }]);
    r.inventory([{ ...inv('a', 'stopped', { ws: 1 }), memory: mem(5 * GB, 61) }]);
    r.inventory([{ ...inv('a', 'stopped', { ws: 1 }), memory: mem(5 * GB, 61) }]);
    expect(row()).toMatchObject([{ peakUsedBytes: 5 * GB, readings: 61, ended: true }]);
    expect(r.memoryRuns).toHaveLength(1);
    r.inventory([up(mem(1 * GB, 1, T2))]);
    expect(row().map((run) => [run.since, run.ended])).toEqual([[T2, false], [T1, true]]);
  });

  it('keeps the peak over a restart of the daemon, and ends a run whose VM went while the runner or the control server was away', () => {
    const path = statePath();
    const r = rig({ path });
    r.hello();
    r.inventory([up(mem(6 * GB, 200))]);
    r.inventory([up(mem(1 * GB, 3))]);
    r.advance(15 * MIN);
    r.inventory([up(mem(1 * GB, 4))]);
    expect(r.store.listSessionMemory()).toMatchObject([{ usedBytes: 1 * GB, peakUsedBytes: 6 * GB, avgUsedBytes: 6 * GB, readings: 200, ended: false }]);
    // A running VM without numbers yet is no end.
    const later = rig({ path });
    later.hello();
    later.inventory([up()]);
    expect(later.memoryRuns).toEqual([]);
    later.inventory([]);
    expect(later.memoryRuns).toMatchObject([{ sessionId: 'a', peakUsedBytes: 6 * GB, ended: true }]);
  });

  it('sums the runs up per repo and VM size, and shows a runner\'s own totals only from its last inventory', async () => {
    const r = rig();
    r.hello();
    r.inventory([]);
    for (const [i, used] of [2, 3, 9].entries()) {
      r.store.putSessionMemory({ ...mem(used * GB, 10), sessionId: `s${i}`, runnerId: 'r1', repoId: REPO, ended: true });
    }
    r.store.putSessionMemory({ ...mem(1 * GB, 10), limitBytes: 7 * GB, sessionId: 'elsewhere', runnerId: 'r2', ended: true });
    const { repos, runs } = await r.lifecycle.controlRpc('state.memory', { runnerId: 'r1' });
    expect(runs).toHaveLength(3);
    expect(repos).toEqual([{
      repoId: REPO, limitBytes: 12 * GB, sessions: 3, runs: 3,
      peakUsed: { p50: 3 * GB, p95: 9 * GB, max: 9 * GB }, peakHeld: { p50: 4 * GB, p95: 10 * GB, max: 10 * GB }, avgUsedBytes: Math.round((14 * GB) / 3),
    }]);
    const memory = { totalBytes: 97 * GB, freeBytes: 60 * GB, heldBytes: 30 * GB, usedBytes: 20 * GB, reservedBytes: 42 * GB, limitBytes: 84 * GB };
    r.inventory4([], { memory });
    expect(r.lifecycle.stateRunners()[0].memory).toEqual(memory);
    r.inventory4([], {});
    expect(r.lifecycle.stateRunners()[0].memory).toBeUndefined();
  });
});

describe('policy tick', () => {
  it('stops an idle running session, writing the intent event before the RPC', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 })]);
    r.saved('a');
    r.advance(16 * MIN);
    // A desktop fetching the save needs no VM.
    r.channels.set('a', ['save.fetch']);
    await r.lifecycle.tick();
    expect(r.steps(true)).toEqual(['session.stop:a']);
    expect(r.calls[0].eventsAtCall).toContain('session.stopping');
    expect(r.calls[0].eventsAtCall).not.toContain('session.stopped');
    expect(r.store.getSession('a')).toMatchObject({ state: 'stopped' });
    expect(r.kinds('a').slice(-2)).toEqual(['session.stopping', 'session.stopped']);
  });

  it('does not stop a session with an open channel or recent claude traffic', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }), inv('b', 'running', { ws: 1 })]);
    r.channels.set('a', ['port.forward']);
    r.saved('a');
    r.saved('b');
    r.advance(14 * MIN);
    r.lifecycle.channelTraffic('b', 'claude');
    r.advance(2 * MIN);
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
  });

  it('evicts a stopped session whose work is on the desktop over budget, but never an unsaved one', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('old', 'stopped', { ws: 5 }), inv('done', 'stopped', { ws: 5 }), inv('busy', 'running', { ws: 2 }, 1)]);
    await r.copied('done');
    r.replies['session.save'] = () => { throw new ControlError('internal', 'no space left'); };
    await r.lifecycle.tick();
    expect(r.steps()).toEqual(['session.purge:done']);
    expect(r.calls.find((c) => c.method === 'session.purge')).toMatchObject({ params: { sessionId: 'done' }, eventsAtCall: expect.arrayContaining(['session.evicting']) });
    expect(r.store.getSession('done')).toMatchObject({ state: 'evicted', bytes: { ws: 0, home: 0, docker: 0 } });
    expect(r.store.getSession('old')?.state).toBe('stopped');
  });

  it('evicts a session marked complete before one idle for longer, and remembers the mark across a restart', async () => {
    const path = statePath();
    const first = rig({ path });
    first.hello();
    first.inventory([inv('older', 'stopped', { ws: 5 })]);
    first.advance(60 * MIN);
    first.inventory([inv('older', 'stopped', { ws: 5 }), inv('done', 'stopped', { ws: 6 })]);
    for (const sessionId of ['older', 'done']) await first.copied(sessionId);
    expect(first.store.getSession('done')?.completed).toBe(false);
    await first.lifecycle.controlRpc('session.setCompleted', { sessionId: 'done', completed: true });
    await first.lifecycle.controlRpc('session.setCompleted', { sessionId: 'done', completed: true });
    expect(first.kinds('done').filter((k) => k === 'session.completed')).toHaveLength(1);
    await expect(first.lifecycle.controlRpc('session.setCompleted', { sessionId: 'zz', completed: true })).rejects.toMatchObject({ code: 'not_found' });
    first.store.close();

    const second = rig({ path, startAt: first.now + MIN });
    second.hello();
    second.inventory([inv('older', 'stopped', { ws: 5 }), inv('done', 'stopped', { ws: 6 })]);
    await second.lifecycle.tick();
    expect(second.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual(['session.purge:done']);
    second.store.close();
  });

  it('takes no destructive step until an inventory arrives after the runner (re)connected', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    await r.copied('c');
    r.hello(); // reconnect: sizes may be stale
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    await r.lifecycle.tick();
    expect(r.calls.map((c) => c.method)).toEqual(['session.purge']);
  });

  it('keeps the state and records the error when an eviction fails', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    await r.copied('c');
    r.replies['session.purge'] = () => { throw new ControlError('internal', 'volume in use'); };
    await r.lifecycle.tick();
    expect(r.store.getSession('c')).toMatchObject({ state: 'stopped', lastError: 'session.purge: volume in use' });
    expect(r.kinds('c').slice(-2)).toEqual(['session.evicting', 'session.evict_failed']);
  });

  it('retries a failed stop after 1 min, then 2, not on every pass', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 })]);
    await r.copied('a');
    r.replies['session.stop'] = () => { throw new ControlError('internal', 'docker stop hung'); };
    r.advance(16 * MIN);
    const attemptsAfter = async (ms: number) => {
      r.advance(ms);
      await r.lifecycle.tick();
      return r.calls.length;
    };
    expect([await attemptsAfter(0), await attemptsAfter(30_000), await attemptsAfter(30_000), await attemptsAfter(MIN), await attemptsAfter(MIN)]).toEqual([1, 1, 2, 2, 3]);
    r.replies['session.stop'] = () => ({ stopped: true });
    await attemptsAfter(4 * MIN);
    expect(r.store.getSession('a')).toMatchObject({ state: 'stopped' });
    expect(r.store.getSession('a')?.lastError).toBeUndefined();
  });

  it('one session that will not stop holds up neither the others nor the next pass', async () => {
    const r = rig();
    r.hello();
    const hung = deferred();
    r.replies['session.stop'] = (p) => (p.sessionId === 'hung' ? hung.promise : { stopped: true });
    r.inventory([inv('hung', 'running', { ws: 1 }), inv('b', 'running', { ws: 1 })]);
    for (const id of ['hung', 'b']) await r.copied(id);
    r.advance(16 * MIN);
    const pass = r.lifecycle.tick();
    await settle();
    expect(r.store.getSession('b')?.state).toBe('stopped');

    r.inventory([inv('hung', 'running', { ws: 1 }), inv('b', 'stopped', { ws: 11 })]);
    await r.lifecycle.tick();
    expect(r.store.getSession('b')?.state).toBe('evicted');
    expect(r.steps()).toEqual(['session.stop:hung', 'session.stop:b', 'session.purge:b']);
    hung.resolve({ stopped: true });
    await pass;
    expect(r.store.getSession('hung')?.state).toBe('stopped');
  });

  it('cleans up while another session starts for half an hour', async () => {
    const r = rig();
    r.hello();
    const slow = deferred();
    r.replies['session.create'] = () => slow.promise;
    const starting = r.lifecycle.controlRpc('session.ensure', { sessionId: 'starting', runnerId: 'r1' });
    await settle();
    r.advance(29 * MIN);
    r.inventory([inv('full', 'stopped', { ws: 20 })]);
    await r.copied('full');
    await r.lifecycle.tick();
    expect(r.store.getSession('full')?.state).toBe('evicted');
    slow.resolve({ sessionId: 'starting', containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: true });
    await starting;
  });

  it('counts what evictions in flight will free, and acts on no sizes from before the last one finished', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    const sessions = ['a', 'b', 'c', 'd'].map((id) => inv(id, 'stopped', { ws: 6 }));
    r.inventory4(sessions);
    for (const id of ['a', 'b', 'c', 'd']) await r.copied(id);
    const gates = new Map(['a', 'b'].map((id) => [id, deferred()]));
    r.replies['session.purge'] = (p) => gates.get(p.sessionId)!.promise;
    const full = { store: { free: 18 * GB, used: 82 * GB } };
    r.inventory4(sessions, full); // 12 GB over the 70% mark: two sessions
    await settle();
    r.inventory4(sessions, full);
    await settle();
    expect(r.steps()).toEqual(['session.purge:a', 'session.purge:b']);
    gates.get('a')!.resolve({ freedBytes: 6 * GB });
    await settle();
    await r.lifecycle.tick(); // a's space is still in the reported size
    expect(r.steps()).toHaveLength(2);
    gates.get('b')!.resolve({ freedBytes: 6 * GB });
    await settle();
    r.inventory4(sessions.slice(2), { store: { free: 30 * GB, used: 70 * GB } });
    await settle();
    expect(r.steps()).toHaveLength(2);
  });
});

describe('turns and saves', () => {
  /** A session the control server created, with some bytes on the runner. */
  async function started(r: ReturnType<typeof rig>, sessionId = 's1'): Promise<void> {
    r.hello();
    await r.lifecycle.controlRpc('session.ensure', { sessionId, runnerId: 'r1', repo: { repoId: SHA, baseSha: C1, branch: 'b' } });
    r.inventory([inv(sessionId, 'running', { ws: 1 })]);
    r.calls.length = 0;
  }

  it('counts a turn before it is opened, names what the desktop has, and takes back one that did not start', async () => {
    const r = rig();
    await started(r);
    expect(await r.work('s1')).toBe('none');
    expect(r.lifecycle.turnStarting(1, 'r1', 's1')).toEqual({ turn: 1, have: [C1] });
    r.lifecycle.turnAnswered('r1', 1, false);
    expect(await r.work('s1')).toBe('none');

    r.turn('s1');
    r.saved('s1');
    await r.lifecycle.controlRpc('session.copied', { sessionId: 's1', turn: 1, saveId: save(1, 's1').saveId, checkpointSha: C2 });
    expect(await r.work('s1')).toBe('copied');
    expect(r.lifecycle.turnStarting(2, 'r1', 's1')).toEqual({ turn: 2, have: [C1, C2] });
    r.lifecycle.turnAnswered('r1', 2, false);
    expect(await r.work('s1')).toBe('copied');
    expect(r.lifecycle.turnStarting(3, 'r1', 'unknown')).toBeNull();
  });

  it('keeps the turn when the runner drops before it answered: Claude may have started', async () => {
    const r = rig();
    await started(r);
    r.lifecycle.turnStarting(1, 'r1', 's1');
    r.lifecycle.runnerOffline('r1');
    r.lifecycle.turnAnswered('r1', 1, false);
    expect(await r.work('s1')).toBe('unsaved');
  });

  it('claude traffic, a reattach and a reconnect change nothing about saved work; a new turn does', async () => {
    const r = rig();
    await started(r);
    r.turn('s1');
    r.channels.set('s1', ['claude']);
    expect(await r.work('s1')).toBe('working');
    r.channels.clear();
    expect(await r.work('s1')).toBe('unsaved');
    const s = r.saved('s1');
    r.lifecycle.channelTraffic('s1', 'claude');
    r.lifecycle.channelClosed('s1', 'claude', 0);
    r.lifecycle.runnerOffline('r1');
    r.hello();
    r.inventory([{ ...inv('s1', 'running', { ws: 1 }), save: s }]);
    expect(await r.work('s1')).toBe('saved');
    r.turn('s1');
    expect(await r.work('s1')).toBe('unsaved');
  });

  it('keeps saved work saved across a restart of the control server', async () => {
    const path = statePath();
    const first = rig({ path });
    await started(first);
    first.turn('s1');
    first.saved('s1');
    first.store.close();
    const second = rig({ path, startAt: first.now + 60 * MIN });
    expect((await second.lifecycle.controlRpc('state.sessions', {}))[0]).toMatchObject({ work: 'saved', turn: 1, savedTurn: 1, save: save(1, 's1') });
    expect(second.store.getRunner('r1')?.online).toBe(false);
    second.store.close();
  });

  it('drops a save only when a second inventory in a row does not list it, and frees nothing on its word until then', async () => {
    const r = rig({ budget: GB });
    r.hello();
    const listed = inv('a', 'stopped', { ws: 20 });
    r.inventory([listed]);
    r.replies['session.save'] = () => { throw new ControlError('internal', 'disk gone'); };
    r.saved('a');
    r.inventory([listed]); // built before the save was written, or the save is gone
    await settle();
    expect(await r.work('a')).toBe('saved');
    expect(r.steps()).toEqual([]);
    r.inventory([listed]);
    await settle();
    expect(await r.work('a')).toBe('unsaved');
    expect(r.kinds('a')).toContain('session.save_lost');
    expect(r.steps()).toEqual([]);
    // Listed again, it is there again.
    r.inventory([{ ...listed, save: save(1, 'a') }]);
    await settle();
    expect(r.steps()).toEqual(['session.purge:a']);
    expect(r.calls.at(-1)!.params).toEqual({ sessionId: 'a', keepSave: true, evict: true });
  });

  it('records a save of an evicted session, or of one it never heard of, without giving it volumes', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    r.store.putSession({ ...r.store.getSession('a')!, state: 'evicted' });
    r.inventory([{ ...inv('a', 'absent'), save: save(1, 'a') }, { ...inv('b', 'absent'), save: save(7, 'b') }]);
    expect(r.store.getSession('a')).toMatchObject({ state: 'evicted', savedTurn: 1 });
    expect(r.store.getSession('b')).toMatchObject({ state: 'evicted', savedTurn: 7, turn: 7 });
    expect(await r.work('b')).toBe('saved');
  });

  it('tells the runner that a save is copied, and again when an inventory still lists it', async () => {
    const r = rig();
    await started(r);
    r.turn('s1');
    const s = r.saved('s1');
    r.replies['session.saveCopied'] = () => { throw new ControlError('runner_offline', 'gone'); };
    const { record } = await r.lifecycle.controlRpc('session.copied', { sessionId: 's1', turn: 1, saveId: s.saveId });
    expect(record).toMatchObject({ work: 'copied', copiedTurn: 1 });
    expect(record).not.toHaveProperty('save');
    expect(record).not.toHaveProperty('copiedSaveId');
    await settle();
    r.inventory([{ ...inv('s1', 'running', { ws: 1 }), save: s }]);
    await settle();
    r.inventory([inv('s1', 'running', { ws: 1 })]);
    await settle();
    expect(r.calls.map((c) => [c.method, c.params])).toEqual(Array(2).fill(['session.saveCopied', { sessionId: 's1', saveId: s.saveId }]));
    expect(await r.work('s1')).toBe('copied');
  });

  it('ignores a late older copy and one of a save that was replaced, and refuses what cannot be', async () => {
    const r = rig();
    await started(r);
    const copy = (turn: number, saveId = save(turn, 's1').saveId, sessionId = 's1') => r.lifecycle.controlRpc('session.copied', { sessionId, turn, saveId });
    r.turn('s1');
    r.saved('s1');
    r.turn('s1');
    r.saved('s1');
    expect((await copy(2, save(2, 'another').saveId)).record).toMatchObject({ work: 'saved' });
    expect((await copy(1)).record).toMatchObject({ work: 'saved', copiedTurn: 1 }); // the newer save stays
    await copy(2);
    expect((await copy(1)).record).toMatchObject({ work: 'copied', copiedTurn: 2 });
    await expect(copy(3)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(copy(2, 'not-a-hash')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(copy(1, undefined, 'zz')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('asks the runner for a save it did not make, with growing pauses after each failure, and records why', async () => {
    const r = rig();
    await started(r);
    r.turn('s1');
    r.lifecycle.saveReported('r1', { type: 'save', sessionId: 's1', turn: 1, error: 'no space left' });
    expect((await r.lifecycle.controlRpc('state.sessions', {}))[0]).toMatchObject({ work: 'unsaved', saveError: 'no space left' });
    r.replies['session.save'] = () => { throw new ControlError('internal', 'still no space'); };
    const attemptsAfter = async (minutes: number) => {
      r.advance(minutes * MIN);
      await r.lifecycle.tick();
      return r.calls.filter((c) => c.method === 'session.save').length;
    };
    // The runner's own failure counts: 1 min, then 2, then 4.
    expect([await attemptsAfter(0), await attemptsAfter(1), await attemptsAfter(1), await attemptsAfter(1), await attemptsAfter(3), await attemptsAfter(1)]).toEqual([0, 1, 1, 2, 2, 3]);
    expect(r.store.getSession('s1')?.saveError).toBe('still no space');
    r.replies['session.save'] = (p) => ({ save: save(p.turn, p.sessionId) });
    await attemptsAfter(8);
    expect(r.calls.at(-1)).toMatchObject({ method: 'session.save', params: { sessionId: 's1', turn: 1, have: [C1] } });
    expect(await r.work('s1')).toBe('saved');
    expect(r.store.getSession('s1')?.saveError).toBeUndefined();
    expect(r.store.listOperations({ kind: 'session.save' }).map((o) => o.outcome)).toEqual(['ok', 'failed', 'failed', 'failed']);
  });

  it('saves on a runner that paused its sessions for space, and then frees them', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    const full = { store: { free: GB, used: 99 * GB }, pausedForSpace: true };
    r.inventory4([inv('a', 'running', { ws: 12 })], full);
    r.advance(3 * MIN);
    await r.lifecycle.tick();
    await settle();
    expect(r.steps(true)).toEqual(['session.save:a', 'session.stop:a', 'session.purge:a']);
  });

  it('saves one session at a time, while a start of that session and steps on others go on', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 }), inv('b', 'stopped', { ws: 1 }), inv('idle', 'running', { ws: 1 })]);
    await r.copied('idle');
    const gate = deferred();
    r.replies['session.save'] = (p) => gate.promise.then(() => ({ save: save(p.turn, p.sessionId) }));
    r.advance(16 * MIN);
    void r.lifecycle.tick();
    await r.lifecycle.tick();
    expect(r.steps(true)).toEqual(['session.save:a', 'session.stop:idle']);
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1' })).resolves.toBeDefined();
    gate.resolve(undefined);
    await settle();
    expect(r.steps(true).slice(2)).toEqual(['session.create:a', 'session.save:b']);
  });

  it('session.save saves now, whatever the pause, and refuses a working session', async () => {
    const r = rig();
    await started(r);
    r.turn('s1');
    r.replies['session.save'] = () => { throw new ControlError('internal', 'no'); };
    await expect(r.lifecycle.controlRpc('session.save', { sessionId: 's1' })).rejects.toMatchObject({ message: 'no' });
    r.replies['session.save'] = (p) => ({ save: save(p.turn, p.sessionId) });
    expect((await r.lifecycle.controlRpc('session.save', { sessionId: 's1' })).record.work).toBe('saved');
    await r.lifecycle.controlRpc('session.save', { sessionId: 's1' }); // nothing left to do
    expect(r.steps(true)).toHaveLength(2);
    await r.lifecycle.controlRpc('session.save', { sessionId: 's1', full: true }); // the desktop cannot use that one
    expect(r.calls.at(-1)).toMatchObject({ method: 'session.save', params: { full: true } });
    // A normal save in progress is not taken for the complete one.
    r.turn('s1');
    await Promise.all([{}, { full: true }].map((extra) => r.lifecycle.controlRpc('session.save', { sessionId: 's1', ...extra })));
    expect(r.calls.slice(-2).map((c) => (c.params as { full?: boolean }).full)).toEqual([undefined, true]);
    r.channels.set('s1', ['claude']);
    await expect(r.lifecycle.controlRpc('session.save', { sessionId: 's1' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('session.free evicts now, also a running session, but only when nothing would be lost', async () => {
    const r = rig();
    await started(r);
    r.turn('s1');
    const free = () => r.lifecycle.controlRpc('session.free', { sessionId: 's1' });
    await expect(free()).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('not saved') });
    r.channels.set('s1', ['claude']);
    await expect(free()).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('running') });
    r.channels.clear();
    expect(r.calls).toEqual([]);
    r.saved('s1');
    expect((await free()).record).toMatchObject({ state: 'evicted', work: 'saved' });
    expect(r.calls.map((c) => [c.method, c.params])).toEqual([['session.purge', { sessionId: 's1', keepSave: true, evict: true }]]);
    await free();
    expect(r.calls).toHaveLength(1);
  });
});

describe('a state file from before turns', () => {
  it('makes every session turn 1, copied only if the desktop had confirmed its last activity', async () => {
    const path = statePath();
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, runner_id TEXT NOT NULL, state TEXT NOT NULL, repo_id TEXT, base_sha TEXT, branch TEXT,
      created_at TEXT NOT NULL, last_active_at TEXT NOT NULL, stopped_at TEXT, slimmed_at TEXT, evicted_at TEXT, purged_at TEXT,
      kit_seq INTEGER, kit_confirmed_at TEXT, checkpoint_sha TEXT,
      bytes_ws INTEGER NOT NULL DEFAULT 0, bytes_home INTEGER NOT NULL DEFAULT 0, bytes_docker INTEGER NOT NULL DEFAULT 0,
      processes INTEGER NOT NULL DEFAULT 0, last_error TEXT, kit_import_pending INTEGER NOT NULL DEFAULT 0,
      env_key TEXT, base_id TEXT, completed INTEGER NOT NULL DEFAULT 0)`);
    const active = '2026-12-05T10:00:00.000Z';
    const row = (id: string, state: string, confirmed: string | null) =>
      old.prepare(`INSERT INTO sessions (session_id, runner_id, state, created_at, last_active_at, kit_seq, kit_confirmed_at, checkpoint_sha, bytes_ws) VALUES (?, 'r1', ?, ?, ?, 3, ?, ?, ?)`)
        .run(id, state, active, active, confirmed, SHA, 5 * GB);
    row('confirmed', 'stopped', '2026-12-05T10:00:00.000Z');
    row('stale', 'stopped', '2026-12-05T09:59:59.999Z');
    row('never', 'slim', null);
    row('was-running', 'running', '2026-12-05T11:00:00.000Z');
    row('evicted', 'evicted', '2026-12-05T10:00:00.000Z');
    row('deleted', 'purged', null);
    old.exec(`UPDATE sessions SET completed = 1 WHERE session_id = 'evicted'`);
    old.close();

    for (let open = 0; open < 2; open++) { // opening it again changes nothing
      const r = rig({ path, budget: GB });
      const sessions = Object.fromEntries((await r.lifecycle.controlRpc('state.sessions', {})).map((s) => [s.sessionId, [s.work, s.turn, s.checkpointSha]]));
      expect(sessions).toEqual({ confirmed: ['copied', 1, SHA], stale: ['unsaved', 1, SHA], never: ['unsaved', 1, SHA], 'was-running': ['unsaved', 1, SHA], evicted: ['copied', 1, SHA], deleted: ['unsaved', 1, SHA] });
      // One marked complete was so since its last use.
      expect(r.store.getSession('evicted')).toMatchObject({ completed: true, completedAt: active, completedTurn: 1 });
      expect(r.store.getSession('confirmed')).not.toHaveProperty('completedAt');
      if (open === 1) {
        r.replies['session.save'] = () => { throw new ControlError('internal', 'no'); };
        r.hello();
        r.inventory(['confirmed', 'stale', 'never', 'was-running'].map((id) => inv(id, 'stopped', { ws: 5 })));
        for (let i = 0; i < 4; i++) {
          r.advance(31 * MIN);
          await r.lifecycle.tick();
        }
        expect(r.steps()).toEqual(['session.purge:confirmed']);
        // Nothing is left on the runner of the other two to save.
        expect(new Set(r.steps(true))).toEqual(new Set(['session.purge:confirmed', 'session.save:stale', 'session.save:never', 'session.save:was-running']));
      }
      r.store.close();
    }
  });
});

describe('making room for a new session', () => {
  const ensure = (r: ReturnType<typeof rig>) => r.lifecycle.controlRpc('session.ensure', { sessionId: 'new', runnerId: 'r1' });
  const full = { store: { free: 8 * GB, used: 92 * GB } };

  it('waits for the cleanup that makes it, then starts', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    const old = [inv('stuck', 'stopped', { ws: 12 }), inv('old', 'stopped', { ws: 15 })];
    r.inventory4(old);
    for (const id of ['stuck', 'old']) await r.copied(id);
    const stuck = deferred();
    const evicting = deferred();
    r.replies['session.purge'] = (p) => (p.sessionId === 'stuck' ? stuck.promise : evicting.promise);
    r.inventory4(old, full);
    const starting = ensure(r);
    await settle();
    expect(r.steps().sort()).toEqual(['session.purge:old', 'session.purge:stuck']);
    expect(r.store.getSession('new')).toBeNull();
    evicting.resolve({ freedBytes: 15 * GB });
    await settle();
    expect(r.kinds('new')).toEqual(['session.waiting_for_space']);
    r.inventory4(old.slice(0, 1), { store: { free: 23 * GB, used: 77 * GB } });
    const { record } = await starting;
    expect(record).toMatchObject({ state: 'running', work: 'none', turn: 0 });
    expect(r.kinds('new')).toEqual(['session.waiting_for_space', 'session.waited_for_space', 'session.created']);
    stuck.resolve({ freedBytes: 0 });
  });

  it('refuses at once when nothing is left to free, and after a bounded wait when cleanup does not get there', async () => {
    const r = rig({ budget: 1000 * GB, spaceWaitMs: 30 });
    r.hello();
    r.inventory4([inv('a', 'stopped', { ws: 12 }), inv('busy', 'running', { ws: 12 }, 1)], full);
    await expect(ensure(r)).rejects.toMatchObject({ code: 'runner_full', message: expect.stringContaining('1 session(s) are working and 1 are not saved yet') });
    expect(r.kinds('new')).toEqual(['admission.refused']);

    await r.copied('a');
    r.replies['session.purge'] = () => new Promise(() => {});
    await expect(ensure(r)).rejects.toMatchObject({ code: 'runner_full' });
    expect(r.kinds('new')).toEqual(['admission.refused', 'session.waiting_for_space', 'session.waited_for_space', 'admission.refused']);
    expect(r.store.getSession('new')).toBeNull();
  });

  it('does not refuse on sizes from before the last cleanup step', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    r.inventory4([inv('a', 'stopped', { ws: 30 })], full);
    await r.copied('a');
    await r.lifecycle.tick();
    const starting = ensure(r); // nothing left to free, but the storage still looks full
    await settle();
    r.inventory4([], { store: { free: 38 * GB, used: 62 * GB } });
    await expect(starting).resolves.toMatchObject({ record: { state: 'running' } });
  });

  it('keeps what was reported about an evicted session while its restart waited', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    r.inventory4([inv('new', 'stopped', { ws: 1 }), inv('a', 'stopped', { ws: 30 })]);
    for (const id of ['new', 'a']) r.saved(id);
    r.store.putSession({ ...r.store.getSession('new')!, state: 'evicted' });
    r.inventory4([{ ...inv('new', 'absent'), save: save(1, 'new') }, { ...inv('a', 'stopped', { ws: 30 }), save: save(1, 'a') }], full);
    await r.copied('new');
    const starting = ensure(r);
    await settle();
    await r.lifecycle.controlRpc('session.setCompleted', { sessionId: 'new', completed: true });
    r.inventory4([], { store: { free: 38 * GB, used: 62 * GB } });
    expect((await starting).record).toMatchObject({ state: 'running', work: 'copied', completed: true });
  });

  it('does not rebuild a session over a save the desktop has not fetched', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('new', 'stopped', { ws: 1 })]);
    r.saved('new');
    r.store.putSession({ ...r.store.getSession('new')!, state: 'evicted' });
    await expect(ensure(r)).rejects.toMatchObject({ code: 'save_pending' });
    expect(r.calls).toEqual([]);
    await r.copied('new');
    await expect(ensure(r)).resolves.toMatchObject({ rebuilt: true });
  });
});

describe('a session the runner starts by itself', () => {
  const ensure = (r: ReturnType<typeof rig>, runnerId = 'r1') => r.lifecycle.ensureForRunner(runnerId, 's1', new Date(r.now).toISOString());

  it('gets its stopped VM back with what is on record', async () => {
    const r = rig();
    r.hello();
    const repo = { repoId: REPO, baseSha: C1, branch: 'main' };
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo: { ...repo, envKey: ENV } });
    r.inventory([inv('s1', 'stopped', { ws: 1 })]);
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false });
    await ensure(r);
    expect(r.store.getSession('s1')!.state).toBe('running');
    expect(r.calls.at(-1)).toMatchObject({ method: 'session.create', params: { sessionId: 's1', setup: { repo } } });
  });

  it('can be one that the runner made itself: it starts like the session that made it, also after a failed try', async () => {
    const r = rig();
    r.hello();
    const repo = { repoId: REPO, baseSha: C1, branch: 'runner/parent' };
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo: { ...repo, envKey: ENV } });
    const child = (from = 's1') => r.lifecycle.ensureForRunner('r1', 'child', new Date(r.now).toISOString(), { sessionId: from, branch: 'runner/child' });
    await expect(child('unknown')).rejects.toMatchObject({ code: 'not_found' });

    const create = r.replies['session.create']!;
    r.replies['session.create'] = () => { throw new ControlError('internal', 'no luck'); };
    await expect(child()).rejects.toMatchObject({ code: 'internal' });
    r.replies['session.create'] = create;
    await child();
    expect(r.calls.at(-1)).toMatchObject({ method: 'session.create', params: { sessionId: 'child', setup: { repo: { ...repo, branch: 'runner/child' } } } });
    expect(r.store.getSession('child')).toMatchObject({ state: 'running', envKey: ENV, branch: 'runner/child' });

    // Its first turn made files that only this runner has: from now on it is a session like any other.
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'child', turn: 1, state: 'started' });
    r.store.putSession({ ...r.store.getSession('child')!, state: 'evicted' });
    await expect(child()).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('your next message brings them back') });
  });

  it('is never rebuilt without its files, nor started for another runner', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('s1', 'stopped', { ws: 1 })]);
    await expect(ensure(r, 'r2')).rejects.toMatchObject({ code: 'not_found' });
    r.store.putSession({ ...r.store.getSession('s1')!, state: 'evicted' });
    await expect(ensure(r)).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('your next message brings them back') });
    expect(r.steps()).toEqual([]);
  });

  it('counts as made ready once a turn ran after a rebuild, also when there was no conversation to restore', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('s1', 'stopped', { ws: 1 })]);
    r.store.putSession({ ...r.store.getSession('s1')!, state: 'evicted' });
    const desktop = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' });
    expect(desktop.rebuilt).toBe(true);
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false });
    await expect(ensure(r)).rejects.toMatchObject({ code: 'not_found' });
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 's1', turn: r.store.getSession('s1')!.turn + 1, state: 'started' });
    await ensure(r);
    expect(r.store.getSession('s1')!.state).toBe('running');
  });
});

describe('a runner without memory for the VM', () => {
  const LOW = "The runner is low on memory: 4 GB of its 56 GB is left, and this session's VM needs 6 GB.";
  const ensure = (r: ReturnType<typeof rig>, sessionId = 'new') => r.lifecycle.controlRpc('session.ensure', { sessionId, runnerId: 'r1' });
  /** Refuses until this many sessions were stopped, or `fits` says so. */
  const lowUntil = (r: ReturnType<typeof rig>, fits: () => boolean) => {
    const create = r.replies['session.create']!;
    r.replies['session.create'] = (p) => {
      if (!fits()) throw new ControlError('runner_full', LOW);
      return create(p);
    };
  };

  it('tells the session why it waits, stops idle sessions one at a time and starts it as soon as it fits', async () => {
    const r = rig();
    r.hello();
    const sessions = ['idle1', 'idle2', 'idle3'].map((id) => inv(id, 'running', { ws: 1 }));
    r.inventory(sessions);
    for (const id of ['idle1', 'idle2', 'idle3']) r.saved(id);
    r.inventory([...sessions.map((s) => ({ ...s, save: save(1, s.sessionId) })), inv('busy', 'running', { ws: 1 }, 1)]);
    r.advance(3 * MIN);
    lowUntil(r, () => r.steps().filter((s) => s.startsWith('session.stop')).length === 2);
    const { record } = await ensure(r);
    expect(record.state).toBe('running');
    expect(r.steps()).toEqual(['session.create:new', 'session.stop:idle1', 'session.create:new', 'session.stop:idle2', 'session.create:new']);
    expect(r.store.listEvents({ sessionId: 'new' }).find((e) => e.kind === 'runner.setup.progress')?.detail).toEqual({ text: LOW, waiting: true, ahead: 0, since: expect.any(String) });
    expect(r.kinds('new')).toEqual(['runner.setup.progress', 'session.waited_for_memory', 'session.created']);
  });

  it('tries again with every inventory when nothing is idle, also for a stopped session', async () => {
    const r = rig();
    r.hello();
    const sessions = [inv('old', 'stopped', { ws: 1 }), inv('busy', 'running', { ws: 1 }, 1)];
    r.inventory(sessions);
    let fits = false;
    lowUntil(r, () => fits);
    const starting = ensure(r, 'old');
    await settle();
    r.inventory(sessions);
    await settle();
    expect(r.steps()).toEqual(['session.create:old', 'session.create:old']);
    fits = true;
    r.inventory(sessions);
    expect((await starting).record.state).toBe('running');
  });

  it('tries a save again a minute later, without calling it failed', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('s1', 'stopped', { ws: 1 })]);
    r.replies['session.save'] = () => { throw new ControlError('runner_full', LOW); };
    const saves = () => r.calls.filter((c) => c.method === 'session.save').length;
    for (let i = 1; i <= 3; i++) {
      await r.lifecycle.tick();
      await settle();
      expect(saves()).toBe(i);
      r.advance(MIN);
    }
    expect(r.store.getSession('s1')!.saveError).toBeUndefined();
  });

  /** What a session was last told about its wait. */
  const told = (r: ReturnType<typeof rig>, sessionId: string) => r.store.listEvents({ sessionId }).find((e) => e.kind === 'runner.setup.progress')?.detail as { text: string; ahead: number; since: string };
  const creates = (r: ReturnType<typeof rig>) => r.steps().filter((s) => s.startsWith('session.create:'));
  /** A runner with a busy session and `room` for this many more VMs. */
  const crowded = (opts: Parameters<typeof rig>[0] = {}) => {
    const r = rig(opts);
    r.hello();
    const memory = { room: 0 };
    const create = r.replies['session.create']!;
    r.replies['session.create'] = (p) => {
      if (memory.room <= 0) throw new ControlError('runner_full', LOW);
      memory.room -= 1;
      return create(p);
    };
    const report = async () => {
      r.inventory([inv('busy', 'running', { ws: 1 }, 1)]);
      await settle();
    };
    return { r, memory, report };
  };

  it('starts waiting sessions in the order they came, and tells each how many are ahead', async () => {
    const { r, memory, report } = crowded();
    await report();
    const first = ensure(r, 'a');
    await settle();
    r.advance(1000);
    const second = ensure(r, 'b');
    r.advance(1000);
    const third = ensure(r, 'c');
    await settle();
    expect(told(r, 'c')).toMatchObject({ ahead: 2, text: expect.stringContaining('2 sessions are ahead of it') });
    // Those behind do not ask the runner.
    expect(new Set(creates(r))).toEqual(new Set(['session.create:a']));

    memory.room = 1;
    await report();
    await first;
    await settle();
    expect([told(r, 'b').ahead, told(r, 'c').ahead]).toEqual([0, 1]);
    expect(creates(r)).not.toContain('session.create:c');
    memory.room = 2;
    await report();
    await Promise.all([second, third]);
    expect(r.kinds('c').at(-1)).toBe('session.created');
  });

  it('ends the turn of a session that waits for a person when nothing is idle, and stops its VM', async () => {
    const r = rig();
    r.hello();
    const waiting = (over: Partial<RunnerInventorySession>) => r.inventory([{ ...inv('asks', 'running', { ws: 1 }, 1), ...over }]);
    waiting({ hosted: { turn: 1, waitingMs: 3 * MIN } });
    r.replies['session.park'] = () => {
      waiting({ processes: 0, save: save(1, 'asks'), hosted: { turn: 1, ahead: true, waitingMs: 3 * MIN } });
      return { parked: true };
    };
    lowUntil(r, () => r.steps().includes('session.stop:asks'));
    await ensure(r);
    expect(r.steps().filter((step) => step !== 'session.create:new')).toEqual(['session.park:asks', 'session.stop:asks']);
    expect(r.kinds('asks')).toContain('session.parked');
  });

  it('does not queue a session whose VM is up', async () => {
    const { r } = crowded();
    r.inventory([inv('busy', 'running', { ws: 1 }, 1)]);
    const waiting = ensure(r, 'a');
    await settle();
    r.replies['session.create'] = (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/w', state: 'running', processes: [], freshWorkspace: false });
    await ensure(r, 'busy');
    r.inventory([inv('busy', 'running', { ws: 1 }, 1)]);
    await waiting;
  });

  it('ends a long wait with `queued`, which is no failure, and gives the place back to a session that asks again', async () => {
    const { r, memory, report } = crowded({ spaceWaitMs: 30 });
    await report();
    const error = await ensure(r, 'a').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'queued', message: LOW });
    expect(r.kinds('a')).toEqual(['runner.setup.progress', 'session.waited_for_memory']);
    expect(r.ops).toEqual([]);
    const { since } = told(r, 'a');
    r.advance(1000);
    const later = ensure(r, 'b').catch((e: unknown) => e);
    await settle();
    r.advance(1000);
    const again = r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1', waitingSince: since });
    await settle();
    expect([told(r, 'a').ahead, told(r, 'b').ahead]).toEqual([0, 1]);
    memory.room = 1;
    await report();
    // Nothing was ever made for it, so there is no conversation to restore.
    expect(await again).toMatchObject({ rebuilt: false });
    expect(r.ops.at(-1)).toMatchObject({ kind: 'session.start', outcome: 'ok', phases: { memory_wait: 2000 } });
    await later;
  });

  it('lets a start go when it is stopped, and when the same session asks again after a lost connection', async () => {
    const { r, memory, report } = crowded();
    await report();
    const lost = ensure(r, 'a').catch((e: unknown) => e);
    await settle();
    const again = ensure(r, 'a').catch((e: unknown) => e);
    expect(await lost).toMatchObject({ code: 'queued' });
    await settle();
    expect(await r.lifecycle.controlRpc('session.cancelStart', { sessionId: 'a' })).toEqual({ cancelled: true });
    expect(await again).toMatchObject({ code: 'queued' });
    expect(await r.lifecycle.controlRpc('session.cancelStart', { sessionId: 'a' })).toEqual({ cancelled: false });
    memory.room = 1;
    const tries = creates(r).length;
    await report();
    expect(creates(r)).toHaveLength(tries);
  });

  it('does not hold up the next session while the VM of the first is set up', async () => {
    const { r, memory, report } = crowded({ memoryAnswerMs: 10 });
    await report();
    const slow = ensure(r, 'a');
    await settle();
    const next = ensure(r, 'b');
    await settle();
    const setup = deferred();
    const create = r.replies['session.create']!;
    r.replies['session.create'] = async (p) => {
      const made = create(p);
      if (p.sessionId === 'a') await setup.promise;
      return made;
    };
    memory.room = 2;
    await report();
    await next;
    expect(r.kinds('a')).toEqual(['runner.setup.progress', 'session.waited_for_memory']);
    setup.resolve(undefined);
    await slow;
  });

  it('queues the prebuild a session waits for, not the session, which would block it', async () => {
    const { r, memory } = crowded();
    const report = async () => {
      r.inventory4([inv('busy', 'running', { ws: 1 }, 1)]);
      await settle();
    };
    await report();
    const starting = r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1', repo: { repoId: REPO, baseSha: C1, branch: 'runner/a', envKey: ENV } });
    await settle();
    expect(r.kinds('a')).toEqual(['session.waiting_for_base']);
    memory.room = 2;
    await report();
    expect((await starting).session.fromBase).toEqual(expect.any(String));
  });

  it('takes a session back in its place when the refusal comes late', async () => {
    const { r, memory, report } = crowded({ memoryAnswerMs: 5 });
    await report();
    const first = ensure(r, 'a');
    await settle();
    const create = r.replies['session.create']!;
    r.replies['session.create'] = async (p) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return create(p);
    };
    await report();
    await vi.waitFor(() => expect(r.kinds('a')).toEqual(['runner.setup.progress', 'session.waited_for_memory', 'runner.setup.progress']));
    r.replies['session.create'] = create;
    memory.room = 1;
    await report();
    expect((await first).record.state).toBe('running');
  });
});

describe('forgotten Claude processes', () => {
  const HOUR = 60 * MIN;
  const leftover = (processId: string, over = {}) => ({ processId, unattachedMs: HOUR, hadInput: true, superseded: false, turnOver: false, waiting: false, ...over });

  it('are ended on the runner; the completed session they kept working is then saved, stopped and slimmed', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('s1', 'running', { ws: 1, docker: 1 }, 2)]);
    r.turn('s1');
    await r.lifecycle.controlRpc('session.setCompleted', { sessionId: 's1', completed: true });
    r.replies['process.kill'] = () => ({ killed: true });
    r.inventory([{ ...inv('s1', 'running', { ws: 1, docker: 1 }, 2), leftovers: [leftover('p1', { hadInput: false }), leftover('p2', { superseded: true, waiting: true })] }]);
    await r.lifecycle.tick();
    await r.lifecycle.tick();
    expect(r.calls.map((c) => [c.method, c.params])).toEqual([
      ['process.kill', { processId: 'p1', ifUnattachedMs: HOUR }], ['process.kill', { processId: 'p2', ifUnattachedMs: HOUR }],
    ]);
    expect(r.kinds('s1').filter((k) => k === 'session.leftover_ended')).toHaveLength(2);
    r.inventory([inv('s1', 'running', { ws: 1, docker: 1 })]);
    r.saved('s1');
    await settle();
    expect(r.steps().slice(2)).toEqual(['session.stop:s1', 'session.slim:s1']);
  });

  it('are not touched while they may work, nor on a runner that does not report them', async () => {
    const r = rig();
    r.hello();
    r.inventory([
      { ...inv('s1', 'running', { ws: 1 }, 1), leftovers: [leftover('p1')] },
      { ...inv('s2', 'running', { ws: 1 }, 1), leftovers: [{ processId: 'p2', idleMs: HOUR, hadInput: false, turnOver: true }] as never }, // from 0.1.20
      inv('s3', 'running', { ws: 1 }, 1),
    ]);
    for (const sessionId of ['s2', 's3']) await r.lifecycle.controlRpc('session.setCompleted', { sessionId, completed: true });
    r.advance(20 * HOUR);
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
  });
});

describe('making room with idle sessions', () => {
  it('stops one that is idle for more than 2 minutes, evicts it, and lets the start go on, also when inventories arrive meanwhile', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    const sessions = [inv('idle', 'running', { ws: 12 }), inv('busy', 'running', { ws: 12 }, 1)];
    r.inventory4(sessions);
    r.saved('idle');
    const withSave = [{ ...sessions[0], save: save(1, 'idle') }, sessions[1]];
    const full = { store: { free: 8 * GB, used: 92 * GB } };
    r.advance(MIN);
    r.inventory4(withSave, full);
    const ensure = () => r.lifecycle.controlRpc('session.ensure', { sessionId: 'new', runnerId: 'r1' });
    await expect(ensure()).rejects.toMatchObject({ code: 'runner_full' });
    r.advance(1.5 * MIN);
    const stop = deferred();
    r.replies['session.stop'] = () => stop.promise;
    const purge = deferred();
    r.replies['session.purge'] = () => purge.promise;
    const starting = ensure();
    await settle();
    // While its VM stops nothing seems left to free, inventory after inventory.
    for (let i = 0; i < 3; i++) {
      r.inventory4(withSave, full);
      await settle();
    }
    expect(r.steps()).toEqual(['session.stop:idle']);
    stop.resolve({ stopped: true });
    await settle();
    r.inventory4([{ ...withSave[0], hostState: 'stopped' }, sessions[1]], full);
    await settle();
    expect(r.steps()).toEqual(['session.stop:idle', 'session.purge:idle']);
    purge.resolve({ freedBytes: 12 * GB });
    await settle();
    r.inventory4([{ ...inv('idle', 'absent'), save: save(1, 'idle') }, sessions[1]], { store: { free: 20 * GB, used: 80 * GB } });
    await expect(starting).resolves.toMatchObject({ record: { state: 'running' } });
    expect(r.store.getSession('idle')).toMatchObject({ state: 'evicted', savedTurn: 1 });
  });
});

describe('a session marked complete', () => {
  const complete = (r: ReturnType<typeof rig>, completed = true) => r.lifecycle.controlRpc('session.setCompleted', { sessionId: 'a', completed });
  const running = inv('a', 'running', { ws: 1, docker: 2 });

  it('is stopped and slimmed at once, and evicted an hour later', async () => {
    const r = rig();
    r.hello();
    r.inventory([running]);
    r.saved('a');
    const { record } = await complete(r);
    expect(record).toMatchObject({ completed: true, completedAt: new Date(r.now).toISOString(), completedTurn: 1 });
    await settle();
    expect(r.steps()).toEqual(['session.stop:a', 'session.slim:a']);
    const slim = { ...inv('a', 'absent', { ws: 1 }), save: save(1, 'a') };
    r.advance(59 * MIN);
    // Marking it again does not start the hour again.
    await complete(r);
    r.inventory([slim]);
    await r.lifecycle.tick();
    expect(r.steps()).toHaveLength(2);
    r.advance(2 * MIN);
    r.inventory([slim]);
    await r.lifecycle.tick();
    expect(r.steps().at(-1)).toBe('session.purge:a');
    expect(r.store.getSession('a')).toMatchObject({ state: 'evicted', savedTurn: 1 });
  });

  it('is saved first when its last turn is not saved', async () => {
    const r = rig();
    r.hello();
    r.inventory([running]);
    await complete(r);
    await settle();
    expect(r.steps(true)).toEqual(['session.save:a', 'session.stop:a', 'session.slim:a']);
  });

  it('is left alone when it is used again: from its start, and after a new turn', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    await r.copied('a');
    await complete(r);
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1' });
    r.calls.length = 0;
    r.advance(5 * MIN); // the desktop sends the config, and opens Claude after that
    await r.lifecycle.tick();
    r.turn('a');
    r.lifecycle.channelTraffic('a', 'claude');
    r.saved('a');
    r.advance(14 * MIN);
    await r.lifecycle.tick();
    expect(r.steps(true)).toEqual([]);
    // Marking it again needs the mark to be taken away first.
    await complete(r, false);
    expect(r.store.getSession('a')).not.toHaveProperty('completedAt');
    await complete(r);
    await settle();
    expect(r.steps()).toEqual(['session.stop:a']);
  });

  it('counts the turn that marks it: the session is freed when that turn is saved', async () => {
    const r = rig();
    r.hello();
    r.inventory([running]);
    r.turn('a');
    r.channels.set('a', ['claude']);
    await complete(r);
    await settle();
    expect(r.steps(true)).toEqual([]);
    r.channels.clear();
    r.saved('a');
    await settle();
    expect(r.steps(true)).toEqual(['session.stop:a', 'session.slim:a']);
  });
});

describe('a runner that restarts', () => {
  const repo = { repoId: REPO, baseSha: C1, branch: 'runner/s', envKey: ENV };
  const ensure = (r: ReturnType<typeof rig>, params: object = {}) => r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', ...params });
  const waits = (r: ReturnType<typeof rig>, sessionId = 's1') => r.kinds(sessionId).filter((k) => k.endsWith('_for_restart'));

  it('holds a start until the first inventory after its hello, also while it is gone', async () => {
    const r = rig();
    r.hello();
    r.inventory4([], { restarting: true });
    expect(r.restarts).toEqual([true]);
    const early = ensure(r);
    r.drop();
    const late = ensure(r, { sessionId: 's2' });
    await settle();
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).toMatchObject({ online: false, restarting: true });
    r.back();
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).not.toHaveProperty('restarting');
    await settle();
    expect(r.calls).toEqual([]);
    r.inventory4([]);
    await Promise.all([early, late]);
    expect(r.steps()).toEqual(['session.create:s1', 'session.create:s2']);
    expect(r.kinds('s1')).toEqual(['session.waiting_for_restart', 'session.waited_for_restart', 'session.created']);
  });

  it('gives up on it after the hold: a start then fails as for any runner that is offline', async () => {
    const r = rig({ restartHoldMs: 30 });
    r.hello();
    r.inventory4([], { restarting: true });
    r.drop();
    await expect(ensure(r)).rejects.toMatchObject({ code: 'runner_offline' });
    expect(r.restarts).toEqual([true, false]);
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).not.toHaveProperty('restarting');
    expect(r.store.getSession('s1')).toBeNull();
  });

  it('creates a session again, once, when the restart cut that off', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const create = r.replies['session.create']!;
    // Refused before the inventory that says why, and cut off in the middle.
    for (const [sessionId, code] of [['s1', 'restarting'], ['s2', 'runner_offline']] as const) {
      const cut = deferred();
      r.replies['session.create'] = () => cut.promise;
      const starting = ensure(r, { sessionId });
      await settle();
      if (code === 'runner_offline') r.inventory4([inv('s1', 'running', { ws: 1 })], { restarting: true });
      cut.reject(new ControlError(code, 'the runner is restarting'));
      await settle();
      expect(r.store.getSession(sessionId)?.state).toBe('creating');
      r.drop();
      r.replies['session.create'] = create;
      r.back();
      r.inventory4([inv('s1', 'running', { ws: 1 })]);
      await expect(starting).resolves.toMatchObject({ rebuilt: false, record: { state: 'running' } });
      expect(r.kinds(sessionId)).not.toContain('session.create_failed');
    }
    expect(r.store.listOperations({ kind: 'session.start' }).map((op) => op.outcome)).toEqual(['ok', 'ok']);

    r.replies['session.create'] = () => { throw new ControlError('restarting', 'again'); };
    const twice = ensure(r, { sessionId: 's3' });
    twice.catch(() => {});
    await settle();
    r.back();
    r.inventory4([]);
    await expect(twice).rejects.toMatchObject({ code: 'restarting' });
    expect(r.store.getSession('s3')?.state).toBe('failed');
  });

  it('builds a prebuild again that it cut off, for the session waiting for it or for nobody', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const create = r.replies['session.create']!;
    for (const sessionId of ['s1', undefined]) {
      const envKey = `dc1:${sessionId ?? 'none'}`;
      const cut = deferred();
      r.replies['session.create'] = () => cut.promise;
      const first = (await observe(r, C1, envKey)).base!;
      const starting = sessionId && ensure(r, { sessionId, repo: { ...repo, envKey } });
      await settle();
      r.inventory4([], { restarting: true });
      r.drop();
      cut.reject(new ControlError('runner_offline', 'runner r1 disconnected'));
      await settle();
      r.replies['session.create'] = create;
      r.calls.length = 0;
      r.back();
      // What is left of the first builder goes.
      r.inventory4([inv(`pb-${first.baseId}`, 'stopped', { ws: 1 })]);
      await settle();
      const [base] = r.store.listBases({ envKey });
      expect(base).toMatchObject({ state: 'ready' });
      expect(base.baseId).not.toBe(first.baseId);
      expect(r.store.listBases({ envKey })).toHaveLength(1);
      expect(r.steps()).toContain(`session.purge:pb-${first.baseId}`);
      expect(r.steps().filter((s) => s.startsWith('session.create:pb-'))).toEqual([`session.create:pb-${base.baseId}`]);
      if (starting) expect((await starting).record.baseId).toBe(base.baseId);
    }
  });

  it('gets no steps meanwhile, and a save it cut off is not a failed one', async () => {
    const r = rig();
    r.hello();
    const a = inv('a', 'running', { ws: 1 });
    r.inventory4([a]);
    const cut = deferred();
    r.replies['session.save'] = () => cut.promise;
    void r.lifecycle.tick();
    await settle();
    r.advance(16 * MIN);
    r.inventory4([a], { restarting: true, bases: [{ baseId: 'b-0123456789ab', bytes: GB }] });
    cut.reject(new ControlError('restarting', 'the runner is restarting'));
    await settle();
    await r.lifecycle.tick();
    expect(r.steps(true)).toEqual(['session.save:a']);
    expect(r.store.getSession('a')?.saveError).toBeUndefined();
    expect(r.kinds('a')).not.toContain('session.save_failed');
    r.replies['session.save'] = (p) => ({ save: save(p.turn, p.sessionId) });
    r.drop();
    r.back();
    r.inventory4([a]);
    await r.lifecycle.tick();
    expect(await r.work('a')).toBe('saved');
  });

  it('remembers the turn it cut off until a new one starts, whatever an older inventory says', async () => {
    const path = statePath();
    const first = rig({ path });
    first.hello();
    first.inventory4([inv('a', 'running', { ws: 1 }, 1)]);
    const cut = { ...inv('a', 'running', { ws: 1 }, 1), interruptedTurn: 1 };
    first.inventory4([cut], { restarting: true });
    first.saved('a');
    expect(first.savedRecords.at(-1)).toMatchObject({ work: 'working', interruptedTurn: 1 });
    first.store.close();

    const r = rig({ path, startAt: first.now + MIN });
    expect((await r.lifecycle.controlRpc('state.sessions', {}))[0]).toMatchObject({ interruptedTurn: 1 });
    r.hello();
    r.inventory4([inv('a', 'running', { ws: 1 })]); // says nothing of it
    expect(r.store.getSession('a')?.interruptedTurn).toBe(1);
    // A turn that did not start leaves it as it was.
    r.lifecycle.turnStarting(90, 'r1', 'a');
    r.lifecycle.turnAnswered('r1', 90, false);
    expect(r.store.getSession('a')).toMatchObject({ turn: 1, interruptedTurn: 1 });
    r.turn('a');
    r.inventory4([cut]);
    expect(r.store.getSession('a')?.interruptedTurn).toBeUndefined();
    r.store.close();
  });

  it('names the cut-off turn with its save when both arrive in one inventory', () => {
    const r = rig();
    r.hello();
    r.inventory4([{ ...inv('a', 'running', { ws: 1 }), save: save(7, 'a'), interruptedTurn: 7 }]);
    expect(r.savedRecords).toEqual([expect.objectContaining({ turn: 7, savedTurn: 7, interruptedTurn: 7 })]);
  });
});

describe('turns the runner counts (hosted sessions)', () => {
  const hosted = (turn: number, processes = 0): RunnerInventorySession => ({ ...inv('a', 'running', { ws: 1, docker: 1 }, processes), hosted: { turn } });
  const ensured = async (opts: Parameters<typeof rig>[0] = {}) => {
    const r = rig(opts);
    r.hello();
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1' });
    return r;
  };

  it('never frees a turn it only heard of from the runner, before its save is known', async () => {
    const r = await ensured({ budget: GB });
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'a', turn: 1, state: 'started' });
    expect(await r.work('a')).toBe('working');
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'a', turn: 1, state: 'ended' });
    r.inventory4([hosted(1)]);
    expect(await r.work('a')).toBe('unsaved');
    r.replies['session.save'] = () => { throw new ControlError('internal', 'no'); };
    r.advance(60 * MIN);
    for (let i = 0; i < 4; i++) {
      await r.lifecycle.tick();
      r.inventory4([hosted(1)]);
    }
    expect(r.steps()).not.toContain('session.purge:a');
    r.saved('a');
    expect(await r.work('a')).toBe('saved');
  });

  it('learns the turn from the inventory when it missed the message', async () => {
    const r = await ensured();
    r.inventory4([hosted(3)]);
    expect(r.store.getSession('a')?.turn).toBe(3);
    expect(await r.work('a')).toBe('unsaved');
  });

  it('starts the idle time when the turn ends, not when the session was started', async () => {
    const r = await ensured();
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'a', turn: 1, state: 'started' });
    r.inventory4([hosted(1, 1)]);
    r.advance(60 * MIN);
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'a', turn: 1, state: 'ended' });
    r.saved('a');
    r.inventory4([hosted(1)]);
    await r.lifecycle.tick();
    expect(r.steps()).not.toContain('session.stop:a');
    r.advance(16 * MIN);
    await r.lifecycle.tick();
    expect(r.steps()).toContain('session.stop:a');
  });

  it('tells a runner that lost the session at which turn it was', async () => {
    const r = await ensured();
    r.lifecycle.turnReported('r1', { type: 'turn', sessionId: 'a', turn: 4, state: 'started' });
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 'a', runnerId: 'r1' });
    expect(r.calls.filter((c) => c.method === 'session.create').map((c) => c.params.turn)).toEqual([undefined, 4]);
  });
});

describe('runner.update', () => {
  const update = (r: ReturnType<typeof rig>, params: object = {}) => r.lifecycle.controlRpc('runner.update', { runnerId: 'r1', ...params } as { runnerId: string });

  it('asks the runner, an outdated one too, and reports what its updater says', async () => {
    const r = rig();
    r.hello(true);
    r.replies['runner.update'] = () => ({ started: true });
    expect(await update(r)).toEqual({ started: true });
    await update(r, { force: true });
    expect(r.calls.map((c) => [c.method, c.params])).toEqual([['runner.update', {}], ['runner.update', { force: true }]]);
    expect(r.store.listEvents({ limit: 1 })[0]).toMatchObject({ kind: 'runner.update_requested', runnerId: 'r1', detail: { force: true } });
    const status = { state: 'waiting' as const, message: 'Version 0.2.0 is ready.', at: '2026-12-25T10:00:00.000Z', version: '0.2.0' };
    r.inventory4([], { update: status });
    r.hello();
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0].update).toEqual(status);
  });

  it('refuses an offline runner, says what to do about one that does not know the method, and passes on any other answer', async () => {
    const r = rig();
    r.hello();
    r.replies['runner.update'] = () => { throw new ControlError('bad_request', 'unknown method runner.update'); };
    await expect(update(r)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/by hand.*installer\/README\.md/) });
    r.replies['runner.update'] = () => { throw new ControlError('bad_request', 'this runner has no updater'); };
    await expect(update(r)).rejects.toMatchObject({ message: 'this runner has no updater' });
    r.drop();
    await expect(update(r)).rejects.toMatchObject({ code: 'runner_offline' });
  });
});

describe('a runner of another version', () => {
  it('starts nothing, but is still stopped when idle, and its reports do not drop saves', async () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('a', 'running', { ws: 1 })]);
    r.saved('a');
    r.hello(true);
    for (let i = 0; i < 3; i++) r.inventory4([inv('a', 'running', { ws: 1 })]);
    expect(await r.work('a')).toBe('saved');
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).toMatchObject({ outdated: true });
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'n', runnerId: 'r1' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('updates itself') });
    await expect(observe(r)).rejects.toMatchObject({ code: 'bad_request' });
    expect(r.calls).toEqual([]);
    r.advance(16 * MIN);
    await r.lifecycle.tick();
    expect(r.steps(true)).toEqual(['session.stop:a']);
    r.hello();
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'n', runnerId: 'r1' })).resolves.toBeDefined();
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).not.toHaveProperty('outdated');
  });
});

describe('session.purge', () => {
  it('writes session.purging before the RPC and ends purged with no bytes', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    await r.copied('a');
    const { record } = await r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'archived' });
    expect(r.calls[0]).toMatchObject({ method: 'session.purge', params: { sessionId: 'a' } });
    expect(r.calls[0].eventsAtCall).toContain('session.purging');
    expect(record).toMatchObject({ state: 'purged', bytes: { ws: 0, home: 0, docker: 0 } });
    const purged = r.store.listEvents({ sessionId: 'a' })[0];
    expect(purged).toMatchObject({ kind: 'session.purged', detail: { reason: 'archived', freedBytes: 5 * GB } });
  });

  it('refuses while the runner is offline, also when it has no volumes of the session any more: its turn host may still know it', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 }), inv('b', 'stopped', { ws: 1 })]);
    r.store.putSession({ ...r.store.getSession('b')!, state: 'evicted' });
    r.online.delete('r1');
    const purgeBoth = () => Promise.allSettled(['a', 'b'].map((sessionId) => r.lifecycle.controlRpc('session.purge', { sessionId, reason: 'deleted', force: true })));
    for (const result of await purgeBoth()) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'runner_offline' } });
    expect(r.calls).toEqual([]);
    r.online.add('r1');
    for (const result of await purgeBoth()) expect(result).toMatchObject({ status: 'fulfilled', value: { record: { state: 'purged' } } });
    expect(r.steps()).toEqual(['session.purge:a', 'session.purge:b']);
  });

  const purge = (r: ReturnType<typeof rig>, extra: object = {}) => r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'archived', ...extra });

  it('saves unsaved work first and leaves the save for the desktop', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    expect((await purge(r)).record).toMatchObject({ state: 'purged', work: 'saved', save: save(1, 'a') });
    expect(r.calls.map((c) => [c.method, c.params])).toEqual([['session.save', { sessionId: 'a', turn: 1, have: [] }], ['session.purge', { sessionId: 'a', keepSave: true }]]);
    // Fetched later, it goes.
    r.inventory([{ ...inv('a', 'absent'), save: save(1, 'a') }]);
    expect((await r.copied('a')).record).toMatchObject({ state: 'purged', work: 'copied' });
    expect(r.calls.at(-1)?.method).toBe('session.saveCopied');
  });

  it('removes nothing when that save fails, and works on the next try', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 })]);
    r.replies['session.save'] = () => { throw new ControlError('internal', 'no space left'); };
    await expect(purge(r)).rejects.toMatchObject({ message: 'no space left' });
    expect(r.store.listOperations({ outcome: 'failed' }).map((op) => op.kind)).toEqual(['session.save']);
    expect(r.steps()).toEqual([]);
    expect(r.store.getSession('a')?.state).toBe('running');
    r.replies['session.save'] = (p) => ({ save: save(p.turn, p.sessionId) });
    await expect(purge(r)).resolves.toMatchObject({ record: { state: 'purged' } });
  });

  it('ends a turn that is running, then saves it and frees the session', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }, 1)]);
    expect((await purge(r)).record).toMatchObject({ state: 'purged', work: 'saved' });
    expect(r.steps(true)).toEqual(['session.stop:a', 'session.save:a', 'session.purge:a']);
  });

  it('with force removes everything at once, the save file of an archived session too', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }, 1)]);
    await purge(r, { force: true });
    expect(r.calls.map((c) => [c.method, c.params])).toEqual([['session.purge', { sessionId: 'a' }]]);
    r.saved('a');
    r.online.delete('r1');
    await expect(purge(r, { force: true })).rejects.toMatchObject({ code: 'runner_offline' });
    r.online.add('r1');
    expect((await purge(r, { force: true })).record).not.toHaveProperty('save');
    await purge(r, { force: true });
    expect(r.calls).toHaveLength(2);
  });

  it('archives a session the runner has nothing of without asking for a save', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    r.replies['session.save'] = () => { throw new ControlError('not_found', 'no running session'); };
    r.inventory([]); // may be older than the session's start
    await expect(purge(r)).rejects.toMatchObject({ code: 'not_found' });
    r.inventory([]);
    r.channels.set('a', ['claude']);
    await expect(purge(r)).rejects.toMatchObject({ code: 'bad_request' });
    r.channels.clear();
    await expect(purge(r)).resolves.toMatchObject({ record: { state: 'purged' } });
    expect(r.steps(true)).toEqual(['session.save:a', 'session.stop:a', 'session.purge:a']);
  });
});

describe('env.observe and prebuilds (rev 4)', () => {
  it('prebuilds through a hidden builder: create, stop, snapshot, purge; the base becomes ready', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    expect(base).toMatchObject({ state: 'building', runnerId: 'r1', repoId: REPO, envKey: ENV, commit: C1, useCount: 0 });
    expect(base!.baseId).toMatch(/^b-[0-9a-f]{12}$/);
    await settle();
    const builder = `pb-${base!.baseId}`;
    expect(r.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual([`session.create:${builder}`, `session.stop:${builder}`, `base.snapshot:${builder}`, `session.purge:${builder}`]);
    expect(r.calls[0].params.setup).toEqual({ repo: { repoId: REPO, baseSha: C1, branch: 'nimbalyst/prebuild' } });
    expect(r.calls[2].params).toEqual({ sessionId: builder, baseId: base!.baseId });
    expect(r.store.getBase(base!.baseId)).toMatchObject({ state: 'ready', bytes: 4 * GB });
    expect(r.baseKinds()).toEqual([`base.queued:${base!.baseId}`, `base.building:${base!.baseId}`, `base.ready:${base!.baseId}`]);
    expect(r.store.listEnvironments()).toEqual([expect.objectContaining({ repoId: REPO, envKey: ENV, lastCommit: C1 })]);
    // A builder listed by the runner mid-build gets no record and never shows in state.sessions.
    r.inventory4([inv(builder, 'running', { ws: 1 })]);
    expect(r.store.getSession(builder)).toBeNull();
    expect(await r.lifecycle.controlRpc('state.sessions', {})).toEqual([]);
    // Observing again returns the ready base and starts nothing.
    const again = await observe(r, C2);
    expect(again.base).toMatchObject({ baseId: base!.baseId, state: 'ready' });
    expect(await r.lifecycle.controlRpc('state.bases', {})).toEqual([expect.objectContaining({ baseId: base!.baseId, state: 'ready' })]);
  });

  it('gives the builder the Claude config the desktop named for the environment, and refuses a malformed one', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const params = { runnerId: 'r1', repoId: REPO, envKey: ENV, commit: C1 };
    await expect(r.lifecycle.controlRpc('env.observe', { ...params, config: { storeId: '../x', commit: C2 } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.lifecycle.controlRpc('env.observe', { ...params, config: { storeId: 'desk-1' } })).rejects.toMatchObject({ code: 'bad_request' });
    await r.lifecycle.controlRpc('env.observe', { ...params, config: { storeId: 'desk-1', commit: C2 } });
    await settle();
    expect(r.calls[0]).toMatchObject({ method: 'session.create', params: { config: { storeId: 'desk-1', commit: C2 } } });
  });

  it('accepts and ignores the resources a desktop build 6 sends: the runner sizes the VM itself', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const resources = { cpus: 3, memoryMb: 6144 };
    await r.lifecycle.controlRpc('env.observe', { runnerId: 'r1', repoId: REPO, envKey: ENV, commit: C1, resources });
    const repo = { repoId: REPO, baseSha: C1, branch: 'runner/s' };
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo: { ...repo, envKey: ENV, resources } });
    const creates = r.calls.filter((c) => c.method === 'session.create');
    expect(creates.map((c) => String(c.params.sessionId).slice(0, 3))).toEqual(['pb-', 's1']);
    expect(creates.at(-1)!.params).toEqual({ sessionId: 's1', setup: { repo }, fromBase: expect.any(String) });
    expect(creates.some((c) => 'resources' in c.params)).toBe(false);
    expect(r.store.getEnvironment(REPO, ENV)).not.toHaveProperty('resources');
  });

  it('marks a failed prebuild failed, still purges the builder, and retries only for another commit or after an hour', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    r.replies['session.create'] = () => { throw new ControlError('bad_request', 'setup exited 2'); };
    const first = (await observe(r)).base!;
    await settle();
    expect(r.calls.map((c) => c.method)).toEqual(['session.create', 'session.purge']);
    expect(r.store.getBase(first.baseId)).toMatchObject({ state: 'failed', lastError: 'bad_request: setup exited 2' });
    expect(r.baseKinds().at(-1)).toBe(`base.failed:${first.baseId}`);
    expect((await observe(r)).base).toMatchObject({ baseId: first.baseId, state: 'failed' });
    await settle();
    expect(r.calls).toHaveLength(2);
    r.advance(61 * MIN);
    const retry = (await observe(r)).base!;
    expect(retry.baseId).not.toBe(first.baseId);
    await settle();
    const other = (await observe(r, C2)).base!;
    expect(other).toMatchObject({ state: 'building', commit: C2 });
  });

  it('runs one prebuild per runner at a time, queuing the rest', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const gate = deferred();
    r.replies['session.create'] = async (p) => {
      await gate.promise;
      return { sessionId: p.sessionId, containerId: 'c', workspaceDir: '/workspaces/project', state: 'running', processes: [] };
    };
    const a = (await observe(r, C1, 'dc1:' + '1'.repeat(40))).base!;
    const b = (await observe(r, C1, 'dc1:' + '2'.repeat(40))).base!;
    await settle();
    expect(r.calls.map((c) => c.params.sessionId)).toEqual([`pb-${a.baseId}`]);
    gate.resolve(undefined);
    await settle();
    expect(r.calls.filter((c) => c.method === 'session.create').map((c) => c.params.sessionId)).toEqual([`pb-${a.baseId}`, `pb-${b.baseId}`]);
    expect(r.store.getBase(b.baseId)?.state).toBe('ready');
  });

  it('registers the environment but starts no prebuild without reflink or with the runner offline', async () => {
    const r = rig();
    r.hello();
    r.inventory4([], { store: { reflink: false } });
    expect((await observe(r)).base).toBeNull();
    r.online.delete('r1');
    expect((await observe(r, C2)).base).toBeNull();
    expect(r.calls).toEqual([]);
    expect(r.store.getEnvironment(REPO, ENV)).toMatchObject({ lastCommit: C2 });
    await expect(r.lifecycle.controlRpc('env.observe', { runnerId: 'r1', repoId: REPO, envKey: 'bad key', commit: C1 })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('session.ensure with an environment (rev 4)', () => {
  const repo = { repoId: REPO, baseSha: C2, branch: 'runner/s', envKey: ENV };

  async function readyBase(r: ReturnType<typeof rig>): Promise<string> {
    const { base } = await observe(r);
    await settle();
    r.calls.length = 0;
    return base!.baseId;
  }

  it('clones a new session from the ready base, records it and bumps the base usage', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const baseId = await readyBase(r);
    r.advance(1000);
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    expect(r.calls.map((c) => c.method)).toEqual(['session.create']);
    expect(r.calls[0].params).toEqual({ sessionId: 's1', fromBase: baseId, setup: { repo: { repoId: REPO, baseSha: C2, branch: 'runner/s' } } });
    expect(out.session.fromBase).toBe(baseId);
    expect(out.record).toMatchObject({ state: 'running', baseId, envKey: ENV });
    expect(r.store.getBase(baseId)).toMatchObject({ useCount: 1, lastUsedAt: new Date(r.now).toISOString() });
  });

  it('waits for a base being built, then clones from it', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const gate = deferred();
    const create = r.replies['session.create']!;
    r.replies['session.create'] = async (p) => {
      if (p.sessionId.startsWith('pb-')) await gate.promise;
      return create(p);
    };
    const { base } = await observe(r);
    const ensuring = r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    await settle();
    expect(r.calls.filter((c) => c.params.sessionId === 's1')).toEqual([]);
    expect(r.store.getSession('s1')?.state).toBe('creating');
    gate.resolve(undefined);
    const out = await ensuring;
    expect(out.record.baseId).toBe(base!.baseId);
    expect(r.calls.find((c) => c.params.sessionId === 's1')?.params.fromBase).toBe(base!.baseId);
    expect(r.kinds('s1')).toEqual(['session.waiting_for_base', 'session.waited_for_base', 'session.created']);
  });

  it('starts the prebuild itself when there is no base, and creates cold if it fails', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    const baseId = out.record.baseId!;
    expect(r.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual([
      `session.create:pb-${baseId}`, `session.stop:pb-${baseId}`, `base.snapshot:pb-${baseId}`, `session.purge:pb-${baseId}`, 'session.create:s1',
    ]);
    // Built from the session's base commit.
    expect(r.calls[0].params.setup.repo.baseSha).toBe(C2);

    r.replies['base.snapshot'] = () => { throw new ControlError('bad_request', 'needs_recovery'); };
    const cold = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's2', runnerId: 'r1', repo: { ...repo, envKey: 'dc1:' + 'f'.repeat(40) } });
    expect(cold.record.baseId).toBeUndefined();
    expect(r.calls.at(-1)?.params).toEqual({ sessionId: 's2', setup: { repo: { repoId: REPO, baseSha: C2, branch: 'runner/s' } } });
  });

  it('a waiting session whose base failed gets its own create\'s whole failure reason, never a generic base error', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const reason = 'session setup failed (exit 1): devcontainer up failed (exit 1): postCreateCommand from devcontainer.json failed.\n\nOutput:\n'
      + Array.from({ length: 200 }, (_, i) => `build step ${i}`).join('\n');
    r.replies['session.create'] = () => { throw new ControlError('internal', reason); };
    const err = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo }).catch((e: unknown) => e);
    // The prebuild failed first, then the cold create of the session itself.
    expect(r.calls.filter((c) => c.method === 'session.create').map((c) => String(c.params.sessionId).slice(0, 3))).toEqual(['pb-', 's1']);
    expect(r.store.listBases({ runnerId: 'r1' })[0]).toMatchObject({ state: 'failed', lastError: `internal: ${reason}` });
    expect(err).toMatchObject({ code: 'internal', message: reason });
    expect(r.store.getSession('s1')).toMatchObject({ state: 'failed', lastError: `session.create: ${reason}` });
  });

  it('gives a slim session restarting its docker disk from the base, waits for one when there is none, and goes on without when that fails', async () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('slim1', 'absent', { ws: 1 }), inv('stopped', 'stopped', { ws: 1, docker: 1 })]);
    expect(r.store.getSession('slim1')?.state).toBe('slim');
    const ensure = (sessionId: string, envKey = ENV) => r.lifecycle.controlRpc('session.ensure', { sessionId, runnerId: 'r1', repo: { ...repo, envKey } });
    // One that still has its disks needs nothing of a base.
    await ensure('stopped');
    expect(r.steps()).toEqual(['session.create:stopped']);

    const { record } = await ensure('slim1');
    expect(r.kinds('slim1').slice(-3, -1)).toEqual(['session.waiting_for_base', 'session.waited_for_base']);
    expect(r.calls.at(-1)!.params).toMatchObject({ sessionId: 'slim1', fromBase: record.baseId });
    expect(r.store.getBase(record.baseId!)).toMatchObject({ state: 'ready', useCount: 1 });

    r.store.putSession({ ...r.store.getSession('slim1')!, state: 'slim' });
    r.replies['base.snapshot'] = () => { throw new ControlError('bad_request', 'needs_recovery'); };
    await ensure('slim1', 'dc1:' + 'f'.repeat(40));
    expect(r.calls.at(-1)!.params).not.toHaveProperty('fromBase');
  });

  it('a prebuild waits for space like a session, and without any it does not hold up the next attempt', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    const full = { store: { free: 8 * GB, used: 92 * GB } };
    const sessions = [inv('slim1', 'absent', { ws: 1 }), inv('old', 'stopped', { ws: 15 })];
    r.inventory4(sessions);
    r.inventory4(sessions, full);
    // Nothing can be freed: the slim session starts without a base, at once.
    const ensure = () => r.lifecycle.controlRpc('session.ensure', { sessionId: 'slim1', runnerId: 'r1', repo });
    r.replies['session.save'] = () => { throw new ControlError('internal', 'no'); };
    await ensure();
    expect(r.steps()).toEqual(['session.create:slim1']);
    const [failed] = r.store.listBases();
    expect(failed).toMatchObject({ state: 'failed', lastError: expect.stringMatching(/^runner_full: .*is full/) });
    expect(failed.failedAt).toBeUndefined();
    expect(r.store.listOperations({ kind: 'base.build' })[0]).toMatchObject({ outcome: 'refused' });

    // Now something can: the build waits for it, and the session waits for the build, itself neither freed nor in the way.
    await r.copied('old');
    await r.copied('slim1');
    r.store.putSession({ ...r.store.getSession('slim1')!, state: 'slim' });
    r.calls.length = 0;
    const starting = ensure();
    await settle();
    expect(r.steps()).toEqual(['session.purge:old']);
    expect(r.kinds('slim1').at(-1)).toBe('session.waiting_for_base');
    r.inventory4(sessions.slice(0, 1), { store: { free: 23 * GB, used: 77 * GB } });
    const { record } = await starting;
    expect(r.store.listBases().map((b) => [b.baseId, b.state])).toEqual([[record.baseId, 'ready']]);
  });

  it('does not count a use when the runner ignored fromBase (existing host)', async () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('s1', 'stopped', { ws: 1, docker: 1 })]);
    const baseId = await readyBase(r);
    const create = r.replies['session.create']!;
    r.replies['session.create'] = (p) => ({ ...(create(p) as object), fromBase: undefined, freshWorkspace: false });
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    expect(out.record.baseId).toBeUndefined();
    expect(r.store.getBase(baseId)?.useCount).toBe(0);
  });

  it('refuses the reserved pb- session ids', async () => {
    const r = rig();
    r.hello();
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'pb-b-000000000000', runnerId: 'r1' })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('bases: reconciliation and purge (rev 4)', () => {
  it('after a control server restart, settles building bases from the inventory and cleans up what it minted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.sqlite');
    const first = rig({ path });
    first.hello();
    first.inventory4([]);
    const gate = deferred();
    first.replies['session.create'] = () => gate.promise;
    const a = (await observe(first, C1, 'dc1:' + '1'.repeat(40))).base!;
    const b = (await observe(first, C1, 'dc1:' + '2'.repeat(40))).base!;
    await settle();
    first.store.close(); // the process dies mid-prebuild

    const second = rig({ path, startAt: first.now + MIN });
    second.hello();
    const orphan = 'b-0123456789ab';
    second.inventory4([inv(`pb-${a.baseId}`, 'running', { ws: 1 })], { bases: [{ baseId: b.baseId, bytes: 3 * GB }, { baseId: orphan, bytes: GB }, { baseId: 'e2e-b-foreign', bytes: GB }] });
    await settle();
    expect(second.store.getBase(a.baseId)).toMatchObject({ state: 'failed' });
    expect(second.store.getBase(b.baseId)).toMatchObject({ state: 'ready', exclusiveBytes: 3 * GB });
    expect(second.calls.map((c) => `${c.method}:${c.params.sessionId ?? c.params.baseId}`).sort()).toEqual([`base.delete:${orphan}`, `session.purge:pb-${a.baseId}`]);
    second.store.close();
  });

  it('turns a failed base the runner has (lost snapshot reply) ready, and a ready base gone past the grace deleted', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    r.replies['base.snapshot'] = () => { throw new ControlError('timeout', 'base.snapshot timed out'); };
    const { base } = await observe(r);
    await settle();
    expect(r.store.getBase(base!.baseId)?.state).toBe('failed');
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    expect(r.store.getBase(base!.baseId)).toMatchObject({ state: 'ready', exclusiveBytes: 4 * GB });
    r.inventory4([]);
    expect(r.store.getBase(base!.baseId)?.state).toBe('ready');
    r.advance(6 * MIN);
    r.inventory4([]);
    expect(r.store.getBase(base!.baseId)?.state).toBe('deleted');
  });

  it('deletes an unused base in the policy tick, writing base.deleting before the RPC', async () => {
    const r = rig({ baseIdleTtlMs: 10 * MIN });
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    r.calls.length = 0;
    r.advance(5 * MIN);
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
    r.advance(6 * MIN);
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    await r.lifecycle.tick();
    expect(r.calls.map((c) => `${c.method}:${c.params.baseId}`)).toEqual([`base.delete:${base!.baseId}`]);
    expect(r.calls[0].eventsAtCall).toContain('base.deleting');
    expect(r.store.getBase(base!.baseId)).toMatchObject({ state: 'deleted' });
    const deleted = r.store.listEvents({ limit: 1 })[0];
    expect(deleted).toMatchObject({ kind: 'base.deleted', detail: { baseId: base!.baseId, freedBytes: 3 * GB } });
    expect(String(deleted.detail?.reason)).toMatch(/^idle/);
    expect(await r.lifecycle.controlRpc('state.bases', {})).toEqual([]);
    expect(await r.lifecycle.controlRpc('state.bases', { includeDeleted: true })).toHaveLength(1);
  });

  it('for space deletes a superseded base and keeps the current one', async () => {
    const r = rig({ budget: 1000 * GB });
    r.hello();
    r.inventory4([]);
    const older = (await observe(r)).base!;
    await settle();
    r.advance(1000);
    const current = (await observe(r, C2, 'dc1:' + '2'.repeat(40))).base!;
    await settle();
    r.advance(2 * 60 * MIN);
    r.calls.length = 0;
    r.inventory4([], { store: { free: 5 * GB, used: 95 * GB }, bases: [older, current].map(({ baseId }) => ({ baseId, bytes: 4 * GB })) });
    await settle();
    expect(r.steps()).toEqual([`base.delete:${older.baseId}`]);
  });

  it('uses store.used plus the home volumes outside it as nimBytes on a rev 4 runner, and reports the cleanup marks', async () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('a', 'stopped', { ws: 1, home: 2, docker: 3 }), { ...inv('b', 'stopped', { ws: 1, home: 1 }), homeInStore: true }], { store: { used: 7 * GB } });
    expect((await r.lifecycle.controlRpc('state.runners', {}))[0]).toMatchObject({
      nimBytes: 9 * GB, store: { total: 100 * GB, free: 98 * GB, used: 7 * GB, reflink: true }, cleanup: { startBytes: 80 * GB, stopBytes: 70 * GB },
    });
  });
});

describe('operations record', () => {
  const repo = { repoId: REPO, baseSha: C2, branch: 'runner/s', envKey: ENV };
  /** Oldest first, for one kind. */
  const opsOf = (r: ReturnType<typeof rig>, kind: string) => r.store.listOperations({ kind }).reverse();

  it('records a session start with its source, duration and phases from the runner and the control server', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    const create = r.replies['session.create']!;
    r.replies['session.create'] = (p) => {
      r.advance(5000);
      // Remote input: a malformed name and a negative value are dropped.
      return { ...(create(p) as object), timings: { host_start: 1200, setup: 3500, 'setup.devcontainer_up': 3000, 'Bad Name': 1, disk_clone: -1 } };
    };
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    const [start] = opsOf(r, 'session.start');
    expect(start).toMatchObject({
      kind: 'session.start', runnerId: 'r1', sessionId: 's1', baseId: base!.baseId, envKey: ENV, outcome: 'ok', source: 'base', durationMs: 5000,
      phases: { host_start: 1200, setup: 3500, 'setup.devcontainer_up': 3000, runner_create: 5000 },
    });
    expect(Object.keys(start.phases!)).not.toContain('Bad Name');
    expect(start.endedAt).toBe(new Date(r.now).toISOString());
    // The metrics hook gets exactly what was written.
    expect(r.ops.find((o) => o.kind === 'session.start')).toEqual(start);

    // Running again: existing. Stopped: stopped.
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    r.store.putSession({ ...r.store.getSession('s1')!, state: 'stopped' });
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    expect(opsOf(r, 'session.start').map((o) => o.source)).toEqual(['base', 'existing', 'stopped']);
  });

  it('records a failed start with its error, a timed-out one as timeout, and an admission refusal as refused', async () => {
    const r = rig();
    r.hello();
    r.replies['session.create'] = () => { throw new ControlError('internal', 'devcontainer up failed'); };
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'f1', runnerId: 'r1' })).rejects.toMatchObject({ code: 'internal' });
    r.replies['session.create'] = () => { throw new ControlError('timeout', 'session.create timed out'); };
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 't1', runnerId: 'r1' })).rejects.toMatchObject({ code: 'timeout' });
    r.inventory([inv('u1', 'stopped', { ws: 6 }), inv('u2', 'running', { ws: 6 })]);
    await expect(r.lifecycle.controlRpc('session.ensure', { sessionId: 'new', runnerId: 'r1' })).rejects.toMatchObject({ code: 'runner_full' });
    expect(opsOf(r, 'session.start').map((o) => [o.sessionId, o.outcome, o.source, o.error?.split(':')[0]])).toEqual([
      ['f1', 'failed', 'fresh', 'internal'],
      ['t1', 'timeout', 'fresh', 'timeout'],
      ['new', 'refused', 'fresh', 'runner_full'],
    ]);
    expect(opsOf(r, 'session.start')[2].phases).toBeUndefined();
  });

  it('records base builds with their step phases and size, and a failed one with its error', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    const create = r.replies['session.create']!;
    r.replies['session.create'] = (p) => {
      r.advance(60_000);
      return { ...(create(p) as object), timings: { 'setup.devcontainer_up': 55_000 } };
    };
    const { base } = await observe(r);
    await settle();
    const [built] = opsOf(r, 'base.build');
    expect(built).toMatchObject({ outcome: 'ok', baseId: base!.baseId, sessionId: `pb-${base!.baseId}`, envKey: ENV, bytes: 4 * GB, durationMs: 60_000 });
    expect(Object.keys(built.phases!).sort()).toEqual(['base_snapshot', 'builder_purge', 'queue_wait', 'runner_create', 'runner_stop', 'setup.devcontainer_up']);
    expect(built.phases!.runner_create).toBe(60_000);

    r.replies['session.create'] = () => { throw new ControlError('bad_request', 'setup exited 2'); };
    await observe(r, C1, 'dc1:' + '9'.repeat(40));
    await settle();
    const failed = opsOf(r, 'base.build')[1];
    expect(failed).toMatchObject({ outcome: 'failed', error: 'bad_request: setup exited 2' });
    expect(failed.bytes).toBeUndefined();
    expect(Object.keys(failed.phases!)).toEqual(expect.arrayContaining(['runner_create', 'builder_purge']));
  });

  it('records a new session that waited for a prebuild: base with base_wait when it became ready, cold when it failed', async () => {
    const r = rig();
    r.hello();
    r.inventory4([]);
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1', repo });
    r.replies['base.snapshot'] = () => { throw new ControlError('bad_request', 'needs_recovery'); };
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 's2', runnerId: 'r1', repo: { ...repo, envKey: 'dc1:' + 'f'.repeat(40) } });
    const starts = opsOf(r, 'session.start');
    expect(starts.map((o) => o.source)).toEqual(['base', 'cold']);
    expect(Object.keys(starts[0].phases!)).toContain('base_wait');
    expect(starts[1].baseId).toBeUndefined();
  });

  it('records policy stops and evictions, ok and failed, and desktop purges, with reason and freed bytes', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 })]);
    await r.copied('a');
    r.advance(16 * MIN);
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.stop')).toEqual([expect.objectContaining({ sessionId: 'a', outcome: 'ok', bytes: 0, reason: expect.stringMatching(/^idle/) })]);

    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    await r.copied('c');
    r.replies['session.purge'] = () => { throw new ControlError('internal', 'volume in use'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.evict')).toEqual([expect.objectContaining({ sessionId: 'c', outcome: 'failed', error: 'internal: volume in use' })]);
    r.replies['session.purge'] = () => ({ freedBytes: 5 * GB });
    r.advance(MIN);
    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.evict').map((o) => [o.outcome, o.bytes])).toEqual([['failed', undefined], ['ok', 5 * GB]]);

    await r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'archived' });
    expect(opsOf(r, 'session.purge')).toEqual([expect.objectContaining({ sessionId: 'a', outcome: 'ok', reason: 'archived', bytes: 5 * GB })]);
  });

  it('records slims, failed stops and failed or offline desktop purges', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('s', 'stopped', { ws: 1, docker: 2 })]);
    r.advance(25 * 60 * MIN);
    r.inventory([inv('s', 'stopped', { ws: 1, docker: 2 })]);
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.slim')).toEqual([expect.objectContaining({ sessionId: 's', outcome: 'ok', bytes: 2 * GB, reason: expect.stringMatching(/^stopped and idle/) })]);

    r.inventory([inv('s', 'absent', { ws: 1 }), inv('a', 'running', { ws: 1 })]);
    await r.copied('a');
    r.advance(16 * MIN);
    r.replies['session.stop'] = () => { throw new ControlError('internal', 'docker stop hung'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.stop')).toEqual([expect.objectContaining({ sessionId: 'a', outcome: 'failed', error: 'internal: docker stop hung' })]);

    r.replies['session.purge'] = () => { throw new ControlError('timeout', 'session.purge timed out'); };
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'deleted' })).rejects.toMatchObject({ code: 'timeout' });
    r.online.delete('r1');
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'deleted' })).rejects.toMatchObject({ code: 'runner_offline' });
    r.online.add('r1');
    r.replies['session.purge'] = () => ({ freedBytes: 0 });
    r.store.putSession({ ...r.store.getSession('s')!, state: 'evicted' });
    await r.lifecycle.controlRpc('session.purge', { sessionId: 's', reason: 'archived' });
    expect(opsOf(r, 'session.purge').map((o) => [o.sessionId, o.outcome, o.reason, o.error?.split(':')[0], o.bytes])).toEqual([
      ['a', 'timeout', 'deleted', 'timeout', undefined],
      ['a', 'failed', 'deleted', 'runner_offline', undefined],
      ['s', 'ok', 'archived', undefined, 0],
    ]);
  });

  it('records orphan base deletions and leftover builder purges found in an inventory, ok and failed', async () => {
    const r = rig();
    r.hello();
    r.replies['session.purge'] = () => { throw new ControlError('internal', 'volume in use'); };
    r.inventory4([inv('pb-b-0123456789ac', 'stopped', { ws: 1 })], { bases: [{ baseId: 'b-0123456789ab', bytes: GB }] });
    await settle();
    expect(opsOf(r, 'base.delete')).toEqual([expect.objectContaining({ baseId: 'b-0123456789ab', outcome: 'ok', reason: 'orphan', bytes: 3 * GB })]);
    expect(opsOf(r, 'session.purge')).toEqual([expect.objectContaining({ sessionId: 'pb-b-0123456789ac', outcome: 'failed', reason: 'builder_cleanup', error: 'internal: volume in use' })]);
  });

  it('records a failed base deletion by the policy', async () => {
    const r = rig({ baseIdleTtlMs: 10 * MIN });
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    r.advance(11 * MIN);
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    r.replies['base.delete'] = () => { throw new ControlError('internal', 'rm failed'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'base.delete')).toEqual([expect.objectContaining({ baseId: base!.baseId, outcome: 'failed', error: 'internal: rm failed', reason: expect.stringMatching(/^idle/) })]);
  });

  it('records a base deletion by the policy with its reason and freed bytes', async () => {
    const r = rig({ baseIdleTtlMs: 10 * MIN });
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    r.advance(11 * MIN);
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    await r.lifecycle.tick();
    expect(opsOf(r, 'base.delete')).toEqual([expect.objectContaining({ baseId: base!.baseId, envKey: ENV, outcome: 'ok', bytes: 3 * GB, reason: expect.stringMatching(/^idle/) })]);
  });

  it('keeps operations in the state file across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.sqlite');
    const first = new ControlStore(path);
    first.appendOperation({ kind: 'session.stop', runnerId: 'r1', sessionId: 's1', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:02.000Z', durationMs: 2000, outcome: 'ok', bytes: 0, phases: { x: 1 } });
    first.close();
    const second = new ControlStore(path);
    expect(second.listOperations()).toEqual([{ id: 1, kind: 'session.stop', runnerId: 'r1', sessionId: 's1', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:02.000Z', durationMs: 2000, outcome: 'ok', bytes: 0, phases: { x: 1 } }]);
    expect(second.listOperations({ since: '2026-12-07T10:00:01.000Z' })).toEqual([]);
    second.close();
  });

  it('derives the start source in a fixed precedence', () => {
    const f = { priorState: null, isNew: true, everRan: false, cloned: false, waitedForBase: false } as Parameters<typeof startSource>[0];
    expect(startSource({ ...f, priorState: 'running', isNew: false })).toBe('existing');
    expect(startSource({ ...f, priorState: 'stopped', isNew: false })).toBe('stopped');
    expect(startSource({ ...f, priorState: 'slim', isNew: false, cloned: true })).toBe('slim');
    expect(startSource({ ...f, priorState: 'failed', isNew: false })).toBe('retry');
    expect(startSource({ ...f, priorState: 'creating', isNew: false })).toBe('retry');
    expect(startSource({ ...f, priorState: 'evicted', everRan: true, cloned: true })).toBe('rebuilt');
    expect(startSource({ ...f, cloned: true, waitedForBase: true })).toBe('base');
    expect(startSource({ ...f, waitedForBase: true })).toBe('cold');
    expect(startSource(f)).toBe('fresh');
    expect(sanitizeTimings({ ok: 1.6, 'a.b_c': 0, Bad: 1, neg: -1, nan: Number.NaN, str: '3' })).toEqual({ ok: 2, 'a.b_c': 0 });
    expect(sanitizeTimings([])).toBeUndefined();
  });

  it('summarizes by kind and start source: counts by outcome and nearest-rank percentiles over what was not refused', () => {
    const rows = [
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((s) => ({ kind: 'session.start' as const, source: 'base' as const, outcome: 'ok' as const, durationMs: s * 1000 })),
      { kind: 'session.start' as const, source: 'base' as const, outcome: 'failed' as const, durationMs: 100_000 },
      { kind: 'session.start' as const, source: 'fresh' as const, outcome: 'refused' as const, durationMs: 0 },
      { kind: 'session.stop' as const, outcome: 'ok' as const, durationMs: 31_000 },
      { kind: 'session.stop' as const, outcome: 'timeout' as const, durationMs: 300_000 },
    ];
    expect(summarizeOperations(rows)).toEqual([
      { kind: 'session.start', source: 'base', count: 11, ok: 10, failures: 1, refused: 0, p50Ms: 6000, p95Ms: 100_000, maxMs: 100_000 },
      { kind: 'session.start', source: 'fresh', count: 1, ok: 0, failures: 0, refused: 1, p50Ms: null, p95Ms: null, maxMs: null },
      { kind: 'session.stop', source: null, count: 2, ok: 1, failures: 1, refused: 0, p50Ms: 31_000, p95Ms: 300_000, maxMs: 300_000 },
    ]);
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    expect(parseSince('24h', now)).toBe('2026-12-06T12:00:00.000Z');
    expect(parseSince('2026-12-01T00:00:00Z', now)).toBe('2026-12-01T00:00:00.000Z');
    expect(parseSince(undefined, now)).toBeUndefined();
    expect(() => parseSince('yesterday', now)).toThrow(/since/);
  });
});
