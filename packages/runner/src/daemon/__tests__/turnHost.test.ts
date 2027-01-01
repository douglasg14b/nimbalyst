// @vitest-environment node
// The daemon's side of the turn host, with a puppet as the host: it sends the daemon
// what a desktop's channel tells it to, and reports there what the daemon sends it. The
// real host is tested in packages/runner-host.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { DaemonToHost, HostToDaemon } from '../../protocol/hostIpc.ts';
import { JsonLines } from '../../protocol/host.ts';
import type { RunnerToControl } from '../../protocol/messages.ts';
import { RunnerDaemon } from '../daemon.ts';
import type { ExecHandle } from '../exec.ts';
import { ProcessManager } from '../processManager.ts';
import { TurnHost } from '../turnHost.ts';
import { SessionSaver } from '../sessionSaver.ts';
import { SaveFiles } from '../transfer/saveFiles.ts';
import { FakeBackend, FakeStore, flush, waitUntil } from './fakes.ts';

const PUPPET = `
let client;
const text = (m) => JSON.stringify(m.data ? { ...m, data: Buffer.from(m.data).toString() } : m);
process.on('message', (m) => {
  if (m.type === 'client.open') { client = m.clientId; return; }
  if (m.type === 'client.data') { for (const line of Buffer.from(m.data).toString().split('\\n').filter(Boolean)) { if (line === '"die"') process.exit(3); process.send(JSON.parse(line)); } return; }
  if (client) process.send({ type: 'client.data', clientId: client, data: Buffer.from(text(m) + '\\n') });
  if (m.type === 'stop') process.send({ type: 'stopped' });
  if (m.type === 'exit') process.exit(0);
});
process.send({ type: 'ready' });
`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'nim-host-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'puppet.cjs');
  writeFileSync(file, PUPPET);
  const sent: RunnerToControl[] = [];
  const send = (msg: RunnerToControl): void => void sent.push(msg);
  const backend = new FakeBackend();
  const store = new FakeStore();
  const processes = new ProcessManager({ backend, sink: { send, sendData: () => {} }, replayBufferBytes: 1024, detachedTtlMs: 60_000 });
  const saves = new SaveFiles({ dir: join(dir, 'saves') });
  saves.init();
  const saver = new SessionSaver({ run: async () => ({ code: 0, stdout: '', stderr: '' }), files: saves, store, hasClaude: (id) => processes.hasClaude(id), send });
  const host = new TurnHost({ file, env: {}, processes, sessions: () => daemon.hosted, restartMs: 10 });
  const daemon: RunnerDaemon = new RunnerDaemon({ store, processes, saver, saves, send, host, name: 'r', daemonVersion: '1' });
  host.start();
  cleanups.push(() => host.exit());
  await store.create({ sessionId: 's1' });

  /** A desktop's channel to the puppet. */
  const connect = async () => {
    let handle: ExecHandle | undefined;
    await waitUntil(() => {
      try {
        return Boolean(handle ??= host.openClient());
      } catch {
        return false; // not ready yet
      }
    });
    const heard: DaemonToHost[] = [];
    const lines = new JsonLines<DaemonToHost>();
    handle!.stdout.on('data', (chunk: Buffer) => heard.push(...lines.push(chunk)));
    return {
      handle: handle!, heard,
      tell: (msg: HostToDaemon | 'die') => void handle!.stdin.write(`${JSON.stringify(msg)}\n`),
      reply: async (id: string) => {
        await waitUntil(() => heard.some((m) => m.type === 'reply' && m.id === id));
        return heard.find((m) => m.type === 'reply' && m.id === id);
      },
    };
  };
  const puppet = await connect();
  const start = (processId: string) => puppet.tell({ type: 'process.start', id: `start-${processId}`, processId, sessionId: 's1', args: ['-p'], env: {} });
  return { backend, store, processes, saver, daemon, sent, puppet, connect, start };
}

