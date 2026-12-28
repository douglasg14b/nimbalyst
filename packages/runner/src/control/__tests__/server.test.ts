// @vitest-environment node
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { get as httpsGet } from 'node:https';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, type RawData } from 'ws';
import { decodeDataFrame, encodeDataFrame } from '../../protocol/frames.ts';
import { PROTOCOL_VERSION, STREAM_STDIN, STREAM_STDOUT } from '../../protocol/messages.ts';
import { releaseUploads, updateRunner } from '../cli.ts';
import { startControlServer, type ControlServerConfig, type ControlServerHandle } from '../server.ts';

const CLIENT_TOKEN = 'client-token';
const CLIENT_TOKEN_2 = 'client-token-2';
const RUNNER_TOKEN = 'runner-token';

type Item = { kind: 'json'; msg: any } | { kind: 'binary'; buf: Buffer };

/** A real WebSocket peer that queues everything it receives, in order. */
class Peer {
  readonly ws: WebSocket;
  private readonly items: Item[] = [];
  private waiter: (() => void) | null = null;
  readonly closed: Promise<void>;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
      this.items.push(isBinary ? { kind: 'binary', buf } : { kind: 'json', msg: JSON.parse(buf.toString('utf8')) });
      this.waiter?.();
    });
    this.closed = new Promise((resolve) => ws.on('close', () => resolve()));
  }

  static async connect(port: number, token: string, options: { autoPong?: boolean } = {}): Promise<Peer> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers: { authorization: `Bearer ${token}` }, ...options });
    const peer = new Peer(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return peer;
  }

  /** The next item received, strictly in order. */
  async next(timeoutMs = 2000): Promise<Item> {
    const deadline = Date.now() + timeoutMs;
    while (this.items.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timed out waiting for a message');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.waiter = null;
    }
    return this.items.shift()!;
  }

  async json(type: string): Promise<any> {
    const item = await this.next();
    if (item.kind !== 'json') throw new Error(`expected ${type}, got a binary frame`);
    expect(item.msg.type).toBe(type);
    return item.msg;
  }

  async binary(): Promise<Buffer> {
    const item = await this.next();
    if (item.kind !== 'binary') throw new Error(`expected a binary frame, got ${JSON.stringify(item.msg)}`);
    return item.buf;
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  sendBinary(buf: Buffer): void {
    this.ws.send(buf, { binary: true });
  }

  async close(): Promise<void> {
    this.ws.close();
    await this.closed;
  }
}

let control: ControlServerHandle | null = null;
const peers: Peer[] = [];

async function setup(overrides: Partial<ControlServerConfig> = {}): Promise<number> {
  control = await startControlServer({
    clientTokens: [CLIENT_TOKEN, CLIENT_TOKEN_2],
    runnerTokens: { [RUNNER_TOKEN]: { runnerId: 'runner-1' } },
    ...overrides,
  });
  return control.port;
}

async function client(port: number, token = CLIENT_TOKEN, options: { autoPong?: boolean } = {}): Promise<Peer> {
  const peer = await Peer.connect(port, token, options);
  peers.push(peer);
  await peer.json('welcome');
  return peer;
}

/** A runner that has said hello; every listed client has consumed the resulting runner_status. */
async function runner(port: number, watchers: Peer[] = [], options: { autoPong?: boolean } = {}): Promise<Peer> {
  const peer = await Peer.connect(port, RUNNER_TOKEN, options);
  peers.push(peer);
  await peer.json('welcome');
  peer.send({ type: 'hello', name: 'Runner One', protocolVersion: PROTOCOL_VERSION, daemonVersion: '0.0.1', processes: [] });
  for (const watcher of watchers) expect((await watcher.json('runner_status')).runner.online).toBe(true);
  return peer;
}

/** Opens a channel from `c` and answers it from `b`; returns the channel id. */
async function openChannel(c: Peer, b: Peer, id: string, processId: string, attachProcessId?: string): Promise<number> {
  c.send({ type: 'open', id, runnerId: 'runner-1', sessionId: 's1', args: ['-p'], env: {}, ...(attachProcessId ? { attachProcessId } : {}) });
  const open = await b.json('open');
  b.send({ type: 'opened', channelId: open.channelId, processId, replayFromOffset: 0, replayedBytes: 0, gap: false });
  return open.channelId;
}

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.ws.terminate();
  await control?.close();
  control = null;
});

