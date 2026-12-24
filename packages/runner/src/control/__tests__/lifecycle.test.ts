// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ControlOperationRecord, RunnerInventorySession, RunnerRpcMethod } from '../../protocol/messages.ts';
import { ControlError, Lifecycle, type RunnerLink } from '../lifecycle.ts';
import { parseSince, sanitizeTimings, startSource, summarizeOperations } from '../operations.ts';
import { isKitConfirmed } from '../policy.ts';
import { ControlStore } from '../store.ts';

const GB = 1_000_000_000;
const MIN = 60_000;
const SHA = 'a'.repeat(40);

type Call = { runnerId: string; method: RunnerRpcMethod; params: any; eventsAtCall: string[] };

function rig(opts: { budget?: number; online?: boolean; path?: string; startAt?: number; baseUnusedTtlMs?: number } = {}) {
  let now = opts.startAt ?? Date.parse('2026-12-05T12:00:00.000Z');
  const store = new ControlStore(opts.path ?? ':memory:');
  const calls: Call[] = [];
  const online = new Set(opts.online === false ? [] : ['r1']);
  const channels = new Map<string, number>();
  const replies: Partial<Record<RunnerRpcMethod, (params: any) => unknown>> = {
    // Like the daemon: fromBase comes back only when a disk was cloned.
    'session.create': (p) => ({ sessionId: p.sessionId, containerId: 'c', workspaceDir: '/workspaces/project', state: 'running', processes: [], freshWorkspace: true, ...(p.fromBase ? { fromBase: p.fromBase } : {}) }),
    'session.stop': () => ({ stopped: true }),
    'session.slim': () => ({ freedBytes: 2 * GB }),
    'session.purge': () => ({ freedBytes: 5 * GB }),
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
    openChannels: (sid) => channels.get(sid) ?? 0,
  };
  /** What the metrics hook saw, in order. */
  const ops: ControlOperationRecord[] = [];
  const lifecycle = new Lifecycle({
    store, link, now: () => now, defaultBudgetBytes: opts.budget ?? 10 * GB, idleStopMs: 15 * MIN, activityWriteMs: 2000,
    ...(opts.baseUnusedTtlMs !== undefined ? { baseUnusedTtlMs: opts.baseUnusedTtlMs } : {}),
    onOperation: (op) => ops.push(op),
  });
  lifecycle.start();
  return {
    store, lifecycle, calls, online, channels, replies, ops,
    advance: (ms: number) => { now += ms; },
    get now() { return now; },
    hello: () => lifecycle.runnerOnline('r1', { name: 'one' }),
    inventory: (sessions: RunnerInventorySession[]) => lifecycle.inventory('r1', { type: 'inventory', disk: { total: 100 * GB, free: 50 * GB }, sessions }),
    /** A rev 4 inventory: a reflink store and its bases. */
    inventory4: (sessions: RunnerInventorySession[], extra: { bases?: { baseId: string; bytes: number }[]; store?: Partial<{ total: number; free: number; used: number; reflink: boolean }> } = {}) =>
      lifecycle.inventory('r1', {
        type: 'inventory', disk: { total: 100 * GB, free: 50 * GB }, sessions,
        store: { total: 100 * GB, free: 98 * GB, used: 2 * GB, reflink: true, ...extra.store },
        bases: (extra.bases ?? []).map((b) => ({ ...b, createdAt: new Date(now).toISOString() })),
      }),
    kinds: (sessionId?: string) => store.listEvents({ limit: 1000, ...(sessionId ? { sessionId } : {}) }).map((e) => e.kind).reverse(),
    baseKinds: () => store.listEvents({ limit: 1000 }).filter((e) => e.kind.startsWith('base.')).map((e) => `${e.kind}:${String(e.detail?.baseId)}`).reverse(),
  };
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

  it('keeps reporting rebuilt across a failed create and a retry until a kit.import exits 0', async () => {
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
    r.lifecycle.channelOpened(3, 's1', 'kit.import');
    r.lifecycle.channelClosed(3, 's1', 'kit.import', 1); // a failed import does not count
    expect((await r.lifecycle.controlRpc('session.ensure', { sessionId: 's1', runnerId: 'r1' })).rebuilt).toBe(true);
    r.lifecycle.channelOpened(4, 's1', 'kit.import');
    r.lifecycle.channelClosed(4, 's1', 'kit.import', 0);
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

  it('refuses a new session with runner_full when unconfirmed state fills the budget, without calling the runner', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('u1', 'stopped', { ws: 6 }), inv('u2', 'running', { ws: 6 })]);
    const error = await r.lifecycle.controlRpc('session.ensure', { sessionId: 'new', runnerId: 'r1' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'runner_full' });
    expect((error as Error).message).toMatch(/12\.0 GB used of a 10\.0 GB budget.*2 session/);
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
  it('adopts unknown sessions as unconfirmed, follows host state, and marks a session whose volumes vanished failed', () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }, 1), inv('b', 'absent', { ws: 1, docker: 0 })]);
    expect(r.store.getSession('a')).toMatchObject({ state: 'running', processes: 1 });
    expect(r.store.getSession('a')?.kitConfirmedAt).toBeUndefined();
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

