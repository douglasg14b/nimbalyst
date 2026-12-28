// @vitest-environment node
// The daemon against a tiny in-test control server: handshake, RPCs, channels, and the
// disconnect rule across a dropped control server connection.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { noopLogger, type Logger } from '../../log/logger.ts';
import { MetricsRegistry } from '../../log/metrics.ts';
import type { CommandRunner } from '../command.ts';
import { registerRegistryCacheMetrics } from '../metrics.ts';
import { planEviction, RegistryCache } from '../registryCache.ts';
import { decodeDataFrame, encodeDataFrame, toBuffer } from '../../protocol/frames.ts';
import { PROTOCOL_VERSION, STREAM_STDIN, STREAM_STDOUT, type ControlToRunner, type RunnerToControl, type SessionUsage } from '../../protocol/messages.ts';
import { CONFIG_STORED_LINE, SESSION_STOPPED_EXIT } from '../../protocol/transfer.ts';
import { ControlConnection } from '../controlConnection.ts';
import { RunnerDaemon, type RunnerDaemonOptions } from '../daemon.ts';
import { DockerOps } from '../ops.ts';
import { DEVCONTAINER_CONFIG_SCRIPT } from '../transfer/store.ts';
import { SKILL_DEPS_LIST_SCRIPT } from '../claudeConfig/skillDeps.ts';
import { ProcessManager, type ProcessManagerOptions } from '../processManager.ts';
import { readReleaseVersion, StatusFile, type DaemonStatus } from '../status.ts';
import { SessionSaver } from '../sessionSaver.ts';
import { BlobStore } from '../transfer/blobs.ts';
import { SaveFiles } from '../transfer/saveFiles.ts';
import { Updater } from '../updater.ts';
import { FakeBackend, FakeOps, FakeStore, waitUntil } from './fakes.ts';

type Received = { kind: 'msg'; msg: RunnerToControl } | { kind: 'data'; channelId: number; stream: number; text: string };

/** One accepted runner socket and everything it sent. */
class RunnerPeer {
  readonly received: Received[] = [];
  readonly socket: WebSocket;
  readonly authorization: string | undefined;
  readonly path: string | undefined;

  constructor(socket: WebSocket, authorization: string | undefined, path: string | undefined) {
    this.socket = socket;
    this.authorization = authorization;
    this.path = path;
    socket.on('message', (data, isBinary) => {
      const buf = toBuffer(data as Buffer);
      if (isBinary) {
        const f = decodeDataFrame(buf)!;
        this.received.push({ kind: 'data', channelId: f.channelId, stream: f.stream, text: f.payload.toString('utf8') });
      } else {
        this.received.push({ kind: 'msg', msg: JSON.parse(buf.toString('utf8')) as RunnerToControl });
      }
    });
  }

  send(msg: ControlToRunner): void {
    this.socket.send(JSON.stringify(msg));
  }

  async next<T extends RunnerToControl['type']>(type: T, pred: (m: Extract<RunnerToControl, { type: T }>) => boolean = () => true) {
    let found: Extract<RunnerToControl, { type: T }> | undefined;
    await waitUntil(() => {
      for (const r of this.received) {
        if (r.kind === 'msg' && r.msg.type === type && pred(r.msg as Extract<RunnerToControl, { type: T }>)) {
          found = r.msg as Extract<RunnerToControl, { type: T }>;
          return true;
        }
      }
      return false;
    });
    return found!;
  }

  dataText(channelId: number): string {
    return this.received.flatMap(r => (r.kind === 'data' && r.channelId === channelId ? [r.text] : [])).join('');
  }