describe('control server connections', () => {
  it('serves health and authenticated WebSockets over TLS when given a certificate', async () => {
    // Test-only self-signed pair, as the image's entrypoint makes for CONTROL_TLS_SELF_SIGNED=1.
    const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
    const port = await setup({ tls: { cert: fixture('test-tls-cert.pem'), key: fixture('test-tls-key.pem') } });

    const health = await new Promise<string>((resolve, reject) => {
      httpsGet(`https://127.0.0.1:${port}/healthz`, { rejectUnauthorized: false }, (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(body));
      }).on('error', reject);
    });
    expect(health).toBe('ok');

    const ws = new WebSocket(`wss://127.0.0.1:${port}/v1/connect`, { headers: { authorization: `Bearer ${CLIENT_TOKEN}` }, rejectUnauthorized: false });
    const peer = new Peer(ws);
    peers.push(peer);
    expect((await peer.json('welcome')).role).toBe('client');

    // Plain ws on the TLS port does not get in.
    const plain = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers: { authorization: `Bearer ${CLIENT_TOKEN}` } });
    await expect(new Promise((resolve, reject) => { plain.once('open', resolve); plain.once('error', reject); })).rejects.toThrow();
    plain.terminate();
  });

  it('rejects a bad or missing token with 401 before the upgrade', async () => {
    const port = await setup();
    for (const headers of [{ authorization: 'Bearer nope' }, {}]) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers });
      ws.on('error', () => {}); // terminate() during the handshake reports an abort
      const status = await new Promise<number>((resolve) => ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)));
      expect(status).toBe(401);
      ws.terminate();
    }
  });

  it('survives an unauthenticated upgrade with an unparseable path', async () => {
    const port = await setup();
    const status = await new Promise<number>((resolve) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path: '//',
        headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('error', () => resolve(-1));
      req.end();
    });
    expect(status).toBe(404);
    await client(port);
  });

  it('greets each role by token, and a runner with its fixed runnerId', async () => {
    const port = await setup();
    const c = await Peer.connect(port, CLIENT_TOKEN);
    peers.push(c);
    expect(await c.json('welcome')).toMatchObject({ role: 'client', protocolVersion: PROTOCOL_VERSION });
    const b = await Peer.connect(port, RUNNER_TOKEN);
    peers.push(b);
    expect(await b.json('welcome')).toMatchObject({ role: 'runner', runnerId: 'runner-1' });
  });

  it('registers a runner on hello, lists it, and reports it offline when it drops', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await Peer.connect(port, RUNNER_TOKEN);
    peers.push(b);
    await b.json('welcome');
    b.send({ type: 'hello', name: 'Runner One', daemonVersion: '1.2.3', capacity: { cpus: 4 }, processes: [] });
    expect((await c.json('runner_status')).runner).toMatchObject({ runnerId: 'runner-1', name: 'Runner One', online: true, daemonVersion: '1.2.3', capacity: { cpus: 4 } });

    c.send({ type: 'list_runners', id: 'l1' });
    const listed = await c.json('runners');
    expect(listed.id).toBe('l1');
    expect(listed.runners).toEqual([expect.objectContaining({ runnerId: 'runner-1', online: true })]);

    await b.close();
    const offline = (await c.json('runner_status')).runner;
    expect(offline).toMatchObject({ runnerId: 'runner-1', online: false });
    expect(Number.isNaN(Date.parse(offline.lastSeenAt))).toBe(false);
    c.send({ type: 'list_runners', id: 'l2' });
    expect((await c.json('runners')).runners).toEqual([expect.objectContaining({ runnerId: 'runner-1', online: false })]);
  });

  it('keeps a reconnected runner online when its replaced connection closes', async () => {
    const port = await setup();
    const c = await client(port);
    const first = await runner(port, [c]);
    const second = await runner(port, []);
    await first.closed;
    // Old connection torn down (offline), then the new hello (online).
    expect((await c.json('runner_status')).runner.online).toBe(false);
    expect((await c.json('runner_status')).runner.online).toBe(true);
    c.send({ type: 'list_runners', id: 'l' });
    expect((await c.json('runners')).runners[0].online).toBe(true);
    c.send({ type: 'rpc', id: 'r', runnerId: 'runner-1', method: 'session.list', params: {} });
    expect((await second.json('rpc')).method).toBe('session.list');
  });

  it('drops a peer that stops answering pings', async () => {
    const port = await setup({ pingIntervalMs: 30, deadPeerMs: 400 });
    const c = await client(port);
    const b = await runner(port, [c], { autoPong: false });
    await b.closed;
    expect((await c.json('runner_status')).runner.online).toBe(false);
    // The client answers pings, so it is still connected.
    c.send({ type: 'list_runners', id: 'still-here' });
    expect((await c.json('runners')).id).toBe('still-here');
  });

  it('keeps a peer that streams frames but whose pongs are stuck behind them, and still drops a silent one', async () => {
    const port = await setup({ pingIntervalMs: 30, deadPeerMs: 300 });
    const streaming = await client(port, CLIENT_TOKEN, { autoPong: false });
    const silent = await client(port, CLIENT_TOKEN_2, { autoPong: false });
    const timer = setInterval(() => streaming.sendBinary(encodeDataFrame(999, STREAM_STDIN, Buffer.from('bundle bytes'))), 40);
    try {
      await silent.closed;
      await new Promise((resolve) => setTimeout(resolve, 400)); // past deadPeerMs again
      streaming.send({ type: 'list_runners', id: 'still-here' });
      expect((await streaming.json('runners')).id).toBe('still-here');
    } finally {
      clearInterval(timer);
    }
  });
});