describe('policy tick', () => {
  it('stops an idle running session, writing the intent event before the RPC', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 })]);
    r.advance(16 * MIN);
    await r.lifecycle.tick();
    expect(r.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual(['session.stop:a']);
    expect(r.calls[0].eventsAtCall).toContain('session.stopping');
    expect(r.calls[0].eventsAtCall).not.toContain('session.stopped');
    expect(r.store.getSession('a')).toMatchObject({ state: 'stopped' });
    expect(r.kinds('a').slice(-2)).toEqual(['session.stopping', 'session.stopped']);
  });

  it('does not stop a session with an open channel or recent claude traffic', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'running', { ws: 1 }), inv('b', 'running', { ws: 1 })]);
    r.channels.set('a', 1);
    r.advance(14 * MIN);
    r.lifecycle.channelTraffic('b', 'claude');
    r.advance(2 * MIN);
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
  });

  it('evicts a kit-confirmed stopped session over budget but never an unconfirmed one', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('old', 'stopped', { ws: 5 }), inv('confirmed', 'stopped', { ws: 5 }), inv('busy', 'running', { ws: 2 })]);
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'confirmed', kitSeq: 1 });
    await r.lifecycle.tick();
    expect(r.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual(['session.purge:confirmed']);
    expect(r.calls[0].eventsAtCall).toContain('session.evicting');
    expect(r.store.getSession('confirmed')).toMatchObject({ state: 'evicted', bytes: { ws: 0, home: 0, docker: 0 } });
    expect(r.store.getSession('old')?.state).toBe('stopped');
  });

  it('evicts a session marked complete before one idle for longer, and remembers the mark across a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.sqlite');
    const first = rig({ path });
    first.hello();
    first.inventory([inv('older', 'stopped', { ws: 5 })]);
    first.advance(60 * MIN);
    first.inventory([inv('older', 'stopped', { ws: 5 }), inv('done', 'stopped', { ws: 6 })]);
    first.advance(1000);
    for (const sessionId of ['older', 'done']) await first.lifecycle.controlRpc('session.kitConfirmed', { sessionId, kitSeq: 1 });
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
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'c', kitSeq: 1 });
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
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'c', kitSeq: 1 });
    r.replies['session.purge'] = () => { throw new ControlError('internal', 'volume in use'); };
    await r.lifecycle.tick();
    expect(r.store.getSession('c')).toMatchObject({ state: 'stopped', lastError: 'session.purge: volume in use' });
    expect(r.kinds('c').slice(-2)).toEqual(['session.evicting', 'session.evict_failed']);
  });
});