  async rpc(id: string, method: string, params: unknown) {
    this.send({ type: 'rpc', id, method: method as never, params });
    return this.next('rpc_result', m => m.id === id);
  }
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Where the daemon keeps saves and uploads. */
function dataDirs(): { saves: SaveFiles; blobs: BlobStore } {
  const dir = mkdtempSync(join(tmpdir(), 'nim-daemon-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const saves = new SaveFiles({ dir: join(dir, 'saves') });
  saves.init();
  return { saves, blobs: new BlobStore({ dir: join(dir, 'blobs') }) };
}

async function startRig({ processes: processOptions, ...options }: Pick<RunnerDaemonOptions, 'readUsage' | 'updater' | 'memory'> & { processes?: Partial<ProcessManagerOptions> } = {}) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  const peers: RunnerPeer[] = [];
  wss.on('connection', (socket, req) => peers.push(new RunnerPeer(socket, req.headers.authorization, req.url)));

  const backend = new FakeBackend();
  const store = new FakeStore();
  let control: ControlConnection | null = null;
  const processes = new ProcessManager({
    backend,
    sink: {
      send: msg => {
        control?.send(msg);
      },
      sendData: (ch, stream, payload) => {
        control?.sendFrame(encodeDataFrame(ch, stream, payload));
      },
    },
    replayBufferBytes: 1024,
    detachedTtlMs: 60_000,
    ...processOptions,
  });
  const ops = new FakeOps();
  let changes = 0;
  const { saves } = dataDirs();
  // Ends of turns are not wired to it here: sessionStorage.test.ts runs real saves.
  const saver = new SessionSaver({
    run: async () => ({ code: 0, stdout: '', stderr: '' }), files: saves, store, hasClaude: id => processes.hasClaude(id), send: m => control?.send(m),
  });
  const daemon = new RunnerDaemon({ store, processes, saver, saves, ops, send: m => control?.send(m), name: 'test-runner', daemonVersion: '9.9.9', changed: () => changes++, ...options });
  control = new ControlConnection({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    token: 'runner-token',
    hello: () => daemon.hello(),
    onMessage: m => daemon.handleMessage(m),
    onBinary: f => daemon.handleBinary(f),
    onDisconnect: () => daemon.handleDisconnect(),
    initialBackoffMs: 10,
    maxBackoffMs: 20,
  });
  control.start();
  cleanups.push(() => {
    control!.stop();
    for (const c of wss.clients) c.terminate();
    return new Promise<void>(resolve => wss.close(() => resolve()));
  });

  const accept = async (index: number) => {
    await waitUntil(() => peers.length > index);
    const peer = peers[index];
    peer.send({ type: 'welcome', protocolVersion: PROTOCOL_VERSION, role: 'runner', runnerId: 'runner-1' });
    return peer;
  };
  return { backend, store, processes, control, accept, ops, daemon, changes: () => changes };
}

describe('daemon <-> control server', () => {
  it('dials /v1/connect with the runner token and answers welcome with hello', async () => {
    const { accept } = await startRig();
    const peer = await accept(0);
    expect(peer.authorization).toBe('Bearer runner-token');
    expect(peer.path).toBe('/v1/connect');
    expect(await peer.next('hello')).toEqual({ type: 'hello', name: 'test-runner', daemonVersion: '9.9.9', protocolVersion: PROTOCOL_VERSION, processes: [] });
  });

  it('answers session RPCs, including idempotent create and typed errors', async () => {
    const { accept, store } = await startRig();
    const peer = await accept(0);
    const first = await peer.rpc('r1', 'session.create', { sessionId: 's1' });
    expect(first).toEqual({
      type: 'rpc_result', id: 'r1', ok: true,
      result: { sessionId: 's1', containerId: 'ctr-s1', workspaceDir: '/workspaces/s1', state: 'running', processes: [] },
    });
    const again = await peer.rpc('r2', 'session.create', { sessionId: 's1' });
    expect(again).toMatchObject({ ok: true, result: { containerId: 'ctr-s1' } });
    expect(store.records.size).toBe(1);

    expect(await peer.rpc('r3', 'session.get', { sessionId: 'missing' })).toMatchObject({ ok: true, result: null });
    expect(await peer.rpc('r4', 'session.list', {})).toMatchObject({ ok: true, result: [{ sessionId: 's1' }] });
    expect(await peer.rpc('r5', 'session.get', { sessionId: '../etc' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await peer.rpc('r6', 'session.reboot', {})).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await peer.rpc('r7', 'process.kill', { processId: 'nope' })).toMatchObject({ ok: true, result: { killed: false } });
  });

  it('spawns on open, moves stdin and stdout, and fails open for an unknown session', async () => {
    const { accept, backend } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });

    peer.send({ type: 'open', channelId: 3, sessionId: 'nope', args: [], env: {} });
    expect(await peer.next('open_failed')).toMatchObject({ channelId: 3, error: { code: 'not_found' } });

    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: ['--print'], env: { TOKEN: 't' } });
    const opened = await peer.next('opened', m => m.channelId === 5);
    const h = backend.handle(opened.processId);
    expect(h.spec).toMatchObject({ args: ['--print'], env: { TOKEN: 't' }, cwd: '/workspaces/s1', target: { hostId: 'ctr-s1', containerId: 'dev-s1', user: 'node' } });

    peer.socket.send(encodeDataFrame(5, STREAM_STDIN, Buffer.from('{"q":1}\n')));
    await waitUntil(() => h.stdinText === '{"q":1}\n');
    h.stdout.write('{"r":1}\n');
    await waitUntil(() => peer.dataText(5) === '{"r":1}\n');

    peer.send({ type: 'eof', channelId: 5 });
    await waitUntil(() => h.stdinEnded);
    h.exit(0);
    expect(await peer.next('exit')).toEqual({ type: 'exit', channelId: 5, processId: opened.processId, code: 0, signal: null });
  });

  it('keeps processes across a dropped control server connection, re-announces them, and replays on attach', async () => {
    const { accept, backend } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    const { processId } = await peer.next('opened');
    const h = backend.handle(processId);
    h.stdout.write('{"seen":1}\n{"half');
    await waitUntil(() => peer.dataText(5) === '{"seen":1}\n{"half');

    peer.socket.terminate();
    const second = await accept(1);
    h.stdout.write('":2}\n{"while":"away"}\n');
    const hello = await second.next('hello');
    expect(hello).toMatchObject({ processes: [{ processId, sessionId: 's1', attached: false }] });
    expect(backend.signals).toEqual([]);
    expect(h.stdinEnded).toBe(false);

    // The client received 11 bytes before the drop (it lost the partial line in flight).
    second.send({ type: 'open', channelId: 9, sessionId: 's1', args: [], env: {}, attachProcessId: processId, resumeFromOffset: 11 });
    expect(await second.next('opened')).toEqual({ type: 'opened', channelId: 9, processId, replayFromOffset: 11, replayedBytes: 28, gap: false });
    await waitUntil(() => second.dataText(9) === '{"half":2}\n{"while":"away"}\n');
    h.stdout.write('{"live":1}\n');
    await waitUntil(() => second.dataText(9) === '{"half":2}\n{"while":"away"}\n{"live":1}\n');
    expect(second.received.filter(r => r.kind === 'data').every(r => r.kind === 'data' && r.stream === STREAM_STDOUT)).toBe(true);
  });

  it('answers open_failed for a bad resume offset or a process that is gone', async () => {
    const { accept } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    const { processId } = await peer.next('opened');
    peer.send({ type: 'open', channelId: 6, sessionId: 's1', args: [], env: {}, attachProcessId: processId, resumeFromOffset: 99 });
    expect(await peer.next('open_failed', m => m.channelId === 6)).toMatchObject({ error: { code: 'bad_request' } });
    peer.send({ type: 'open', channelId: 7, sessionId: 's1', args: [], env: {}, attachProcessId: 'gone' });
    expect(await peer.next('open_failed', m => m.channelId === 7)).toMatchObject({ error: { code: 'not_found' } });
  });

