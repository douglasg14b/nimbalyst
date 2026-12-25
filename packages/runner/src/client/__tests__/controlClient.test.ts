// @vitest-environment node
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, STREAM_STDERR, STREAM_STDOUT } from '../../protocol/messages.ts';
import { ControlClient, STDIN_FRAME_BYTES } from '../controlClient.ts';
import { ControlClientError, RunnerProcessError } from '../errors.ts';
import { FakeControl, type FakeConnection } from './fakeControl.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const control = await FakeControl.start();
  const client = new ControlClient({ reconnectMinMs: 10, reconnectMaxMs: 40 });
  cleanups.push(() => control.stop(), () => client.close());
  const connected = client.connect(control.url, 'good-token');
  const conn = await control.nextConnection();
  await connected;
  return { control, client, conn };
}

async function openSpawned(client: ControlClient, conn: FakeConnection, channelId = 1, processId = 'proc-1') {
  const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', args: ['--print'], env: { A: '1' }, cwd: '/w' });
  const open = await conn.take('open');
  conn.opened(open, channelId, processId);
  await once(proc, 'opened');
  return { proc, open };
}

function readUntil(stream: Readable, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`stream never contained ${JSON.stringify(text)}; saw ${JSON.stringify(seen)}`)), 2000);
    stream.on('data', (chunk: Buffer) => {
      seen += chunk.toString();
      if (seen.includes(text)) {
        clearTimeout(timer);
        resolve(seen);
      }
    });
  });
}