describe('kit confirmation and activity', () => {
  it('claude traffic after a confirmation un-confirms at once, even inside the write throttle', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 20 })]);
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'a', kitSeq: 1 });
    r.advance(10);
    r.lifecycle.channelTraffic('a', 'claude');
    const rec = r.store.getSession('a')!;
    expect(Date.parse(rec.lastActiveAt)).toBe(r.now); // persisted without a flush
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
  });

  it('a confirmation only vouches for activity before the kit.export it follows started', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 20 })]);
    r.advance(1000);
    r.lifecycle.channelOpened(7, 'a', 'kit.export');
    r.advance(1000);
    r.lifecycle.channelTraffic('a', 'claude'); // a new turn began during the export
    r.advance(1000);
    r.lifecycle.channelClosed(7, 'a', 'kit.export', 0);
    r.advance(1000);
    const { record } = await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'a', kitSeq: 1 });
    expect(Date.parse(record.kitConfirmedAt!)).toBeLessThan(Date.parse(record.lastActiveAt));
    await r.lifecycle.tick();
    expect(r.calls).toEqual([]);
  });

  it('ignores an older kitSeq and rejects an unknown session', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'a', kitSeq: 5, checkpointSha: SHA });
    const { record } = await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'a', kitSeq: 4 });
    expect(record).toMatchObject({ kitSeq: 5, checkpointSha: SHA });
    await expect(r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'zz', kitSeq: 1 })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a control server restart treats running sessions as active now, so an old confirmation no longer covers them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.sqlite');
    const first = rig({ path });
    first.hello();
    first.inventory([inv('a', 'running', { ws: 1 })]);
    first.advance(1000);
    await first.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'a', kitSeq: 1 });
    expect(isKitConfirmed(first.store.getSession('a')!)).toBe(true);
    first.store.close();
    const second = rig({ path, startAt: first.now + MIN });
    const rec = second.store.getSession('a')!;
    expect(rec.kitSeq).toBe(1);
    expect(rec.lastActiveAt).toBe(new Date(second.now).toISOString());
    expect(isKitConfirmed(rec)).toBe(false);
    expect(second.store.getRunner('r1')?.online).toBe(false);
    second.store.close();
  });
});

describe('session.purge', () => {
  it('writes session.purging before the RPC and ends purged with no bytes', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 })]);
    const { record } = await r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'archived' });
    expect(r.calls[0]).toMatchObject({ method: 'session.purge', params: { sessionId: 'a' } });
    expect(r.calls[0].eventsAtCall).toContain('session.purging');
    expect(record).toMatchObject({ state: 'purged', bytes: { ws: 0, home: 0, docker: 0 } });
    const purged = r.store.listEvents({ sessionId: 'a' })[0];
    expect(purged).toMatchObject({ kind: 'session.purged', detail: { reason: 'archived', freedBytes: 5 * GB } });
  });

  it('refuses while the runner holding the volumes is offline, but purges an already-evicted record', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('a', 'stopped', { ws: 1 }), inv('b', 'stopped', { ws: 1 })]);
    r.store.putSession({ ...r.store.getSession('b')!, state: 'evicted' });
    r.online.delete('r1');
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'deleted' })).rejects.toMatchObject({ code: 'runner_offline' });
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'b', reason: 'deleted' })).resolves.toMatchObject({ record: { state: 'purged' } });
    expect(r.calls).toEqual([]);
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

  it('gives a slim session restarting its docker disk from the ready base, without waiting when there is none', async () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('slim1', 'absent', { ws: 1 })]);
    expect(r.store.getSession('slim1')?.state).toBe('slim');
    await r.lifecycle.controlRpc('session.ensure', { sessionId: 'slim1', runnerId: 'r1', repo });
    expect(r.calls.map((c) => c.method)).toEqual(['session.create']);
    expect(r.calls[0].params.fromBase).toBeUndefined();

    const baseId = await readyBase(r);
    r.store.putSession({ ...r.store.getSession('slim1')!, state: 'slim' });
    const out = await r.lifecycle.controlRpc('session.ensure', { sessionId: 'slim1', runnerId: 'r1', repo });
    expect(r.calls[0].params.fromBase).toBe(baseId);
    expect(out.record.baseId).toBe(baseId);
    expect(r.store.getBase(baseId)?.useCount).toBe(1);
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
    const r = rig({ baseUnusedTtlMs: 10 * MIN });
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
    expect(String(deleted.detail?.reason)).toMatch(/^unused/);
    expect(await r.lifecycle.controlRpc('state.bases', {})).toEqual([]);
    expect(await r.lifecycle.controlRpc('state.bases', { includeDeleted: true })).toHaveLength(1);
  });

  it('uses store.used plus home volumes as nimBytes on a rev 4 runner', () => {
    const r = rig();
    r.hello();
    r.inventory4([inv('a', 'stopped', { ws: 1, home: 2, docker: 3 })], { store: { used: 7 * GB } });
    expect(r.store.getRunner('r1')).toMatchObject({ nimBytes: 9 * GB, store: { total: 100 * GB, free: 98 * GB, used: 7 * GB, reflink: true } });
  });
});