  it('refuses a channel id that does not fit a data frame, for spawn and attach, and keeps running', async () => {
    const { accept, backend } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 1, sessionId: 's1', args: [], env: {} });
    const { processId } = await peer.next('opened');
    const tooBig = 0x1_0000_0000;
    peer.send({ type: 'open', channelId: tooBig, sessionId: 's1', args: [], env: {} });
    peer.send({ type: 'open', channelId: tooBig + 1, sessionId: 's1', args: [], env: {}, attachProcessId: processId });
    peer.send({ type: 'detach', channelId: tooBig });
    expect(await peer.next('open_failed', m => m.channelId === tooBig)).toMatchObject({ error: { code: 'bad_request' } });
    expect(await peer.next('open_failed', m => m.channelId === tooBig + 1)).toMatchObject({ error: { code: 'bad_request' } });
    expect(backend.handles).toHaveLength(1);

    // Output of the existing process still flows on its own channel.
    backend.handle(processId).stdout.write('{"ok":1}\n');
    await waitUntil(() => peer.dataText(1) === '{"ok":1}\n');
    expect(await peer.rpc('l', 'session.get', { sessionId: 's1' })).toMatchObject({ result: { processes: [{ processId, attached: true }] } });
  });

  it('a control server detach keeps the process; process.kill and session.destroy end it', async () => {
    const { accept, backend, store, daemon } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    const a = await peer.next('opened', m => m.channelId === 5);
    peer.send({ type: 'open', channelId: 6, sessionId: 's1', args: [], env: {} });
    const b = await peer.next('opened', m => m.channelId === 6);

    peer.send({ type: 'detach', channelId: 5 });
    const listed = await peer.rpc('l', 'session.get', { sessionId: 's1' });
    expect(listed).toMatchObject({ ok: true, result: { processes: [{ processId: a.processId, attached: false }, { processId: b.processId, attached: true }] } });

    expect(await peer.rpc('u', 'process.kill', { processId: b.processId, ifUnattachedMs: 0 })).toMatchObject({ ok: true, result: { killed: false } });
    expect((await daemon.inventory()).sessions).toMatchObject([{ sessionId: 's1', processes: 2, leftovers: [{ processId: a.processId, hadInput: false, turnOver: false }] }]);
    expect(await peer.rpc('i', 'process.kill', { processId: a.processId, ifUnattachedMs: 60_000 })).toMatchObject({ ok: true, result: { killed: false } });
    expect(await peer.rpc('k', 'process.kill', { processId: a.processId, ifUnattachedMs: 0 })).toMatchObject({ ok: true, result: { killed: true } });
    expect(await peer.next('exit', m => m.processId === a.processId)).toMatchObject({ channelId: null, signal: 'SIGTERM' });

    expect(await peer.rpc('d', 'session.destroy', { sessionId: 's1' })).toMatchObject({ ok: true, result: { destroyed: true } });
    expect(await peer.next('exit', m => m.processId === b.processId)).toMatchObject({ channelId: 6 });
    expect(backend.signals.map(s => s.processId)).toEqual([a.processId, b.processId]);
    expect(store.destroyed).toEqual(['s1']);
  });
});