describe('control server RPCs', () => {
  it('maps ids so two clients using the same id each get their own result', async () => {
    const port = await setup();
    const c1 = await client(port);
    const c2 = await client(port, CLIENT_TOKEN_2);
    const b = await runner(port, [c1, c2]);

    c1.send({ type: 'rpc', id: 'same', runnerId: 'runner-1', method: 'session.get', params: { sessionId: 'a' } });
    const first = await b.json('rpc');
    c2.send({ type: 'rpc', id: 'same', runnerId: 'runner-1', method: 'session.get', params: { sessionId: 'b' } });
    const second = await b.json('rpc');
    expect(first.params).toEqual({ sessionId: 'a' });
    expect(first.id).not.toBe(second.id);

    b.send({ type: 'rpc_result', id: second.id, ok: true, result: 'for-c2' });
    b.send({ type: 'rpc_result', id: first.id, ok: false, error: { code: 'not_found', message: 'no a' } });
    expect(await c2.json('rpc_result')).toEqual({ type: 'rpc_result', id: 'same', ok: true, result: 'for-c2' });
    expect(await c1.json('rpc_result')).toEqual({ type: 'rpc_result', id: 'same', ok: false, error: { code: 'not_found', message: 'no a' } });
  });

  it('times out an unanswered RPC and drops the late result', async () => {
    const port = await setup({ rpcTimeoutMs: 50 });
    const c = await client(port);
    const b = await runner(port, [c]);
    c.send({ type: 'rpc', id: 'slow', runnerId: 'runner-1', method: 'session.list', params: {} });
    const forwarded = await b.json('rpc');
    expect(await c.json('rpc_result')).toMatchObject({ id: 'slow', ok: false, error: { code: 'timeout' } });
    b.send({ type: 'rpc_result', id: forwarded.id, ok: true, result: [] });
    // Sentinel on the same socket: the late result must not arrive before it.
    b.send({ type: 'hello', name: 'Runner One', daemonVersion: '0.0.1', processes: [] });
    await c.json('runner_status');
  });

  it('answers runner_offline at once for an unconnected runner and for RPCs in flight when the runner drops', async () => {
    const port = await setup();
    const c = await client(port);
    c.send({ type: 'rpc', id: 'norunner', runnerId: 'runner-1', method: 'session.list', params: {} });
    expect(await c.json('rpc_result')).toMatchObject({ id: 'norunner', ok: false, error: { code: 'runner_offline' } });

    const b = await runner(port, [c]);
    c.send({ type: 'rpc', id: 'inflight', runnerId: 'runner-1', method: 'session.list', params: {} });
    await b.json('rpc');
    await b.close();
    expect(await c.json('rpc_result')).toMatchObject({ id: 'inflight', ok: false, error: { code: 'runner_offline' } });
    expect((await c.json('runner_status')).runner.online).toBe(false);
  });
});