describe('legacy (rev 3) sessions on a rev 4 runner', () => {
  it('purges a kit-confirmed one through the tick and only reports an unconfirmed one', async () => {
    const r = rig();
    r.hello();
    r.inventory([inv('old', 'stopped', { ws: 1 }), inv('kept', 'stopped', { ws: 1 })]);
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'old', kitSeq: 1 });
    // The runner now runs rev 4: both are reported absent with zero bytes.
    r.inventory4([inv('old', 'absent'), inv('kept', 'absent')]);
    expect(r.kinds('kept')).toContain('session.legacy_unconfirmed');
    await r.lifecycle.tick();
    expect(r.calls.map((c) => `${c.method}:${c.params.sessionId}`)).toEqual(['session.purge:old']);
    expect(r.store.getSession('old')?.state).toBe('evicted');
    expect(r.store.getSession('kept')?.state).toBe('slim');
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
    r.advance(16 * MIN);
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.stop')).toEqual([expect.objectContaining({ sessionId: 'a', outcome: 'ok', bytes: 0, reason: expect.stringMatching(/^idle/) })]);

    r.inventory([inv('c', 'stopped', { ws: 20 })]);
    r.advance(1000);
    await r.lifecycle.controlRpc('session.kitConfirmed', { sessionId: 'c', kitSeq: 1 });
    r.replies['session.purge'] = () => { throw new ControlError('internal', 'volume in use'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.evict')).toEqual([expect.objectContaining({ sessionId: 'c', outcome: 'failed', error: 'internal: volume in use' })]);
    r.replies['session.purge'] = () => ({ freedBytes: 5 * GB });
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
    r.advance(16 * MIN);
    r.replies['session.stop'] = () => { throw new ControlError('internal', 'docker stop hung'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'session.stop')).toEqual([expect.objectContaining({ sessionId: 'a', outcome: 'failed', error: 'internal: docker stop hung' })]);

    r.replies['session.purge'] = () => { throw new ControlError('timeout', 'session.purge timed out'); };
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'deleted' })).rejects.toMatchObject({ code: 'timeout' });
    r.online.delete('r1');
    await expect(r.lifecycle.controlRpc('session.purge', { sessionId: 'a', reason: 'deleted' })).rejects.toMatchObject({ code: 'runner_offline' });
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
    const r = rig({ baseUnusedTtlMs: 10 * MIN });
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    r.advance(11 * MIN);
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    r.replies['base.delete'] = () => { throw new ControlError('internal', 'rm failed'); };
    await r.lifecycle.tick();
    expect(opsOf(r, 'base.delete')).toEqual([expect.objectContaining({ baseId: base!.baseId, outcome: 'failed', error: 'internal: rm failed', reason: expect.stringMatching(/^unused/) })]);
  });

  it('records a base deletion by the policy with its reason and freed bytes', async () => {
    const r = rig({ baseUnusedTtlMs: 10 * MIN });
    r.hello();
    r.inventory4([]);
    const { base } = await observe(r);
    await settle();
    r.advance(11 * MIN);
    r.inventory4([], { bases: [{ baseId: base!.baseId, bytes: 4 * GB }] });
    await r.lifecycle.tick();
    expect(opsOf(r, 'base.delete')).toEqual([expect.objectContaining({ baseId: base!.baseId, envKey: ENV, outcome: 'ok', bytes: 3 * GB, reason: expect.stringMatching(/^unused/) })]);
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