describe('ControlClient connection and RPC', () => {
  it('appends /v1/connect, sends the bearer token, and refuses a bad token on first connect', async () => {
    const { conn, control } = await setup();
    expect(conn.authorization).toBe('Bearer good-token');

    const bad = new ControlClient({ reconnectMinMs: 10 });
    cleanups.push(() => bad.close());
    await expect(bad.connect(control.url, 'wrong')).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('correlates concurrent RPC replies by id and turns error replies into ControlClientError', async () => {
    const { client, conn } = await setup();
    const listP = client.rpc('runner-1', 'session.list', {});
    const killP = client.rpc('runner-1', 'process.kill', { processId: 'nope' });
    const runnersP = client.listRunners();
    const list = await conn.take('rpc');
    const kill = await conn.take('rpc');
    const runners = await conn.take('list_runners');
    expect([list.method, kill.method]).toEqual(['session.list', 'process.kill']);
    // Answer out of order.
    conn.send({ type: 'rpc_result', id: kill.id, ok: false, error: { code: 'not_found', message: 'no process nope' } });
    conn.send({ type: 'runners', id: runners.id, runners: [{ runnerId: 'runner-1', name: 'one', online: true, lastSeenAt: 'now' }] });
    conn.send({ type: 'rpc_result', id: list.id, ok: true, result: [{ sessionId: 's' }] });

    await expect(listP).resolves.toEqual([{ sessionId: 's' }]);
    const error = await killP.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlClientError);
    expect(error).toMatchObject({ code: 'not_found', message: 'no process nope' });
    expect((await runnersP).map((b) => b.runnerId)).toEqual(['runner-1']);
  });

  it('rejects an in-flight RPC with disconnected, reconnects, and sends an RPC issued while down after the reconnect', async () => {
    const { client, conn, control } = await setup();
    const inflight = client.rpc('runner-1', 'session.list', {});
    await conn.take('rpc');
    conn.drop();
    await expect(inflight).rejects.toMatchObject({ code: 'disconnected' });

    const later = client.rpc('runner-1', 'session.get', { sessionId: 'x' });
    const conn2 = await control.nextConnection();
    const request = await conn2.take('rpc');
    expect(request.params).toEqual({ sessionId: 'x' });
    conn2.send({ type: 'rpc_result', id: request.id, ok: true, result: null });
    await expect(later).resolves.toBeNull();
  });

  it('refuses a control server of another version, naming what to update, also when it changes under a live client', async () => {
    const control = await FakeControl.start();
    cleanups.push(() => control.stop());
    control.protocolVersion = PROTOCOL_VERSION - 1;
    await expect(new ControlClient().connect(control.url, 'good-token')).rejects.toMatchObject({ code: 'incompatible', message: expect.stringMatching(/Redeploy the control server/) });
    control.protocolVersion = PROTOCOL_VERSION + 1;
    await expect(new ControlClient().connect(control.url, 'good-token')).rejects.toMatchObject({ code: 'incompatible', message: expect.stringMatching(/Update Nimbalyst/) });

    const { client, conn, control: live } = await setup();
    const waiting = client.listRunners();
    await conn.take('list_runners');
    live.protocolVersion = PROTOCOL_VERSION - 1;
    conn.drop();
    await expect(waiting).rejects.toMatchObject({ code: 'disconnected' });
    await expect(client.listRunners()).rejects.toMatchObject({ code: 'incompatible' });
    // Redeployed: the same client works again.
    live.protocolVersion = PROTOCOL_VERSION;
    await once(client, 'connected');
    const answered = client.listRunners();
    for (let next = await live.nextConnection(); ; next = await live.nextConnection()) {
      if (await next.roundTrip().then(() => true, () => false)) break;
    }
    await expect(answered).resolves.toEqual([]);
  }, 20_000);

  it('keeps a link on which any frame arrives, and says what a silent one still carried when it hangs up', async () => {
    const control = await FakeControl.start();
    const client = new ControlClient({ reconnectMinMs: 10, pingIntervalMs: 20, pongTimeoutMs: 150 });
    cleanups.push(() => control.stop(), () => client.close());
    const connected = client.connect(control.url, 'good-token');
    const conn = await control.nextConnection();
    await connected;
    const reasons: unknown[] = [];
    client.on('disconnected', (reason) => reasons.push(reason));
    // Pings from the server alone, no answers to ours: still a live link.
    conn.ws.pause();
    const pings = setInterval(() => conn.ws.ping(), 20);
    await new Promise((resolve) => setTimeout(resolve, 400));
    clearInterval(pings);
    expect(reasons).toEqual([]);
    await expect.poll(() => reasons).toEqual([expect.stringMatching(/^no answer for \d+ s: 0 frames and 0 bytes arrived, \d+ bytes were waiting to be sent$/)]);
  });
});

describe('RunnerProcess channel', () => {
  it('queues stdin written before opened, then carries stdin, stdout and stderr bytes on the channel', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', args: ['--a', 'b c'], env: { K: 'v' }, cwd: '/w' });
    proc.stdin.write('early\n');
    const open = await conn.take('open');
    expect(open).toMatchObject({ runnerId: 'runner-1', sessionId: 'sess-1', args: ['--a', 'b c'], env: { K: 'v' }, cwd: '/w' });
    expect(open.attachProcessId).toBeUndefined();
    conn.opened(open, 9, 'proc-9');

    expect((await conn.takeData(9)).payload.toString()).toBe('early\n');
    proc.stdin.write('{"type":"user"}\n');
    expect((await conn.takeData(9)).payload.toString()).toBe('{"type":"user"}\n');
    expect(proc.processId).toBe('proc-9');

    const out = readUntil(proc.stdout, '{"type":"result"}\n');
    const err = readUntil(proc.stderr, 'warn');
    conn.sendData(9, STREAM_STDOUT, '{"type":"result"}\n');
    conn.sendData(9, STREAM_STDERR, 'warn');
    expect(await out).toBe('{"type":"result"}\n');
    await err;
  });

  it('sends eof when stdin ends, and on exit sets the codes, flushes a held partial line, ends stdout and emits exit', async () => {
    const { client, conn } = await setup();
    const { proc } = await openSpawned(client, conn, 3);
    proc.stdin.end();
    expect(await conn.take('eof')).toEqual({ type: 'eof', channelId: 3 });

    let out = '';
    proc.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const ended = once(proc.stdout, 'end');
    const exited = once(proc, 'exit');
    conn.sendData(3, STREAM_STDOUT, '{"done":true}\nunterminated');
    conn.send({ type: 'exit', channelId: 3, processId: 'proc-1', code: 0, signal: null });
    expect(await exited).toEqual([0, null]);
    await ended;
    expect(out).toBe('{"done":true}\nunterminated');
    expect(proc.exitCode).toBe(0);
    expect(proc.signalCode).toBeNull();
  });

  it('reattaches after a socket drop: no eof, reopen with attachProcessId, replay and queued stdin on the new channel', async () => {
    const { client, conn, control } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    const detached = once(proc, 'detached');
    conn.drop();
    expect(await detached).toEqual([{ reason: 'disconnected' }]);

    proc.stdin.write('while-down-1\n');
    proc.stdin.write('while-down-2\n');
    const conn2 = await control.nextConnection();
    const reopen = await conn2.take('open');
    expect(reopen.attachProcessId).toBe('proc-1');
    expect(reopen.env).toEqual({}); // credentials are not re-sent on attach

    const reattached = once(proc, 'reattached');
    const replay = readUntil(proc.stdout, 'replayed-line\n');
    conn2.opened(reopen, 2, 'proc-1', { replayedBytes: 14 });
    conn2.sendData(2, STREAM_STDOUT, 'replayed-line\n'); // same tick as opened: must not be dropped
    expect(await reattached).toEqual([{ processId: 'proc-1', replayedBytes: 14, replayFromOffset: 0, gap: false }]);
    await replay;
    expect((await conn2.takeData(2)).payload.toString()).toBe('while-down-1\n');
    expect((await conn2.takeData(2)).payload.toString()).toBe('while-down-2\n');

    const sync = client.listRunners();
    await conn2.roundTrip();
    await sync;
    expect([...conn.sent('eof'), ...conn2.sent('eof')]).toEqual([]);

    proc.stdin.end();
    expect(await conn2.take('eof')).toEqual({ type: 'eof', channelId: 2 });
  });

  it('defers eof for stdin ended while detached and sends it once, on the reattached channel', async () => {
    const { client, conn, control } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    const detached = once(proc, 'detached');
    conn.drop();
    await detached;
    proc.stdin.write('last\n');
    proc.stdin.end();

    const conn2 = await control.nextConnection();
    const reopen = await conn2.take('open');
    conn2.opened(reopen, 2, 'proc-1');
    expect((await conn2.takeData(2)).payload.toString()).toBe('last\n');
    expect(await conn2.take('eof')).toEqual({ type: 'eof', channelId: 2 });
    const sync = client.listRunners();
    await conn2.roundTrip();
    await sync;
    expect([...conn.sent('eof'), ...conn2.sent('eof')]).toHaveLength(1);
  });

  it('on detached runner_offline waits for the runner to come back, ignores the stale channel, then reattaches', async () => {
    const { client, conn } = await setup();
    const { proc } = await openSpawned(client, conn, 5, 'proc-5');
    conn.send({ type: 'detached', channelId: 5, processId: 'proc-5', reason: 'runner_offline' });
    await once(proc, 'detached');
    conn.sendData(5, STREAM_STDOUT, 'stale\n');
    conn.send({ type: 'runner_status', runner: { runnerId: 'other-runner', name: 'x', online: true, lastSeenAt: 'now' } });

    let seen = '';
    proc.stdout.on('data', (chunk: Buffer) => (seen += chunk.toString()));
    conn.send({ type: 'runner_status', runner: { runnerId: 'runner-1', name: 'one', online: true, lastSeenAt: 'now' } });
    const reopen = await conn.take('open');
    expect(conn.sent('open').filter((o) => o.attachProcessId)).toHaveLength(1);
    expect(reopen.attachProcessId).toBe('proc-5');
    conn.opened(reopen, 6, 'proc-5');
    await once(proc, 'reattached');
    conn.sendData(6, STREAM_STDOUT, 'fresh\n');
    await readUntil(proc.stdout, 'fresh\n');
    expect(seen).toBe('fresh\n');
  });

  it('on detached replaced errors, ends stdout, and never sends eof or kill for the process it no longer owns', async () => {
    const { client, conn } = await setup();
    const { proc } = await openSpawned(client, conn, 4, 'proc-4');
    const errored = once(proc, 'error');
    const ended = once(proc.stdout, 'end');
    proc.stdout.resume();
    conn.send({ type: 'detached', channelId: 4, processId: 'proc-4', reason: 'replaced' });
    const [error] = await errored;
    expect(error).toBeInstanceOf(RunnerProcessError);
    expect(error).toMatchObject({ code: 'replaced' });
    await ended;

    expect(proc.kill('SIGTERM')).toBe(false);
    proc.stdin.end();
    await once(proc.stdin, 'finish');
    const sync = client.listRunners();
    await conn.roundTrip();
    await sync;
    expect(conn.sent('eof')).toEqual([]);
    expect(conn.sent('rpc')).toEqual([]);
    expect(proc.killed).toBe(false);
  });

  it('kill() marks killed at once and sends process.kill, mapping non-SIGKILL signals to SIGTERM; a kill before opened waits for the process id', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', args: [], env: {} });
    expect(proc.kill('SIGINT')).toBe(true);
    expect(proc.killed).toBe(true);
    const open = await conn.take('open');
    conn.opened(open, 1, 'proc-k');
    const first = await conn.take('rpc');
    expect(first).toMatchObject({ runnerId: 'runner-1', method: 'process.kill', params: { processId: 'proc-k', signal: 'SIGTERM' } });

    proc.kill('SIGKILL');
    const second = await conn.take('rpc');
    expect(second.params).toEqual({ processId: 'proc-k', signal: 'SIGKILL' });
  });

  it('fails a spawn whose open was in flight when the socket dropped, and does not resend it', async () => {
    const { client, conn, control } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', args: [], env: {} });
    await conn.take('open');
    const errored = once(proc, 'error');
    conn.drop();
    expect((await errored)[0]).toMatchObject({ code: 'spawn_interrupted' });

    const conn2 = await control.nextConnection();
    const sync = client.listRunners();
    await conn2.roundTrip();
    await sync;
    expect(conn2.sent('open')).toEqual([]);
  });

  it('fails with process_gone when the reattach finds no process', async () => {
    const { client, conn } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    conn.send({ type: 'detached', channelId: 1, processId: 'proc-1', reason: 'requested' });
    const reopen = await conn.take('open');
    expect(reopen.attachProcessId).toBe('proc-1');
    const errored = once(proc, 'error');
    conn.send({ type: 'open_failed', id: reopen.id, error: { code: 'not_found', message: 'no such process' } });
    expect((await errored)[0]).toMatchObject({ code: 'process_gone' });
  });

  it('gets the rest of the output and the exit of a process that ended while it was away', async () => {
    const { client, conn, control } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    let out = '';
    proc.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    conn.sendData(1, STREAM_STDOUT, '{"a":1}\n{"b":');
    await expect.poll(() => out).toBe('{"a":1}\n');
    proc.stdin.write('never read\n');
    conn.drop();

    const conn2 = await control.nextConnection();
    const reopen = await conn2.take('open');
    expect(reopen).toMatchObject({ attachProcessId: 'proc-1', resumeFromOffset: 13 });
    const [exited, ended] = [once(proc, 'exit'), once(proc.stdout, 'end')];
    // All three at once: nothing may be lost between them.
    conn2.opened(reopen, 2, 'proc-1', { replayedBytes: 3 });
    conn2.sendData(2, STREAM_STDOUT, '2}\n');
    conn2.send({ type: 'exit', channelId: 2, processId: 'proc-1', code: 0, signal: null });
    expect(await exited).toEqual([0, null]);
    await ended;
    expect(out).toBe('{"a":1}\n{"b":2}\n');
  });
});