describe('control server channels', () => {
  it('opens a channel, forwards bytes both ways, forwards eof and routes exit', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await runner(port, [c]);

    c.send({ type: 'open', id: 'o1', runnerId: 'runner-1', sessionId: 's1', args: ['--print'], env: { A: '1' }, cwd: '/w' });
    const open = await b.json('open');
    expect(open).toEqual({ type: 'open', channelId: open.channelId, sessionId: 's1', args: ['--print'], env: { A: '1' }, cwd: '/w' });
    b.send({ type: 'opened', channelId: open.channelId, processId: 'p1', replayFromOffset: 0, replayedBytes: 0, gap: false });
    expect(await c.json('opened')).toEqual({
      type: 'opened',
      id: 'o1',
      channelId: open.channelId,
      processId: 'p1',
      replayFromOffset: 0,
      replayedBytes: 0,
      gap: false,
    });

    c.sendBinary(encodeDataFrame(open.channelId, STREAM_STDIN, Buffer.from('{"in":1}\n')));
    const stdin = decodeDataFrame(await b.binary());
    expect(stdin).toMatchObject({ channelId: open.channelId, stream: STREAM_STDIN });
    expect(stdin?.payload.toString()).toBe('{"in":1}\n');

    // A frame for an unknown channel is dropped; the next frame still arrives.
    b.sendBinary(encodeDataFrame(open.channelId + 1000, STREAM_STDOUT, Buffer.from('lost')));
    b.sendBinary(encodeDataFrame(open.channelId, STREAM_STDOUT, Buffer.from('{"out":1}\n')));
    expect(decodeDataFrame(await c.binary())?.payload.toString()).toBe('{"out":1}\n');

    c.send({ type: 'eof', channelId: open.channelId });
    expect(await b.json('eof')).toEqual({ type: 'eof', channelId: open.channelId });

    b.send({ type: 'exit', channelId: open.channelId, processId: 'p1', code: 0, signal: null });
    expect(await c.json('exit')).toEqual({ type: 'exit', channelId: open.channelId, processId: 'p1', code: 0, signal: null });

    // The channel is gone: stdout for it is dropped, and closing the client sends no detach.
    b.sendBinary(encodeDataFrame(open.channelId, STREAM_STDOUT, Buffer.from('late')));
    b.send({ type: 'hello', name: 'Runner One', daemonVersion: '0.0.1', processes: [] });
    await c.json('runner_status');
    await c.close();
    const c2 = await client(port, CLIENT_TOKEN_2);
    c2.send({ type: 'open', id: 'o2', runnerId: 'runner-1', sessionId: 's1', args: [], env: {} });
    const reopen = await b.json('open');
    expect(reopen.channelId).toBeGreaterThan(open.channelId);
  });

  it('routes open_failed to the opening client by its id', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await runner(port, [c]);
    c.send({ type: 'open', id: 'bad', runnerId: 'runner-1', sessionId: 'missing', args: [], env: {} });
    const open = await b.json('open');
    b.send({ type: 'open_failed', channelId: open.channelId, error: { code: 'not_found', message: 'no session' } });
    expect(await c.json('open_failed')).toEqual({ type: 'open_failed', id: 'bad', error: { code: 'not_found', message: 'no session' } });
  });

  it('does not let one client write into or end another client\'s channel', async () => {
    const port = await setup();
    const owner = await client(port);
    const other = await client(port, CLIENT_TOKEN_2);
    const b = await runner(port, [owner, other]);
    const channelId = await openChannel(owner, b, 'o1', 'p1');
    await owner.json('opened');

    other.sendBinary(encodeDataFrame(channelId, STREAM_STDIN, Buffer.from('intruder')));
    other.send({ type: 'eof', channelId });
    other.send({ type: 'detach', channelId });
    other.send({ type: 'list_runners', id: 'flushed' });
    expect((await other.json('runners')).id).toBe('flushed');
    owner.sendBinary(encodeDataFrame(channelId, STREAM_STDIN, Buffer.from('owner')));
    expect(decodeDataFrame(await b.binary())?.payload.toString()).toBe('owner');
  });

  it('sends detach to the runner for every channel of a client that disconnects', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await runner(port, [c]);
    const first = await openChannel(c, b, 'o1', 'p1');
    await c.json('opened');
    c.send({ type: 'open', id: 'o2', runnerId: 'runner-1', sessionId: 's1', args: [], env: {} });
    const pending = (await b.json('open')).channelId;

    await c.close();
    const detached = [(await b.json('detach')).channelId, (await b.json('detach')).channelId];
    expect(detached.sort()).toEqual([first, pending].sort());
  });

  it('forwards a client detach and confirms it with detached requested', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await runner(port, [c]);
    const channelId = await openChannel(c, b, 'o1', 'p1');
    await c.json('opened');
    c.send({ type: 'detach', channelId });
    expect(await b.json('detach')).toEqual({ type: 'detach', channelId });
    expect(await c.json('detached')).toEqual({ type: 'detached', channelId, processId: 'p1', reason: 'requested' });
  });

  it('tells clients detached runner_offline (or open_failed for a pending open) when the runner drops', async () => {
    const port = await setup();
    const c = await client(port);
    const b = await runner(port, [c]);
    const channelId = await openChannel(c, b, 'o1', 'p1');
    await c.json('opened');
    c.send({ type: 'open', id: 'o2', runnerId: 'runner-1', sessionId: 's1', args: [], env: {} });
    await b.json('open');

    await b.close();
    expect(await c.json('detached')).toEqual({ type: 'detached', channelId, processId: 'p1', reason: 'runner_offline' });
    expect(await c.json('open_failed')).toMatchObject({ id: 'o2', error: { code: 'runner_offline' } });
    expect((await c.json('runner_status')).runner.online).toBe(false);

    // A reconnected runner gets fresh channel ids; the old one is never reused.
    const b2 = await runner(port, [c]);
    const reopened = await openChannel(c, b2, 'o3', 'p1', 'p1');
    expect(reopened).toBeGreaterThan(channelId);
  });

  it('replaces the attached client when another client attaches to the same process', async () => {
    const port = await setup();
    const a = await client(port);
    const bClient = await client(port, CLIENT_TOKEN_2);
    const b = await runner(port, [a, bClient]);
    const oldChannel = await openChannel(a, b, 'oa', 'p1');
    await a.json('opened');

    // Attach with a resume offset; the runner reports an evicted gap.
    bClient.send({ type: 'open', id: 'ob', runnerId: 'runner-1', sessionId: 's1', args: [], env: {}, attachProcessId: 'p1', resumeFromOffset: 1234 });
    const attach = await b.json('open');
    expect(attach).toMatchObject({ attachProcessId: 'p1', resumeFromOffset: 1234 });
    const newChannel: number = attach.channelId;
    b.send({ type: 'opened', channelId: newChannel, processId: 'p1', replayFromOffset: 2048, replayedBytes: 512, gap: true });
    expect(await a.json('detached')).toEqual({ type: 'detached', channelId: oldChannel, processId: 'p1', reason: 'replaced' });
    expect(await bClient.json('opened')).toEqual({
      type: 'opened',
      id: 'ob',
      channelId: newChannel,
      processId: 'p1',
      replayFromOffset: 2048,
      replayedBytes: 512,
      gap: true,
    });

    // Stdout goes to the new client only; the old client's stdin is dropped.
    b.sendBinary(encodeDataFrame(oldChannel, STREAM_STDOUT, Buffer.from('stale')));
    b.sendBinary(encodeDataFrame(newChannel, STREAM_STDOUT, Buffer.from('fresh')));
    expect(decodeDataFrame(await bClient.binary())?.payload.toString()).toBe('fresh');
    a.send({ type: 'list_runners', id: 'nothing-stale' });
    expect((await a.json('runners')).id).toBe('nothing-stale');
    a.sendBinary(encodeDataFrame(oldChannel, STREAM_STDIN, Buffer.from('stale')));
    // The replaced client leaving sends no detach for the process's new channel.
    await a.close();
    bClient.sendBinary(encodeDataFrame(newChannel, STREAM_STDIN, Buffer.from('live')));
    expect(decodeDataFrame(await b.binary())?.payload.toString()).toBe('live');
  });
});