describe('a session the host drives', () => {
  it('has its Claude started by the host only, as a turn the runner counts', async () => {
    const { backend, daemon, sent, puppet, start } = await setup();
    start('early');
    expect(await puppet.reply('start-early')).toMatchObject({ ok: false, error: { code: 'bad_request' } });

    puppet.tell({ type: 'session.claim', id: 'c', sessionId: 's1' });
    expect(await puppet.reply('c')).toMatchObject({ ok: true });
    daemon.handleMessage({ type: 'open', channelId: 1, sessionId: 's1', args: [], env: {}, turn: 1, have: [] });
    expect(sent.at(-1)).toMatchObject({ type: 'open_failed', channelId: 1 });

    start('p1');
    expect(await puppet.reply('start-p1')).toMatchObject({ ok: true });
    expect(sent.at(-1)).toEqual({ type: 'turn', sessionId: 's1', turn: 1, state: 'started' });
    puppet.tell({ type: 'process.stdin', processId: 'p1', data: Buffer.from('in').toString() as unknown as Uint8Array });
    await waitUntil(() => backend.handle('p1').stdinText === 'in');
    backend.handle('p1').stdout.write('out');
    backend.handle('p1').exit(0);
    await waitUntil(() => puppet.heard.some((m) => m.type === 'process.exit'));
    expect(puppet.heard.slice(-2)).toMatchObject([{ type: 'process.stdout', data: 'out' }, { type: 'process.exit', processId: 'p1', code: 0 }]);
    expect(sent.at(-1)).toEqual({ type: 'turn', sessionId: 's1', turn: 1, state: 'ended' });

    start('p2');
    await puppet.reply('start-p2');
    expect(sent.at(-1)).toMatchObject({ turn: 2, state: 'started' });
  });

  it('keeps its Claude and its output when the control server connection is lost', async () => {
    const { backend, processes, daemon, puppet, start } = await setup();
    puppet.tell({ type: 'session.claim', id: 'c', sessionId: 's1' });
    start('p1');
    await puppet.reply('start-p1');

    daemon.handleDisconnect();
    backend.handle('p1').stdout.write('still here');
    await waitUntil(() => puppet.heard.some((m) => m.type === 'process.stdout'));
    expect(processes.list()).toMatchObject([{ processId: 'p1', attached: true }]);
    expect(processes.leftovers()).toEqual([]);
    expect(backend.signals).toEqual([]);
  });

  it('has its Claude ended when the host dies, and the next host can start another', async () => {
    const { backend, processes, puppet, connect, start } = await setup();
    puppet.tell({ type: 'session.claim', id: 'c', sessionId: 's1' });
    start('p1');
    await puppet.reply('start-p1');

    puppet.tell('die');
    await puppet.handle.closed;
    await waitUntil(() => processes.list().length === 0);
    expect(backend.signals[0]).toEqual({ processId: 'p1', signal: 'SIGTERM' });

    const next = await connect();
    next.tell({ type: 'process.start', id: 's', processId: 'p2', sessionId: 's1', args: [], env: {} });
    expect(await next.reply('s')).toMatchObject({ ok: true });
  });

  it('has a stopped VM started by the control server, and an idle one kept for the turn that is about to start', async () => {
    const { store, daemon, sent, puppet, start } = await setup();
    puppet.tell({ type: 'session.claim', id: 'c', sessionId: 's1' });
    await puppet.reply('c');
    const ensure = (id: string) => puppet.tell({ type: 'session.ensure', id, sessionId: 's1', waitingSince: '2026-12-29T00:00:00.000Z' });
    const asked = () => sent.filter((m) => m.type === 'ensure');
    const stop = async (id: string) => {
      daemon.handleMessage({ type: 'rpc', id, method: 'session.stop', params: { sessionId: 's1' } });
      await waitUntil(() => sent.some((m) => m.type === 'rpc_result' && m.id === id));
      return sent.find((m) => m.type === 'rpc_result' && m.id === id);
    };

    ensure('up');
    expect(await puppet.reply('up')).toMatchObject({ ok: true });
    expect(asked()).toEqual([]);
    expect(await stop('r1')).toMatchObject({ ok: false });
    puppet.tell({ type: 'session.cancelEnsure', sessionId: 's1' });
    ensure('again');
    await puppet.reply('again');
    start('p1');
    await puppet.reply('start-p1');
    expect(await stop('r2')).toMatchObject({ ok: true });

    await store.stop('s1');
    ensure('down');
    await waitUntil(() => asked().length === 1);
    expect(asked()[0]).toMatchObject({ sessionId: 's1', waitingSince: '2026-12-29T00:00:00.000Z' });
    daemon.handleMessage({ type: 'ensured', id: (asked()[0] as { id: string }).id, error: { code: 'queued', message: 'later' } });
    expect(await puppet.reply('down')).toMatchObject({ ok: false, error: { code: 'queued' } });

    // The connection goes while it is asked.
    ensure('lost');
    await waitUntil(() => asked().length === 2);
    daemon.handleDisconnect();
    expect(await puppet.reply('lost')).toMatchObject({ ok: false, error: { code: 'runner_offline' } });
  });

  it('is told before its turns are ended when the daemon stops', async () => {
    const { daemon, puppet, start } = await setup();
    puppet.tell({ type: 'session.claim', id: 'c', sessionId: 's1' });
    start('p1');
    await puppet.reply('start-p1');

    await daemon.stop();
    await flush();
    expect(puppet.heard.map((m) => m.type).filter((type) => type === 'stop' || type === 'process.exit')).toEqual(['stop', 'process.exit']);
  });
});