describe('stdout offsets and line gating (protocol rev 2)', () => {
  /** Records every chunk the SDK would read, so a test can check that none ends mid-line. */
  function recordChunks(proc: { stdout: Readable }): string[] {
    const chunks: string[] = [];
    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
    return chunks;
  }

  async function dropAndTakeReopen(conn: FakeConnection, control: FakeControl) {
    conn.drop();
    const next = await control.nextConnection();
    return { conn2: next, reopen: await next.take('open') };
  }

  it('resumes exactly from the bytes received, so a line split by a drop reaches the SDK intact', async () => {
    const { client, conn, control } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    const chunks = recordChunks(proc);
    const firstHalf = '{"a":"é"}\n{"b":"ü'; // multi-byte: offsets are bytes, not characters
    conn.sendData(1, STREAM_STDOUT, firstHalf);
    await readUntil(proc.stdout, '{"a":"é"}\n');

    const { conn2, reopen } = await dropAndTakeReopen(conn, control);
    expect(reopen.resumeFromOffset).toBe(Buffer.byteLength(firstHalf));
    expect(reopen.resumeFromOffset).toBe(proc.stdoutBytesReceived);
    const reattached = once(proc, 'reattached');
    const rest = readUntil(proc.stdout, '"}\n');
    conn2.opened(reopen, 2, 'proc-1', { replayedBytes: 3 }); // exact: replayFromOffset = requested offset
    conn2.sendData(2, STREAM_STDOUT, '"}\n');
    expect((await reattached)[0]).toMatchObject({ replayFromOffset: Buffer.byteLength(firstHalf), gap: false });
    await rest;

    expect(chunks.join('')).toBe('{"a":"é"}\n{"b":"ü"}\n');
    expect(chunks.every((c) => c.endsWith('\n'))).toBe(true);
    expect(proc.stdoutBytesReceived).toBe(Buffer.byteLength('{"a":"é"}\n{"b":"ü"}\n'));
  });

  it('on a gap drops the held partial line, emits gap, and rebases the offset to the replay start', async () => {
    const { client, conn, control } = await setup();
    const { proc } = await openSpawned(client, conn, 1, 'proc-1');
    const chunks = recordChunks(proc);
    conn.sendData(1, STREAM_STDOUT, '{"a":1}\n{"b":');
    await readUntil(proc.stdout, '{"a":1}\n');

    const { conn2, reopen } = await dropAndTakeReopen(conn, control);
    expect(reopen.resumeFromOffset).toBe(13);
    const gap = once(proc, 'gap');
    const replayed = readUntil(proc.stdout, '{"c":3}\n');
    conn2.opened(reopen, 2, 'proc-1', { replayFromOffset: 100, replayedBytes: 8, gap: true });
    expect(await gap).toEqual([{ replayFromOffset: 100, expectedOffset: 13 }]);
    conn2.sendData(2, STREAM_STDOUT, '{"c":3}\n');
    await replayed;
    expect(chunks.join('')).toBe('{"a":1}\n{"c":3}\n');
    expect(chunks.every((c) => c.endsWith('\n'))).toBe(true);

    const again = await dropAndTakeReopen(conn2, control);
    expect(again.reopen.resumeFromOffset).toBe(108);
  });
});