describe('control server rev 3: ops, control_rpc, inventory and state', () => {
  async function getJson(port: number, path: string, token?: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, body: await res.json() };
  }

  it('forwards op and opArgs on open, and refuses an unknown op without involving the runner', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    c.send({ type: 'open', id: 'o1', runnerId: 'runner-1', sessionId: 's1', op: 'save.fetch', opArgs: { saveId: 'abc' }, args: [], env: {} });
    expect(await b.json('open')).toMatchObject({ op: 'save.fetch', opArgs: { saveId: 'abc' }, sessionId: 's1' });
    c.send({ type: 'open', id: 'o2', runnerId: 'runner-1', sessionId: 's1', op: 'rm -rf', args: [], env: {} });
    expect(await c.json('open_failed')).toMatchObject({ id: 'o2', error: { code: 'bad_request' } });
  });

  it('answers session.ensure itself by issuing session.create to the runner', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    c.send({ type: 'control_rpc', id: 'e1', method: 'session.ensure', params: { sessionId: 's1', runnerId: 'runner-1' } });
    const rpc = await b.json('rpc');
    expect(rpc).toMatchObject({ method: 'session.create', params: { sessionId: 's1' } });
    b.send({ type: 'rpc_result', id: rpc.id, ok: true, result: { sessionId: 's1', containerId: 'c', workspaceDir: '/workspaces/s1', state: 'running', processes: [], freshWorkspace: true } });
    const reply = await c.json('rpc_result');
    expect(reply).toMatchObject({ id: 'e1', ok: true, result: { rebuilt: false, record: { state: 'running', runnerId: 'runner-1' } } });
    c.send({ type: 'control_rpc', id: 'e2', method: 'state.events', params: { sessionId: 's1' } });
    expect((await c.json('rpc_result')).result.map((e: any) => e.kind)).toEqual(['session.created']);
  });

  it('records inventory and serves it over HTTP to a client token only', async () => {
    const port = await setup({ tickIntervalMs: 0, defaultBudgetBytes: 1000 });
    const c = await client(port);
    const b = await runner(port, [c]);
    b.send({ type: 'inventory', disk: { total: 10_000, free: 4000 }, sessions: [{ sessionId: 'adopted', hostState: 'stopped', bytes: { ws: 100, home: 20, docker: 300 }, processes: 0 }] });
    c.send({ type: 'control_rpc', id: 'r', method: 'state.runners', params: {} }); // sync point: the inventory was handled
    expect((await c.json('rpc_result')).result[0]).toMatchObject({ runnerId: 'runner-1', online: true, nimBytes: 420, budgetBytes: 1000, disk: { total: 10_000, free: 4000 } });

    expect((await getJson(port, '/v1/state')).status).toBe(401);
    expect((await getJson(port, '/v1/state', RUNNER_TOKEN)).status).toBe(401);
    const state = await getJson(port, '/v1/state', CLIENT_TOKEN);
    expect(state.status).toBe(200);
    expect(state.body.sessions.byState).toEqual({ stopped: 1 });
    const stopped = await getJson(port, '/v1/state/sessions?state=stopped', CLIENT_TOKEN);
    expect(stopped.body.map((s: any) => [s.sessionId, s.bytes])).toEqual([['adopted', { ws: 100, home: 20, docker: 300 }]]);
    const events = await getJson(port, '/v1/state/events?limit=1', CLIENT_TOKEN);
    expect(events.body).toHaveLength(1);
  });

  it('release-uploads ends the input of a stuck upload and leaves a running session alone', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    const process = (sessionId: string) => ({ processId: `p-${sessionId}`, sessionId, attached: false, startedAt: '2026-12-21T19:36:30.000Z' });
    b.send({ type: 'hello', name: 'Runner One', daemonVersion: '0.1.14', processes: [process('up'), process('stuck')] });
    await c.json('runner_status');
    b.send({ type: 'inventory', disk: { total: 10_000, free: 4000 }, sessions: [{ sessionId: 'up', hostState: 'running', bytes: { ws: 1, home: 1, docker: 1 }, processes: 1 }] });
    c.send({ type: 'control_rpc', id: 'r', method: 'state.runners', params: {} }); // sync point: the inventory was handled
    await c.json('rpc_result');

    const state = await getJson(port, '/v1/state', CLIENT_TOKEN);
    const released = releaseUploads(`http://127.0.0.1:${port}`, CLIENT_TOKEN, state.body);
    const open = await b.json('open');
    expect(open).toMatchObject({ sessionId: 'stuck', attachProcessId: 'p-stuck' });
    b.send({ type: 'opened', channelId: open.channelId, processId: 'p-stuck', replayFromOffset: 0, replayedBytes: 0, gap: false });
    expect(await b.json('eof')).toMatchObject({ channelId: open.channelId });
    b.send({ type: 'exit', channelId: open.channelId, processId: 'p-stuck', code: null, signal: 'SIGKILL' });
    expect((await released).split('\n').map((line) => line.replace(/ started.*?Z/, ''))).toEqual([
      'runner-1  session up : left alone, its session is up',
      'runner-1  session stuck : released',
    ]);
  });

  it('persists state across a control server restart when statePath is set', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'nim-control-'));
    try {
      const statePath = join(dir, 'state.sqlite');
      let port = await setup({ tickIntervalMs: 0, statePath });
      const b = await runner(port);
      b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [{ sessionId: 'kept', hostState: 'running', bytes: { ws: 1, home: 1, docker: 1 }, processes: 1 }] });
      const c = await client(port);
      c.send({ type: 'control_rpc', id: 'x', method: 'state.sessions', params: {} });
      expect((await c.json('rpc_result')).result).toHaveLength(1);
      for (const peer of peers.splice(0)) peer.ws.terminate();
      await control!.close();
      port = await setup({ tickIntervalMs: 0, statePath });
      const c2 = await client(port);
      c2.send({ type: 'control_rpc', id: 'y', method: 'state.sessions', params: {} });
      expect((await c2.json('rpc_result')).result.map((s: any) => s.sessionId)).toEqual(['kept']);
      c2.send({ type: 'control_rpc', id: 'z', method: 'state.runners', params: {} });
      expect((await c2.json('rpc_result')).result[0]).toMatchObject({ runnerId: 'runner-1', online: false });
    } finally {
      for (const peer of peers.splice(0)) peer.ws.terminate();
      await control?.close();
      control = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rev 4: routes env.observe to a prebuild on the runner and serves bases and environments', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [], store: { total: 1000, free: 900, used: 100, reflink: true }, bases: [] });
    c.send({ type: 'control_rpc', id: 'sync', method: 'state.runners', params: {} });
    expect((await c.json('rpc_result')).result[0]).toMatchObject({ nimBytes: 100, store: { total: 1000, free: 900, used: 100, reflink: true } });

    const sha = 'a'.repeat(40);
    c.send({ type: 'control_rpc', id: 'o', method: 'env.observe', params: { runnerId: 'runner-1', repoId: sha, envKey: 'default1', commit: sha } });
    const observed = await c.json('rpc_result');
    expect(observed).toMatchObject({ id: 'o', ok: true, result: { base: { state: 'building', envKey: 'default1' } } });
    const baseId = observed.result.base.baseId;
    const answers: Record<string, unknown> = {
      'session.create': { sessionId: `pb-${baseId}`, containerId: 'c', workspaceDir: '/workspaces/project', state: 'running', processes: [] },
      'session.stop': { stopped: true },
      'base.snapshot': { bytes: 1234 },
      'session.purge': { freedBytes: 1 },
    };
    for (const method of ['session.create', 'session.stop', 'base.snapshot', 'session.purge']) {
      const rpc = await b.json('rpc');
      expect(rpc).toMatchObject({ method, params: { sessionId: `pb-${baseId}` } });
      b.send({ type: 'rpc_result', id: rpc.id, ok: true, result: answers[method] });
    }
    c.send({ type: 'control_rpc', id: 'sync2', method: 'state.runners', params: {} }); // the purge reply was handled
    await c.json('rpc_result');
    c.send({ type: 'control_rpc', id: 'bases', method: 'state.bases', params: { runnerId: 'runner-1' } });
    expect((await c.json('rpc_result')).result).toEqual([expect.objectContaining({ baseId, state: 'ready', bytes: 1234 })]);
    c.send({ type: 'control_rpc', id: 'envs', method: 'state.environments', params: {} });
    expect((await c.json('rpc_result')).result).toEqual([expect.objectContaining({ repoId: sha, envKey: 'default1', lastCommit: sha })]);

    const bases = await getJson(port, '/v1/state/bases?runnerId=runner-1', CLIENT_TOKEN);
    expect(bases.body.map((x: any) => [x.baseId, x.state])).toEqual([[baseId, 'ready']]);
    const envs = await getJson(port, '/v1/state/environments', CLIENT_TOKEN);
    expect(envs.body.map((x: any) => x.envKey)).toEqual(['default1']);
    expect((await getJson(port, '/v1/state', CLIENT_TOKEN)).body.bases.byState).toEqual({ ready: 1 });
    expect((await getJson(port, '/v1/state/bases', RUNNER_TOKEN)).status).toBe(401);
  });

  /** session.ensure through a client, answered by the runner peer with `result`. */
  async function ensure(c: Peer, b: Peer, sessionId: string, result: Record<string, unknown> = {}): Promise<void> {
    c.send({ type: 'control_rpc', id: `e-${sessionId}`, method: 'session.ensure', params: { sessionId, runnerId: 'runner-1' } });
    const rpc = await b.json('rpc');
    b.send({ type: 'rpc_result', id: rpc.id, ok: true, result: { sessionId, containerId: 'c', workspaceDir: '/workspaces/project', state: 'running', processes: [], freshWorkspace: true, ...result } });
    expect(await c.json('rpc_result')).toMatchObject({ ok: true });
  }

  /** The control server's record of one session; also a sync point for what the runner sent before. */
  async function sessionRecord(c: Peer, sessionId: string): Promise<any> {
    c.send({ type: 'control_rpc', id: 'rec', method: 'state.sessions', params: {} });
    return (await c.json('rpc_result')).result.find((s: any) => s.sessionId === sessionId);
  }

  it('numbers the turn on an open that starts Claude, not on an attach, and takes it back when the open fails', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    await ensure(c, b, 's1');
    c.send({ type: 'open', id: 'o1', runnerId: 'runner-1', sessionId: 's1', args: ['-p'], env: {} });
    const open = await b.json('open');
    expect(open).toMatchObject({ turn: 1, have: [] });
    b.send({ type: 'opened', channelId: open.channelId,processId: 'p1', replayFromOffset: 0, replayedBytes: 0, gap: false });
    await c.json('opened');
    expect(await sessionRecord(c, 's1')).toMatchObject({ turn: 1, work: 'working' });

    c.send({ type: 'open', id: 'o2', runnerId: 'runner-1', sessionId: 's1', args: [], env: {}, attachProcessId: 'p1' });
    const attach = await b.json('open');
    expect(attach).not.toHaveProperty('turn');
    b.send({ type: 'open_failed', channelId: attach.channelId, error: { code: 'not_found', message: 'gone' } });
    await c.json('open_failed');
    expect(await sessionRecord(c, 's1')).toMatchObject({ turn: 1 });

    c.send({ type: 'open', id: 'o3', runnerId: 'runner-1', sessionId: 's1', args: [], env: {} });
    const second = await b.json('open');
    expect(second.turn).toBe(2);
    b.send({ type: 'open_failed', channelId: second.channelId, error: { code: 'internal', message: 'no' } });
    await c.json('open_failed');
    expect(await sessionRecord(c, 's1')).toMatchObject({ turn: 1 });
  });

  it('takes a save the runner reports, tells the clients, and says so in the record', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    await ensure(c, b, 's1');
    c.send({ type: 'open', id: 'o1', runnerId: 'runner-1', sessionId: 's1', args: [], env: {} });
    const { channelId } = await b.json('open');
    b.send({ type: 'opened', channelId, processId: 'p1', replayFromOffset: 0, replayedBytes: 0, gap: false });
    b.send({ type: 'exit', channelId, processId: 'p1', code: 0, signal: null });
    await c.json('opened');
    await c.json('exit');
    expect(await sessionRecord(c, 's1')).toMatchObject({ work: 'unsaved' });
    const save = { saveId: 'a'.repeat(64), turn: 1, bytes: 10, at: '2026-12-25T10:00:00.000Z' };
    b.send({ type: 'save', sessionId: 's1', turn: 1, save });
    expect((await c.json('session_saved')).session).toMatchObject({ sessionId: 's1', work: 'saved', save });
    expect(await sessionRecord(c, 's1')).toMatchObject({ work: 'saved', savedTurn: 1, save });
  });

  it('accepts a runner of another version but marks it outdated and starts nothing on it, and tells clients when a runner pauses for space', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    const inventory = (pausedForSpace?: boolean) => b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [], ...(pausedForSpace === undefined ? {} : { pausedForSpace }) });
    inventory();
    inventory(true);
    expect((await c.json('runner_status')).runner).toMatchObject({ online: true, pausedForSpace: true });
    inventory(true);
    inventory(false);
    expect((await c.json('runner_status')).runner).toMatchObject({ pausedForSpace: false });

    b.send({ type: 'hello', name: 'Runner One', daemonVersion: '0.0.1', processes: [] });
    expect((await c.json('runner_status')).runner).toMatchObject({ online: true, outdated: true });
    c.send({ type: 'control_rpc', id: 'e', method: 'session.ensure', params: { sessionId: 's1', runnerId: 'runner-1' } });
    expect(await c.json('rpc_result')).toMatchObject({ ok: false, error: { code: 'bad_request', message: expect.stringContaining('updates itself') } });
    b.send({ type: 'hello', name: 'Runner One', protocolVersion: PROTOCOL_VERSION, daemonVersion: '0.0.2', processes: [] });
    expect((await c.json('runner_status')).runner).not.toHaveProperty('outdated');
  });

  it('tells clients that a runner restarts until its next hello, and names a cut-off turn with its save', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    const session = { sessionId: 's1', hostState: 'running', bytes: { ws: 1, home: 1, docker: 1 }, processes: 1 };
    const inventory = (item: object, over: object = {}) => b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [{ ...session, ...item }], ...over });
    inventory({});
    inventory({ interruptedTurn: 1 }, { restarting: true });
    inventory({ interruptedTurn: 1 }, { restarting: true });
    expect((await c.json('runner_status')).runner).toMatchObject({ online: true, restarting: true });
    b.send({ type: 'save', sessionId: 's1', turn: 1, save: { saveId: 'a'.repeat(64), turn: 1, bytes: 10, at: '2026-12-25T10:00:00.000Z' } });
    expect((await c.json('session_saved')).session).toMatchObject({ sessionId: 's1', savedTurn: 1, interruptedTurn: 1 });
    await b.close();
    expect((await c.json('runner_status')).runner).toMatchObject({ online: false, restarting: true });
    await runner(port);
    expect((await c.json('runner_status')).runner).not.toHaveProperty('restarting');
  });

  it('the update command has the runner start its updater, and reports a refusal', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const url = `http://127.0.0.1:${port}`;
    const b = await runner(port);
    const answer = async (updating: Promise<string>, params: object, reply: object): Promise<string> => {
      const rpc = await b.json('rpc');
      expect(rpc).toMatchObject({ method: 'runner.update' });
      expect(rpc.params).toEqual(params);
      b.send({ type: 'rpc_result', id: rpc.id, ...reply });
      return updating;
    };
    expect(await answer(updateRunner(url, CLIENT_TOKEN, 'runner-1', false), {}, { ok: true, result: { started: true } })).toContain('checking for a newer version');
    await expect(answer(updateRunner(url, CLIENT_TOKEN, 'runner-1', true), { force: true }, { ok: false, error: { code: 'bad_request', message: 'unknown method runner.update' } })).rejects.toThrow(/by hand/);
    await expect(updateRunner(url, CLIENT_TOKEN, 'other', false)).rejects.toThrow(/not connected/);
  });

  it('closes while a step on a runner is still going', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    c.send({ type: 'control_rpc', id: 'e1', method: 'session.ensure', params: { sessionId: 's1', runnerId: 'runner-1' } });
    await b.json('rpc');
    await control!.close();
    control = null;
  });

  it('serves the operations record and its summary to a client token, with filters', async () => {
    const port = await setup({ tickIntervalMs: 0 });
    const c = await client(port);
    const b = await runner(port, [c]);
    await ensure(c, b, 's1', { timings: { host_start: 800, setup: 2000 } });
    await ensure(c, b, 's2');

    const all = await getJson(port, '/v1/state/operations', CLIENT_TOKEN);
    expect(all.status).toBe(200);
    expect(all.body.map((o: any) => [o.kind, o.sessionId, o.outcome, o.source])).toEqual([['session.start', 's2', 'ok', 'fresh'], ['session.start', 's1', 'ok', 'fresh']]);
    expect(all.body[1].phases).toMatchObject({ host_start: 800, setup: 2000 });
    expect((await getJson(port, '/v1/state/operations?limit=1', CLIENT_TOKEN)).body).toHaveLength(1);
    expect((await getJson(port, '/v1/state/operations?kind=session.stop', CLIENT_TOKEN)).body).toEqual([]);
    expect((await getJson(port, '/v1/state/operations?outcome=failed&runnerId=runner-1', CLIENT_TOKEN)).body).toEqual([]);
    expect((await getJson(port, '/v1/state/operations?since=1h', CLIENT_TOKEN)).body).toHaveLength(2);
    expect((await getJson(port, `/v1/state/operations?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, CLIENT_TOKEN)).body).toEqual([]);
    expect((await getJson(port, '/v1/state/operations?kind=rm', CLIENT_TOKEN)).status).toBe(400);
    expect((await getJson(port, '/v1/state/operations?since=yesterday', CLIENT_TOKEN)).status).toBe(400);
    expect((await getJson(port, '/v1/state/operations', RUNNER_TOKEN)).status).toBe(401);

    const summary = await getJson(port, '/v1/state/operations/summary?since=24h', CLIENT_TOKEN);
    expect(summary.status).toBe(200);
    expect(summary.body.since).toMatch(/^\d{4}-/);
    expect(summary.body.rows).toEqual([expect.objectContaining({ kind: 'session.start', source: 'fresh', count: 2, ok: 2, failures: 0, refused: 0 })]);
    expect(summary.body.rows[0].p50Ms).toBeTypeOf('number');
  });

  it('exports OTLP metrics to the configured endpoint: well-formed, low-cardinality labels, no session id anywhere', async () => {
    const { checkMetricsPayload, startReceiver } = await import('../../log/__tests__/otlpReceiver.ts');
    const receiver = await startReceiver();
    try {
      const port = await setup({ tickIntervalMs: 0, metrics: { url: receiver.url, authorization: 'Basic c2VjcmV0', resource: { 'service.version': '9.9.9', 'host.name': 'coolify' } } });
      const c = await client(port);
      const b = await runner(port, [c]);
      b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [], store: { total: 1000, free: 900, used: 100, reflink: true }, bases: [] });
      await ensure(c, b, 'secret-session-42', { timings: { host_start: 800, setup: 2000, 'setup.devcontainer_up': 1500, unknown_phase: 5 } });
      const GIB = 1024 ** 3;
      const memory = { since: '2026-12-27T10:00:00.000Z', at: '2026-12-27T11:00:00.000Z', readings: 9, limitBytes: 12 * GIB, heldBytes: GIB, peakHeldBytes: 9 * GIB, avgHeldBytes: GIB, usedBytes: GIB, peakUsedBytes: 3 * GIB, avgUsedBytes: GIB };
      const report = (hostState: string) => b.send({ type: 'inventory', disk: { total: 1, free: 1 }, sessions: [{ sessionId: 'secret-session-42', hostState, bytes: { ws: 1, home: 0, docker: 1 }, processes: 0, ...(hostState === 'stopped' ? { memory } : {}) }], store: { total: 1000, free: 900, used: 100, reflink: true }, bases: [] });
      report('stopped');
      await expect.poll(async () => (await getJson(port, '/v1/state/memory?sessionId=secret-session-42', CLIENT_TOKEN)).body.runs).toEqual([expect.objectContaining({ ...memory, ended: true })]);
      report('running');
      await expect.poll(async () => (await getJson(port, '/v1/state/sessions?state=running', CLIENT_TOKEN)).body).toHaveLength(1);
      expect(await control!.metrics!.exportNow()).toBe(true);

      expect(receiver.requests).toHaveLength(1);
      const req = receiver.requests[0];
      expect(req.headers.authorization).toBe('Basic c2VjcmV0');
      const raw = JSON.stringify(req.body);
      expect(raw).not.toContain('secret-session-42');
      const { resource, points } = checkMetricsPayload(req.body);
      expect(resource).toEqual({ 'service.version': '9.9.9', 'host.name': 'coolify', 'service.name': 'nimbalyst-control' });
      const allowed = new Set(['runner', 'kind', 'outcome', 'source', 'phase', 'state', 'direction']);
      for (const p of points) for (const key of Object.keys(p.attributes)) expect(allowed.has(key)).toBe(true);
      const find = (metric: string, attributes: Record<string, string>) => points.find((p) => p.metric === metric && Object.entries(attributes).every(([k, v]) => p.attributes[k] === v));
      expect(find('nimbalyst_runner_operations_total', { kind: 'session.start', outcome: 'ok', runner: 'runner-1' })?.point.asInt).toBe('1');
      expect(find('nimbalyst_runner_session_start_duration_seconds', { source: 'fresh', outcome: 'ok' })?.point.count).toBe('1');
      expect(find('nimbalyst_runner_phase_duration_seconds', { kind: 'session.start', phase: 'setup.devcontainer_up' })?.point.sum).toBe(1.5);
      expect(find('nimbalyst_runner_session_memory_peak_bytes', { kind: 'used', runner: 'runner-1' })?.point.sum).toBe(3 * GIB);
      expect(find('nimbalyst_runner_session_memory_peak_ratio', { kind: 'held', runner: 'runner-1' })?.point.sum).toBe(0.75);
      expect(points.some((p) => p.attributes.phase === 'unknown_phase')).toBe(false);
      // Gauges: every state of the fixed list, zeros included.
      expect(find('nimbalyst_runner_sessions', { runner: 'runner-1', state: 'running' })?.point.asInt).toBe('1');
      expect(find('nimbalyst_runner_sessions', { runner: 'runner-1', state: 'evicted' })?.point.asInt).toBe('0');
      expect(find('nimbalyst_runner_bases', { runner: 'runner-1', state: 'ready' })?.point.asInt).toBe('0');
      expect(find('nimbalyst_runner_online', { runner: 'runner-1' })?.point.asInt).toBe('1');
      expect(find('nimbalyst_runner_store_bytes', { runner: 'runner-1', state: 'free' })?.point.asInt).toBe('900');
      expect(find('nimbalyst_runner_clients_connected', {})?.point.asInt).toBe('1');
    } finally {
      await receiver.close();
    }
  });

  it('exports no metrics without a configured endpoint', async () => {
    await setup({ tickIntervalMs: 0 });
    expect(control!.metrics).toBeNull();
  });
});