describe('daemon rev 3: lifecycle, ops and inventory', () => {
  it('session.stop kills the processes first, then stops the host, and reports a change', async () => {
    const { accept, backend, store, changes } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    const { processId } = await peer.next('opened');
    const before = changes();
    expect(await peer.rpc('s', 'session.stop', { sessionId: 's1' })).toMatchObject({ ok: true, result: { stopped: true } });
    expect(backend.signals.map(s => s.processId)).toEqual([processId]);
    expect(store.lifecycle).toEqual(['stop:s1']);
    expect(changes()).toBeGreaterThan(before);
  });

  it('session.slim refuses while a process lives; slim and purge report the bytes freed', async () => {
    const { accept, store } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    store.volumes.set('s1', { ws: 10, home: 5, docker: 100 });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    expect(await peer.rpc('x', 'session.slim', { sessionId: 's1' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    await peer.rpc('s', 'session.stop', { sessionId: 's1' });
    expect(await peer.rpc('y', 'session.slim', { sessionId: 's1' })).toMatchObject({ ok: true, result: { freedBytes: 100 } });
    expect(await peer.rpc('z', 'session.purge', { sessionId: 's1' })).toMatchObject({ ok: true, result: { freedBytes: 15 } });
    expect(store.lifecycle).toEqual(['stop:s1', 'slim:s1', 'purge:s1']);
  });

  it('runs a channel op with its args and the session target, streams it and reports its exit code', async () => {
    const { accept, ops } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 4, sessionId: 's1', op: 'config.apply', opArgs: { storeId: 'd1', commit: 'a'.repeat(40) }, args: ['ignored'], env: {} });
    const opened = await peer.next('opened', m => m.channelId === 4);
    expect(ops.started[0].req).toMatchObject({ op: 'config.apply', sessionId: 's1', opArgs: { storeId: 'd1', commit: 'a'.repeat(40) }, target: { hostId: 'ctr-s1' } });
    const h = ops.started[0].handle;
    h.stdout.write('REPORT');
    await waitUntil(() => peer.dataText(4) === 'REPORT');
    h.exit(0);
    expect(await peer.next('exit', m => m.channelId === 4)).toMatchObject({ processId: opened.processId, code: 0 });
  });

  it('refuses an unknown op and an op on a session that is not running', async () => {
    const { accept } = await startRig();
    const peer = await accept(0);
    peer.send({ type: 'open', channelId: 1, sessionId: 's1', op: 'shell' as never, args: [], env: {} });
    expect(await peer.next('open_failed', m => m.channelId === 1)).toMatchObject({ error: { code: 'bad_request' } });
    peer.send({ type: 'open', channelId: 2, sessionId: 's1', op: 'conversation.restore', args: [], env: {} });
    expect(await peer.next('open_failed', m => m.channelId === 2)).toMatchObject({ error: { code: 'not_found' } });
  });

  it('runs a port forward in the running session and kills it when its channel detaches', async () => {
    const { accept, ops } = await startRig();
    const peer = await accept(0);
    peer.send({ type: 'open', channelId: 1, sessionId: 's1', op: 'port.forward', args: [], env: {} });
    expect(await peer.next('open_failed', m => m.channelId === 1)).toMatchObject({ error: { code: 'not_found' } });
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 2, sessionId: 's1', op: 'port.forward', args: [], env: {} });
    await peer.next('opened', m => m.channelId === 2);
    expect(ops.started[0].req).toMatchObject({ op: 'port.forward', target: { hostId: 'ctr-s1' } });
    // A TCP stream cannot resume: a detach kills the forward instead of keeping it for a reattach.
    peer.send({ type: 'detach', channelId: 2 });
    await waitUntil(() => ops.started[0].handle.localKilled);
  });

  it('answers session.ports for a running session only', async () => {
    const { accept, ops } = await startRig();
    const peer = await accept(0);
    expect(await peer.rpc('p0', 'session.ports', { sessionId: 's1' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    ops.ports = [{ port: 5173, address: '::1', process: 'node vite' }];
    expect(await peer.rpc('p1', 'session.ports', { sessionId: 's1' })).toMatchObject({ ok: true, result: { ports: [{ port: 5173, address: '::1', process: 'node vite' }] } });
    expect(ops.portTargets[0]).toMatchObject({ hostId: 'ctr-s1' });
    expect(await peer.rpc('p2', 'session.ports', { sessionId: '../x' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
  });

  it('answers git.mirrorHas and validates its shas', async () => {
    const { accept, ops } = await startRig();
    const peer = await accept(0);
    const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
    ops.mirror.add(a);
    expect(await peer.rpc('m', 'git.mirrorHas', { repoId: a, shas: [a, b] })).toMatchObject({ ok: true, result: { missing: [b] } });
    expect(await peer.rpc('n', 'git.mirrorHas', { repoId: a, shas: ['--upload-pack=x'] })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
  });

  it('builds an inventory with each session\'s live process count', async () => {
    const { accept, store, daemon } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    store.volumes.set('s1', { ws: 1, home: 2, docker: 3 });
    store.volumes.set('s2', { ws: 4, home: 0, docker: 0 });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    expect(await daemon.inventory()).toEqual({
      type: 'inventory',
      disk: { total: 1000, free: 400 },
      sessions: [
        { sessionId: 's1', hostState: 'running', bytes: { ws: 1, home: 2, docker: 3 }, processes: 1 },
        { sessionId: 's2', hostState: 'absent', bytes: { ws: 4, home: 0, docker: 0 }, processes: 0 },
      ],
      store: { total: 2000, free: 1500, used: 500, reflink: true },
      bases: [],
      system: { storeFile: 5, dockerImages: 4, imageCache: 3, projectHistory: 2, sessionHomes: 1, saves: 0 },
    });
  });

  it('puts the memory of each session\'s VM and of all of them into the inventory', async () => {
    const vm = { since: '2026-12-27T10:00:00.000Z', at: '2026-12-27T11:00:00.000Z', readings: 9, limitBytes: 12, heldBytes: 5, peakHeldBytes: 9, avgHeldBytes: 6 };
    const total = { totalBytes: 97, freeBytes: 60, heldBytes: 5, usedBytes: 5, reservedBytes: 6, limitBytes: 12 };
    const { accept, store, daemon } = await startRig({ memory: { session: (id) => (id === 's1' ? vm : undefined), total: () => total } });
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    for (const id of ['s1', 's2']) store.volumes.set(id, { ws: 1, home: 0, docker: 0 });
    const inventory = await daemon.inventory();
    expect(inventory.memory).toEqual(total);
    expect(inventory.sessions.map((s) => [s.sessionId, s.memory])).toEqual([['s1', vm], ['s2', undefined]]);
  });

  it('gives a client that lost the end of a process its output and exit code after the reconnect', async () => {
    const { accept, backend } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    const { processId } = await peer.next('opened');
    peer.socket.terminate();
    const second = await accept(1);
    expect(await second.next('hello')).toMatchObject({ processes: [{ processId }] });
    backend.handle(processId).stdout.write('{"result":1}\n');
    backend.handle(processId).exit(0);
    await second.next('exit', m => m.channelId === null);

    second.send({ type: 'open', channelId: 9, sessionId: 's1', args: [], env: {}, attachProcessId: processId, resumeFromOffset: 0 });
    expect(await second.next('exit', m => m.channelId === 9)).toMatchObject({ processId, code: 0 });
    expect(second.dataText(9)).toBe('{"result":1}\n');
  });

  it('session.stop answers when a process never ends, and counts it as ended', async () => {
    const { accept, backend, store } = await startRig({ processes: { defaultGraceMs: 10, killWaitMs: 10 } });
    backend.signal = async () => {}; // docker exec hangs on
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    peer.send({ type: 'rpc', id: 's', method: 'session.stop', params: { sessionId: 's1' } });
    expect(await peer.next('exit')).toMatchObject({ channelId: 5, code: null });
    expect(await peer.next('rpc_result', m => m.id === 's')).toMatchObject({ ok: true, result: { stopped: true } });
    expect(store.lifecycle).toEqual(['stop:s1']);
  });

  it('session.usage answers for a stopped session with what was read before the stop', async () => {
    const usage: SessionUsage = { at: '2026-12-25T00:00:00.000Z', folders: [{ part: 'ws', path: 'node_modules', bytes: 9 }] };
    let reads = 0;
    const { accept } = await startRig({ readUsage: async () => (reads++, usage) });
    const peer = await accept(0);
    expect(await peer.rpc('u0', 'session.usage', { sessionId: 's1' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    await peer.rpc('s', 'session.stop', { sessionId: 's1' });
    expect(await peer.rpc('u1', 'session.usage', { sessionId: 's1' })).toMatchObject({ ok: true, result: usage });
    expect(reads).toBe(1);
  });
});

describe('daemon rev 4: bases', () => {
  it('base.snapshot refuses while a process lives, then snapshots and reports; base.delete frees it', async () => {
    const { accept, store, changes } = await startRig();
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    store.volumes.set('s1', { ws: 10, home: 5, docker: 100 });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    expect(await peer.rpc('a', 'base.snapshot', { sessionId: 's1', baseId: 'b-1' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    await peer.rpc('s', 'session.stop', { sessionId: 's1' });
    const before = changes();
    expect(await peer.rpc('b', 'base.snapshot', { sessionId: 's1', baseId: 'b-1' })).toMatchObject({ ok: true, result: { bytes: 110 } });
    expect(changes()).toBeGreaterThan(before);
    expect(await peer.rpc('d', 'base.snapshot', { sessionId: 's1', baseId: '../b' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await peer.rpc('e', 'base.delete', { baseId: 'b-1' })).toMatchObject({ ok: true, result: { freedBytes: 110 } });
    expect(await peer.rpc('f', 'base.delete', { baseId: '' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(store.lifecycle).toEqual(['stop:s1', 'snapshot:s1:b-1', 'deleteBase:b-1']);
  });

  it('session.create reports the base it cloned from', async () => {
    const { accept, store } = await startRig();
    const peer = await accept(0);
    const create = store.create.bind(store);
    store.create = async (params) => ({ ...(await create(params)), freshWorkspace: true, fromBase: params.fromBase });
    expect(await peer.rpc('c', 'session.create', { sessionId: 's1', fromBase: 'b-1', setup: {} })).toMatchObject({ ok: true, result: { fromBase: 'b-1', freshWorkspace: true } });
  });

  it('a prebuild gets ten minutes for its skill dependencies, or what the control server\'s limit for the call leaves', async () => {
    const { daemon, ops, store } = await startRig();
    let elapsed = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
    cleanups.push(() => void vi.restoreAllMocks());
    const config = { storeId: 'desk', commit: 'a'.repeat(40) };
    const create = store.create.bind(store);
    for (const [minutes, seconds] of [[1, 600], [20, 300], [40, 0]]) {
      store.create = async (params) => ((elapsed += minutes * 60_000), create(params));
      const count = ops.prebuilt.length;
      daemon.handleMessage({ type: 'rpc', id: `c${minutes}`, method: 'session.create', params: { sessionId: `pb-${minutes}`, config } });
      await vi.waitFor(() => expect(ops.prebuilt).toHaveLength(count + 1));
      const { installSeconds, ...rest } = ops.prebuilt.at(-1)!;
      expect(rest).toMatchObject({ target: { hostId: `ctr-pb-${minutes}` }, config });
      expect(installSeconds).toBeGreaterThan(seconds - 5);
      expect(installSeconds).toBeLessThanOrEqual(seconds);
    }
  });

  it('session.create returns the phase timings of the call and the Features its dev container lacks', async () => {
    const { accept, store } = await startRig();
    const peer = await accept(0);
    const create = store.create.bind(store);
    store.create = async (params) => ({
      ...(await create(params)), timings: { host_start: 900, setup: 4000, 'setup.devcontainer_up': 3500 },
      featuresMissing: ['ghcr.io/x/node@sha256:1'], featuresFailed: './install.sh: not found',
    });
    expect(await peer.rpc('c', 'session.create', { sessionId: 's1' })).toMatchObject({
      ok: true,
      result: { timings: { host_start: 900, setup: 4000, 'setup.devcontainer_up': 3500 }, featuresMissing: ['ghcr.io/x/node@sha256:1'], featuresFailed: './install.sh: not found' },
    });
  });
});

describe('status file for the updater', () => {
  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nim-status-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const readStatus = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as DaemonStatus;

  it('reports connection, running processes and in-flight RPCs of the live daemon, with no temp file left behind', async () => {
    const { accept, daemon, processes, control, store } = await startRig();
    const dir = tempDir();
    const path = join(dir, 'run', 'status.json');
    const status = new StatusFile({
      path,
      version: '0.2.0',
      pid: 4242,
      state: () => ({ connected: control.connected, runningProcesses: processes.list().length, activeRpcs: daemon.activeRpcs }),
    });
    status.write();
    expect(readStatus(path)).toMatchObject({ version: '0.2.0', pid: 4242, connected: false, runningProcesses: 0, activeRpcs: 0 });

    const peer = await accept(0);
    await peer.next('hello');
    status.write();
    expect(readStatus(path)).toMatchObject({ connected: true, runningProcesses: 0 });

    // A session.create that has not finished keeps the runner busy.
    let release!: () => void;
    const create = store.create.bind(store);
    store.create = async params => {
      await new Promise<void>(resolve => (release = resolve));
      return create(params);
    };
    peer.send({ type: 'rpc', id: 'c', method: 'session.create', params: { sessionId: 's1' } });
    await waitUntil(() => daemon.activeRpcs === 1);
    status.write();
    expect(readStatus(path).activeRpcs).toBe(1);
    release();
    await peer.next('rpc_result', m => m.id === 'c');
    expect(daemon.activeRpcs).toBe(0);

    peer.send({ type: 'open', channelId: 7, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    status.write();
    expect(readStatus(path)).toMatchObject({ connected: true, runningProcesses: 1, activeRpcs: 0 });
    expect(readdirSync(join(dir, 'run'))).toEqual(['status.json']);
  });

  it('rewrites the file on its interval with a fresh updatedAt', async () => {
    const path = join(tempDir(), 'status.json');
    let tick = 0;
    const status = new StatusFile({
      path,
      version: 'dev',
      intervalMs: 10,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
      state: () => ({ connected: false, runningProcesses: 0, activeRpcs: 0 }),
    });
    status.start();
    cleanups.push(() => status.stop());
    const first = readStatus(path).updatedAt;
    await waitUntil(() => readStatus(path).updatedAt !== first);
    expect(Date.parse(readStatus(path).updatedAt)).toBeGreaterThan(Date.parse(first));
  });

  it('never throws when the file cannot be written, and warns once per failure streak', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'not-a-dir'), 'x');
    const warnings: string[] = [];
    const logger: Logger = { ...noopLogger, warn: (msg: string) => void warnings.push(msg) };
    const status = new StatusFile({
      path: join(dir, 'not-a-dir', 'status.json'),
      version: 'dev',
      state: () => ({ connected: false, runningProcesses: 0, activeRpcs: 0 }),
      logger,
    });
    expect(() => {
      status.write();
      status.write();
    }).not.toThrow();
    expect(warnings).toHaveLength(1);
  });

  it('takes the version from the bundle VERSION file, and dev without one', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'VERSION'), '0.3.1\n');
    expect(readReleaseVersion(join(dir, 'VERSION'))).toBe('0.3.1');
    expect(readReleaseVersion(join(dir, 'missing'))).toBe('dev');
  });
});

describe('the runner\'s updater', () => {
  /** An updater whose systemctl answers `result`; the calls note whether the request to not wait was there by then. */
  function updaterRig(result = { code: 0 as number | null, stderr: '' }) {
    const dir = join(mkdtempSync(join(tmpdir(), 'nim-updater-')), 'update');
    cleanups.push(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
    const calls: { argv: string[]; force: boolean }[] = [];
    const updater = new Updater({ dir, run: async (cmd, args) => (calls.push({ argv: [cmd, ...args], force: existsSync(join(dir, 'force')) }), { stdout: '', ...result }) });
    return { dir, calls, updater };
  }

  it('runner.update starts it, with the request to not wait in place first, also while a turn runs', async () => {
    const { updater, calls } = updaterRig();
    const { accept } = await startRig({ updater });
    const peer = await accept(0);
    await peer.rpc('c', 'session.create', { sessionId: 's1' });
    peer.send({ type: 'open', channelId: 5, sessionId: 's1', args: [], env: {} });
    await peer.next('opened');
    expect(await peer.rpc('u1', 'runner.update', {})).toMatchObject({ ok: true, result: { started: true } });
    expect(await peer.rpc('u2', 'runner.update', { force: true })).toMatchObject({ ok: true, result: { started: true } });
    const argv = ['systemctl', 'start', '--no-block', 'nimbalyst-runner-update.service'];
    expect(calls).toEqual([{ argv, force: false }, { argv, force: true }]);
  });

  it('runner.update says so on a runner without one, and leaves no request behind', async () => {
    const { updater, dir } = updaterRig({ code: 5, stderr: 'Failed to start x.service: Unit x.service not found.\n' });
    const { accept } = await startRig({ updater });
    const peer = await accept(0);
    expect(await peer.rpc('u', 'runner.update', { force: true })).toMatchObject({ ok: false, error: { code: 'bad_request', message: expect.stringMatching(/cannot update itself.*not found/) } });
    expect(readdirSync(dir)).toEqual([]);
    const { accept: acceptBare } = await startRig();
    expect(await (await acceptBare(0)).rpc('u', 'runner.update', {})).toMatchObject({ ok: false, error: { code: 'bad_request', message: expect.stringMatching(/no updater/) } });
  });

  it('is reported with every inventory as it last described itself, and left out when that cannot be read', async () => {
    const { updater, dir } = updaterRig();
    const { daemon } = await startRig({ updater });
    expect((await daemon.inventory()).update).toBeUndefined();
    mkdirSync(dir);
    const status = { state: 'waiting', message: 'Version 0.9.0 is ready.', at: '2026-12-25T00:00:00Z', version: '0.9.0' };
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ ...status, extra: 1 }));
    expect((await daemon.inventory()).update).toEqual(status);
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ ...status, version: 9 }));
    expect((await daemon.inventory()).update).toEqual({ state: status.state, message: status.message, at: status.at });
    for (const text of ['{"state":', 'null', JSON.stringify({ ...status, state: 'dancing' }), JSON.stringify({ ...status, message: undefined })]) {
      writeFileSync(join(dir, 'status.json'), text);
      expect((await daemon.inventory()).update, text).toBeUndefined();
    }
  });
});

describe('DockerOps.readDevcontainerConfig', () => {
  const sha = (c: string) => c.repeat(40);
  const repo = { repoId: sha('a'), baseSha: sha('b'), branch: 'runner/s' };

  it('reads the mirror read-only without network, passing the repo spec as script arguments', async () => {
    const calls: string[][] = [];
    const outputs = ['{ "hostRequirements": { "cpus": 4 } }\n', '', ''];
    const ops = new DockerOps({ run: async (_cmd, args) => (calls.push(args), { code: 0, stdout: outputs.shift()!, stderr: '' }), helperImage: async () => 'host:x', ...dataDirs() });
    expect(await ops.readDevcontainerConfig({ ...repo, checkpointSha: sha('c') })).toBe('{ "hostRequirements": { "cpus": 4 } }\n');
    expect(calls[0]).toEqual(expect.arrayContaining(['--network', 'none', '--mount', 'type=volume,src=nim-mirrors,dst=/mirrors,readonly']));
    expect(calls[0].slice(calls[0].indexOf(DEVCONTAINER_CONFIG_SCRIPT) + 1)).toEqual(['sh', sha('a'), 'runner/s', sha('b'), sha('c')]);
    // No config at that commit.
    expect(await ops.readDevcontainerConfig(repo)).toBeNull();
    expect(calls[1].slice(-4)).toEqual([sha('a'), 'runner/s', sha('b'), '']);
  });

  it('throws when the helper fails or the spec is malformed, without running anything for a bad spec', async () => {
    let runs = 0;
    const ops = new DockerOps({ run: async () => (runs++, { code: 3, stdout: '', stderr: 'the mirror lacks bbbb' }), helperImage: async () => 'host:x', ...dataDirs() });
    await expect(ops.readDevcontainerConfig(repo)).rejects.toThrow(/exit 3\): the mirror lacks bbbb/);
    await expect(ops.readDevcontainerConfig({ ...repo, checkpointSha: '--upload-pack=x' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(runs).toBe(1);
  });
});

describe('DockerOps repo.fetch', () => {
  it('takes only a GitHub repository, full commit ids and branch refs, and runs nothing for anything else', () => {
    let runs = 0;
    const ops = new DockerOps({ run: async () => (runs++, { code: 0, stdout: '', stderr: '' }), helperImage: async () => 'host:x', ...dataDirs() });
    const good = { repoId: 'a'.repeat(40), url: 'https://github.com/acme/widget.git', shas: ['b'.repeat(40)] };
    for (const bad of [
      { url: 'https://github.com.evil.test/acme/widget.git' }, { url: 'https://token@github.com/acme/widget.git' }, { url: 'ext::sh -c id' }, { url: undefined },
      { shas: [] }, { shas: ['main'] }, { shas: ['--upload-pack=x'] },
      { tips: [{ ref: 'refs/tags/v1', sha: 'b'.repeat(40) }] }, { tips: [{ ref: 'refs/heads/../../x', sha: 'b'.repeat(40) }] }, { tips: [{ ref: 'refs/heads/x', sha: 'x' }] },
    ]) {
      expect(() => ops.start({ op: 'repo.fetch', sessionId: 's1', target: null, opArgs: { ...good, ...bad } as never }), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'bad_request' }));
    }
    expect(runs).toBe(0);
  });
});

describe.skipIf(process.platform === 'win32')('DockerOps config.apply', () => {
  /**
   * A docker that accepts anything: the store's helper prints something for the config's
   * tar and the import step's `docker exec` succeeds at once. The hook check and the
   * installs go through the fake runner below.
   */
  function anyDocker(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nim-docker-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\ncat >/dev/null\nif [ "$1" = run ]; then echo tar; fi\n', { mode: 0o755 });
    return join(dir, 'docker');
  }
  const opArgs = { storeId: 'desktop-1', commit: 'c'.repeat(40) };

  it('runs one import per session at a time: a retried import waits for the running one', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let firstList = true;
    const run: CommandRunner = async (_cmd, args) => {
      const listing = args.includes(SKILL_DEPS_LIST_SCRIPT);
      calls.push(listing ? 'list' : 'other');
      // The first import's install step is still running.
      if (listing && firstList) {
        firstList = false;
        await held;
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const ops = new DockerOps({ run, docker: anyDocker(), helperImage: async () => 'host:x', ...dataDirs() });
    const target = { hostId: 'host-1', containerId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project' };
    const start = () => {
      const handle = ops.start({ op: 'config.apply', sessionId: 's1', opArgs, target });
      handle.stdout.resume();
      handle.stderr.resume();
      return handle.closed;
    };
    const first = start();
    await waitUntil(() => calls.includes('list'));
    const before = calls.length;
    const second = start();
    let secondDone = false;
    void second.then(() => { secondDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Nothing of the second import ran while the first one's install held the session.
    expect(calls).toHaveLength(before);
    expect(secondDone).toBe(false);
    release();
    expect(await first).toEqual({ code: 0, signal: null });
    expect(await second).toEqual({ code: 0, signal: null });
    expect(calls.length).toBeGreaterThan(before);
    expect(calls.filter((c) => c === 'list')).toHaveLength(2);
  });

  it('fails with its own exit code when the session VM stopped during the installs, not when an install only failed', async () => {
    const importWith = async (...inspects: { code: number; stdout: string; stderr: string }[]) => {
      const run: CommandRunner = async (_cmd, args) => {
        if (args[0] === 'inspect') return inspects.length > 1 ? inspects.shift()! : inspects[0];
        if (args.includes(SKILL_DEPS_LIST_SCRIPT)) return { code: 0, stdout: `L\t${'a'.repeat(64)}\t-\tskills/s/package-lock.json\n`, stderr: '' };
        // A `docker exec` cut off by its container's end.
        if (args.some((a) => a.includes('NIMDEP_COUNT'))) return { code: 255, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      };
      const ops = new DockerOps({ run, docker: anyDocker(), helperImage: async () => 'host:x', ...dataDirs() });
      const target = { hostId: 'host-1', containerId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project' };
      const handle = ops.start({ op: 'config.apply', sessionId: 's1', opArgs, target });
      let stdout = '';
      handle.stdout.on('data', (chunk) => { stdout += String(chunk); });
      handle.stderr.resume();
      return { code: (await handle.closed).code, stdout };
    };
    expect(await importWith({ code: 0, stdout: 'false\n', stderr: '' })).toEqual({ code: SESSION_STOPPED_EXIT, stdout: `${CONFIG_STORED_LINE}\n` });
    expect((await importWith({ code: 1, stdout: '', stderr: 'Error: No such object: host-1' })).code).toBe(SESSION_STOPPED_EXIT);
    // Docker may notice the VM's end only after the exec in it returned.
    expect((await importWith({ code: 0, stdout: 'true\n', stderr: '' }, { code: 0, stdout: 'false\n', stderr: '' })).code).toBe(SESSION_STOPPED_EXIT);
    const alive = await importWith({ code: 0, stdout: 'true\n', stderr: '' });
    expect(alive.code).toBe(0);
    expect(JSON.parse(alive.stdout.slice(CONFIG_STORED_LINE.length)).skillDeps.error).toMatch(/^1 folder\(s\) were not installed/);
  });
});

describe('the Docker Hub cache (RegistryCache)', () => {
  const digest = (c: string) => c.repeat(64);
  /** A registry:2 blob tree in a temp dir; each blob's data file aged `ageS` seconds. */
  function blobTree(blobs: { d: string; bytes: number; ageS: number }[]): string {
    const root = mkdtempSync(join(tmpdir(), 'nim-blobs-'));
    dirs.push(root);
    for (const b of blobs) {
      const dir = join(root, b.d.slice(0, 2), b.d);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'data'), Buffer.alloc(b.bytes));
      const t = Date.now() / 1000 - b.ageS;
      utimesSync(join(dir, 'data'), t, t);
    }
    return root;
  }
  /** Docker for the cache: the helper's node script runs here, on `root` instead of the volume. */
  function fakeDocker(root: string, opts: { mirror?: 'running' | 'missing'; stopFails?: boolean } = {}) {
    const calls: string[] = [];
    const run: CommandRunner = async (_cmd, args, o) => {
      calls.push(args[0]);
      if (args[0] === 'inspect') return opts.mirror === 'missing' ? { code: 1, stdout: '', stderr: 'No such object' } : { code: 0, stdout: 'true\n', stderr: '' };
      if (args[0] === 'stop' && opts.stopFails) return { code: 1, stdout: '', stderr: 'cannot stop' };
      if (args[0] !== 'run') return { code: 0, stdout: '', stderr: '' };
      expect(args).toEqual(expect.arrayContaining(['--network', 'none', '--entrypoint', 'node']));
      calls[calls.length - 1] = args.some((a) => a.endsWith(',readonly')) ? 'list' : 'delete';
      const r = spawnSync(process.execPath, ['-e', args[args.indexOf('-e') + 1], root], { input: o?.input ?? '', encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    };
    return { run, calls };
  }
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('measures the blobs and, over the cap, deletes the oldest with the mirror stopped, then starts it again', async () => {
    const root = blobTree([{ d: digest('a'), bytes: 1000, ageS: 300 }, { d: digest('b'), bytes: 1000, ageS: 200 }, { d: digest('c'), bytes: 1000, ageS: 100 }]);
    const docker = fakeDocker(root);
    const logs: string[] = [];
    const cache = new RegistryCache({ run: docker.run, helperImage: async () => 'host:x', capBytes: 2500, diskPath: '/', diskTotals: async () => ({ total: 1e9, free: 5e8 }), logger: { ...noopLogger, info: (m: string) => logs.push(m) } as Logger });
    const events: unknown[] = [];
    cache.onEvicted((e) => events.push(e));
    await cache.check();
    expect(docker.calls).toEqual(['inspect', 'list', 'stop', 'delete', 'start']);
    expect(existsSync(join(root, 'aa', digest('a')))).toBe(false);
    expect(existsSync(join(root, 'bb', digest('b'))) && existsSync(join(root, 'cc', digest('c')))).toBe(true);
    expect(events).toEqual([{ reason: 'over_cap', bytes: 1000, blobs: 1 }]);
    expect(cache.state).toEqual({ bytes: 2000, blobs: 2 });
    expect(logs.at(-1)).toBe('registry cache: evicted 1 blobs, 1000 bytes freed (over_cap)');
    // Under the cap now: measured, nothing stopped or deleted.
    docker.calls.length = 0;
    await cache.check();
    expect(docker.calls).toEqual(['inspect', 'list']);
  });

  it('gives space back when the docker disk is under 10% free, and does nothing without the mirror container', async () => {
    const blobs = [3, 1, 2].map((age) => ({ digest: digest(String(age)), bytes: 3000, mtimeMs: age }));
    expect(planEviction(blobs, { capBytes: 1e9, disk: { total: 100_000, free: 5_000 } })).toEqual({ reason: 'low_disk', evict: [blobs[1], blobs[2]] });
    expect(planEviction(blobs, { capBytes: 1e9, disk: { total: 100_000, free: 20_000 } })).toEqual({ reason: null, evict: [] });
    expect(planEviction(blobs, { capBytes: 0, disk: null }).evict).toHaveLength(3);
    const docker = fakeDocker(blobTree([]), { mirror: 'missing' });
    const cache = new RegistryCache({ run: docker.run, helperImage: async () => 'host:x', capBytes: 1, diskPath: '/' });
    await cache.check();
    expect(docker.calls).toEqual(['inspect']);
    expect(cache.state).toBeNull();
  });

  it('deletes nothing when the mirror cannot be stopped', async () => {
    const root = blobTree([{ d: digest('a'), bytes: 10, ageS: 1 }]);
    const docker = fakeDocker(root, { stopFails: true });
    const cache = new RegistryCache({ run: docker.run, helperImage: async () => 'host:x', capBytes: 1, diskPath: '/', diskTotals: async () => ({ total: 100, free: 50 }) });
    await cache.check();
    expect(docker.calls).toEqual(['inspect', 'list', 'stop']);
    expect(existsSync(join(root, 'aa', digest('a'), 'data'))).toBe(true);
  });

  it('exports the cache size as gauges and evictions as counters, labelled by runner only', async () => {
    const registry = new MetricsRegistry();
    const root = blobTree([{ d: digest('a'), bytes: 1200, ageS: 200 }, { d: digest('b'), bytes: 3000, ageS: 100 }]);
    const cache = new RegistryCache({ run: fakeDocker(root).run, helperImage: async () => 'host:x', capBytes: 4000, diskPath: '/', diskTotals: async () => ({ total: 1e9, free: 5e8 }) });
    registerRegistryCacheMetrics(registry, cache, () => 'r1');
    expect(registry.collect()).toEqual([]);
    await cache.check();
    const points = Object.fromEntries(registry.collect().map((m) => {
      const p = ((m.gauge ?? m.sum) as { dataPoints: { asInt: string; attributes: { key: string; value: { stringValue: string } }[] }[] }).dataPoints[0];
      expect(p.attributes).toEqual([{ key: 'runner', value: { stringValue: 'r1' } }]);
      return [m.name, p.asInt];
    }));
    expect(points).toEqual({
      nimbalyst_runner_registry_cache_bytes: '3000',
      nimbalyst_runner_registry_cache_blobs: '1',
      nimbalyst_runner_registry_cache_evicted_bytes_total: '1200',
      nimbalyst_runner_registry_cache_evicted_blobs_total: '1',
    });
  });
});