describe('protocol rev 3 client additions', () => {
  it('controlRpc sends control_rpc and resolves or rejects from rpc_result', async () => {
    const { client, conn } = await setup();
    const ok = client.controlRpc('state.sessions', { state: 'stopped' });
    const bad = client.controlRpc('session.ensure', { sessionId: 's', runnerId: 'r' });
    const first = await conn.take('control_rpc');
    const second = await conn.take('control_rpc');
    expect(first).toMatchObject({ method: 'state.sessions', params: { state: 'stopped' } });
    conn.send({ type: 'rpc_result', id: second.id, ok: false, error: { code: 'runner_full', message: 'over budget' } });
    conn.send({ type: 'rpc_result', id: first.id, ok: true, result: [] });
    await expect(ok).resolves.toEqual([]);
    await expect(bad).rejects.toMatchObject({ code: 'runner_full', message: 'over budget' });
  });

  it('opens an op channel with op and opArgs but no args or env, and passes binary stdout through without line gating', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'save.fetch', opArgs: { saveId: 'abc', offset: 7 }, args: ['ignored'], env: { SECRET: 'x' } });
    const open = await conn.take('open');
    expect(open).toMatchObject({ op: 'save.fetch', opArgs: { saveId: 'abc', offset: 7 }, args: [], env: {} });
    conn.opened(open, 4, 'op-4');
    await once(proc, 'opened');
    const chunks: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    conn.sendData(4, STREAM_STDOUT, 'PACK\x00no newline yet');
    const exited = once(proc, 'exit');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(Buffer.concat(chunks).toString()).toBe('PACK\x00no newline yet'); // delivered before any newline arrived
    conn.send({ type: 'exit', channelId: 4, processId: 'op-4', code: 0, signal: null });
    expect(await exited).toEqual([0, null]);
  });

  it('splits a large stdin write into frames of at most STDIN_FRAME_BYTES, in order', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'blob.put', opArgs: { blobId: 'b' } });
    conn.opened(await conn.take('open'), 6, 'op-6');
    await once(proc, 'opened');
    const big = Buffer.alloc(STDIN_FRAME_BYTES * 2 + 10);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    proc.stdin.write(big);
    const frames = [await conn.takeData(6), await conn.takeData(6), await conn.takeData(6)];
    expect(frames.map((f) => f.payload.length)).toEqual([STDIN_FRAME_BYTES, STDIN_FRAME_BYTES, 10]);
    expect(Buffer.concat(frames.map((f) => f.payload)).equals(big)).toBe(true);
  });

  it('holds a stdin write until the socket has sent most of it, so pings are not stuck behind a whole upload', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'blob.put', opArgs: { blobId: 'b' } });
    conn.opened(await conn.take('open'), 6, 'op-6');
    await once(proc, 'opened');
    conn.ws.pause(); // a slow uplink: the server stops reading, the client's send buffer fills
    cleanups.push(async () => conn.ws.resume());
    const big = Buffer.alloc(STDIN_FRAME_BYTES * 32);
    let acked = false;
    proc.stdin.write(big, () => (acked = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(acked).toBe(false);

    conn.ws.resume();
    let received = 0;
    while (received < big.length) received += (await conn.takeData(6)).payload.length;
    await expect.poll(() => acked).toBe(true);
  });

  it('ends a transfer that resumes by offset when its channel drops, with all output that arrived, and leaves opening it again to the caller', async () => {
    const { client, conn, control } = await setup();
    const fetch = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'save.fetch', opArgs: { saveId: 'a', offset: 0 } });
    conn.opened(await conn.take('open'), 1, 'op-1');
    await once(fetch, 'opened');
    conn.sendData(1, STREAM_STDOUT, 'the first part');
    await expect.poll(() => fetch.stdoutBytesReceived).toBe(14);
    const offline = once(fetch, 'error');
    conn.send({ type: 'detached', channelId: 1, processId: 'op-1', reason: 'runner_offline' });
    const [error] = await offline;
    expect(error).toBeInstanceOf(RunnerProcessError);
    expect(error).toMatchObject({ code: 'interrupted' });
    expect(await text(fetch.stdout)).toBe('the first part');

    const put = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'blob.put', opArgs: { blobId: 'b' } });
    conn.opened(await conn.take('open'), 2, 'op-2');
    await once(put, 'opened');
    const dropped = once(put, 'error');
    conn.drop();
    expect((await dropped)[0]).toMatchObject({ code: 'interrupted' });
    const conn2 = await control.nextConnection();
    const sync = client.listRunners();
    await conn2.roundTrip();
    await sync;
    expect(conn2.controls.all.map((m) => m.type)).toEqual(['list_runners']); // no reattach and no kill
  });

  it('keeps an op that reads an uploaded file waiting through runner_offline, so the runner coming back settles it', async () => {
    const { client, conn } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'git.push', opArgs: { repoId: 'r', blobId: 'b' } });
    conn.opened(await conn.take('open'), 1, 'op-1');
    await once(proc, 'opened');
    const errors: unknown[] = [];
    proc.on('error', (error) => errors.push(error));
    conn.send({ type: 'detached', channelId: 1, processId: 'op-1', reason: 'runner_offline' });
    expect(await once(proc, 'detached')).toEqual([{ reason: 'runner_offline' }]);
    conn.send({ type: 'runner_status', runner: { runnerId: 'runner-1', name: 'one', online: true, lastSeenAt: 'now' } });
    expect((await conn.take('open')).attachProcessId).toBe('op-1');
    expect(errors).toEqual([]);
  });

  it('lets one controlRpc wait longer than requestTimeoutMs', async () => {
    const control = await FakeControl.start();
    const client = new ControlClient({ requestTimeoutMs: 30 });
    cleanups.push(() => control.stop(), () => client.close());
    const connected = client.connect(control.url, 'good-token');
    const conn = await control.nextConnection();
    await connected;
    const quick = client.controlRpc('state.runners', {});
    const patient = client.controlRpc('session.ensure', { sessionId: 's', runnerId: 'r' }, { timeoutMs: 2000 });
    await expect(quick).rejects.toMatchObject({ code: 'timeout' });
    await conn.take('control_rpc');
    const ensure = await conn.take('control_rpc');
    conn.send({ type: 'rpc_result', id: ensure.id, ok: true, result: { rebuilt: false } });
    await expect(patient).resolves.toEqual({ rebuilt: false });
  });

  it('fails an op with output_gap when a reattach lost part of its stdout', async () => {
    const { client, conn, control } = await setup();
    const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 'sess-1', op: 'config.apply' });
    conn.opened(await conn.take('open'), 1, 'op-1');
    await once(proc, 'opened');
    conn.sendData(1, STREAM_STDOUT, 'a report ');
    await readUntil(proc.stdout, 'a report ');
    conn.drop();
    const conn2 = await control.nextConnection();
    const reopen = await conn2.take('open');
    expect(reopen).toMatchObject({ attachProcessId: 'op-1', resumeFromOffset: 9 });
    expect(reopen.op).toBeUndefined();
    const failed = once(proc, 'error');
    conn2.opened(reopen, 2, 'op-1', { replayFromOffset: 500, replayedBytes: 10, gap: true });
    const [error] = await failed;
    expect(error).toBeInstanceOf(RunnerProcessError);
    expect(error).toMatchObject({ code: 'output_gap' });
  });
});
