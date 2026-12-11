// @vitest-environment node
import { spawn } from 'node:child_process';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { PORT_HELPER_SCRIPT } from '../../daemon/ports.ts';
import { MUX_DATA, MUX_OPEN, MUX_OPENED, MUX_WINDOW, MuxDecoder, encodeMuxFrame, type MuxFrame } from '../../protocol/portMux.ts';
import { SessionPortTunnel, type PortForwardChannel } from '../portForward.ts';
import { PortMux } from '../portMux.ts';

/** A port.forward channel whose far end is the real helper under this machine's node. */
function helperChannel(opened: { count: number; exits: Array<number | null> }): PortForwardChannel {
  opened.count++;
  const child = spawn(process.execPath, ['-e', PORT_HELPER_SCRIPT, 'nim-mux'], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('exit', (code) => opened.exits.push(code));
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    on: ((event: 'exit' | 'error', listener: (...args: any[]) => void) => child.on(event, listener)) as PortForwardChannel['on'], // eslint-disable-line @typescript-eslint/no-explicit-any
    kill: () => child.kill(),
  };
}

function listen(host: string, onConnection: (s: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, onConnection);
    server.once('error', reject);
    server.listen(0, host, () => resolve(server));
  });
}
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;

/** Sends `body`, half-closes, and resolves with everything the far end sent before closing. */
function exchange(port: number, body: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const chunks: Buffer[] = [];
    socket.on('data', (d: Buffer) => chunks.push(d));
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    socket.end(body);
  });
}

async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

describe('SessionPortTunnel over the real mux helper', () => {
  it('carries many concurrent connections, each with its own reply, over one channel', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 9);
    const server = await listen('127.0.0.1', (s) => {
      let got = '';
      s.on('data', (d) => { got += d; });
      s.on('end', () => s.end(Buffer.concat([Buffer.from(`echo:${got}|`), got === 'big' ? big : Buffer.alloc(0)])));
    });
    cleanup.push(() => server.close());
    const opened = { count: 0, exits: [] as Array<number | null> };
    const tunnel = new SessionPortTunnel({ openChannel: () => helperChannel(opened), hosts: ['127.0.0.1'] });
    cleanup.push(() => tunnel.dispose());

    const fwd = await tunnel.forward(portOf(server));
    expect(fwd.remotePort).toBe(portOf(server));
    // The remote port is taken locally (the server is on this machine), so another one was picked.
    expect(fwd.localPort).not.toBe(portOf(server));
    expect(fwd.url).toBe(`http://localhost:${fwd.localPort}/`);

    const replies = await Promise.all([...Array(20).keys()].map((i) => exchange(fwd.localPort, `n${i}`)));
    replies.forEach((r, i) => expect(r.toString()).toBe(`echo:n${i}|`));
    const large = await exchange(fwd.localPort, 'big');
    expect(large.length).toBe('echo:big|'.length + big.length);
    expect(large.subarray('echo:big|'.length).equals(big)).toBe(true);
    expect(opened.count).toBe(1);
    expect(tunnel.channelOpen).toBe(true);
  });

  it('prefers the same local port number when it is free', async () => {
    const probe = await listen('127.0.0.1', () => {});
    const free = portOf(probe);
    await new Promise((r) => probe.close(r));
    const tunnel = new SessionPortTunnel({ openChannel: () => { throw new Error('unused'); }, hosts: ['127.0.0.1'] });
    cleanup.push(() => tunnel.dispose());
    expect((await tunnel.forward(free)).localPort).toBe(free);
    expect(await tunnel.forward(free)).toMatchObject({ localPort: free });
    expect(tunnel.list()).toHaveLength(1);
  });

  it('does not take a port another program holds on ::1 only, so localhost cannot reach that program', async () => {
    let other: net.Server;
    try {
      other = await listen('::1', (s) => s.end('another program'));
    } catch {
      return; // no IPv6 loopback on this machine
    }
    cleanup.push(() => other.close());
    const taken = portOf(other);
    const tunnel = new SessionPortTunnel({ openChannel: () => { throw new Error('unused'); } });
    cleanup.push(() => tunnel.dispose());
    const fwd = await tunnel.forward(taken);
    expect(fwd.localPort).not.toBe(taken);
  });

  it('resets the local connection and reports a problem when nothing listens on the remote port', async () => {
    const probe = await listen('127.0.0.1', () => {});
    const dead = portOf(probe);
    await new Promise((r) => probe.close(r));
    const opened = { count: 0, exits: [] as Array<number | null> };
    const tunnel = new SessionPortTunnel({ openChannel: () => helperChannel(opened), hosts: ['127.0.0.1'] });
    cleanup.push(() => tunnel.dispose());
    const problems: string[] = [];
    tunnel.on('problem', (p) => problems.push(`${p.remotePort}: ${p.message}`));
    const fwd = await tunnel.forward(dead, 0); // not the same number: the helper runs on this machine and would dial the forward itself
    const result = await new Promise<string>((resolve) => {
      const s = net.connect({ port: fwd.localPort, host: '127.0.0.1' });
      s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
      s.on('close', () => resolve('closed'));
    });
    expect(['ECONNRESET', 'closed']).toContain(result);
    await until(() => problems.length > 0);
    expect(problems[0]).toMatch(new RegExp(`^${dead}: port ${dead}: .*ECONNREFUSED`));
  });

  it('closes the idle channel, then opens a new one for the next connection; unforward closes the listener', async () => {
    let now = 1_000_000;
    const server = await listen('127.0.0.1', (s) => s.on('end', () => s.end('ok')).resume());
    cleanup.push(() => server.close());
    const opened = { count: 0, exits: [] as Array<number | null> };
    const tunnel = new SessionPortTunnel({ openChannel: () => helperChannel(opened), hosts: ['127.0.0.1'], emptyMs: 2000, now: () => now });
    cleanup.push(() => tunnel.dispose());
    const fwd = await tunnel.forward(portOf(server));
    expect((await exchange(fwd.localPort, 'a')).toString()).toBe('ok');
    now += 60_000;
    await until(() => !tunnel.channelOpen, 4000);
    await until(() => opened.exits.length === 1);
    expect(opened.exits).toEqual([0]); // the helper saw stdin end and exited cleanly
    expect((await exchange(fwd.localPort, 'b')).toString()).toBe('ok');
    expect(opened.count).toBe(2);
    expect(tunnel.unforward(portOf(server))).toBe(true);
    await until(() => !tunnel.channelOpen);
    const refused = await new Promise<string>((resolve) => {
      const s = net.connect({ port: fwd.localPort, host: '127.0.0.1' });
      s.on('connect', () => { s.destroy(); resolve('connected'); });
      s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });
    expect(refused).toBe('ECONNREFUSED');
  });
});

describe('SessionPortTunnel when its channel breaks', () => {
  /** A channel that never answers: the test plays the runner by emitting events. */
  function fakeChannel() {
    const ee = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const kills: unknown[] = [];
    const channel = Object.assign(ee, { stdin, stdout, kill: (s?: unknown) => { kills.push(s); return true; } }) as unknown as PortForwardChannel & EventEmitter;
    return { channel, stdin, stdout, kills, ee };
  }

  it('fails the connections and kills the channel when it detaches, and refuses briefly before opening a new one', async () => {
    const fake = fakeChannel();
    let opens = 0;
    const tunnel = new SessionPortTunnel({ openChannel: () => { opens++; return fake.channel; }, hosts: ['127.0.0.1'] });
    cleanup.push(() => tunnel.dispose());
    const problems: string[] = [];
    tunnel.on('problem', (p) => problems.push(p.message));
    const fwd = await tunnel.forward(5173, 0);
    const outcome = new Promise<string>((resolve) => {
      const s = net.connect({ port: fwd.localPort, host: '127.0.0.1' });
      s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
      s.on('close', () => resolve('closed'));
    });
    await until(() => tunnel.channelOpen);
    fake.ee.emit('detached', { reason: 'disconnected' });
    expect(['ECONNRESET', 'closed']).toContain(await outcome);
    expect(tunnel.channelOpen).toBe(false);
    expect(fake.kills).toEqual(['SIGKILL']);
    expect(problems).toEqual(['the port forward channel was lost (disconnected)']);
    expect(opens).toBe(1);
  });

  it('ends the channel\'s stdin when the runner end sends a malformed frame', async () => {
    const fake = fakeChannel();
    const mux = new PortMux({ stdin: fake.stdin, stdout: fake.stdout });
    const closed = new Promise<string>((resolve) => mux.on('closed', ({ reason }) => resolve(reason)));
    const head = Buffer.alloc(9);
    head.writeUInt32BE(10 * 1024 * 1024, 5);
    fake.stdout.write(head);
    expect(await closed).toMatch(/a frame of/);
    expect(fake.stdin.writableEnded).toBe(true);
  });
});

describe('PortMux flow control (desktop end)', () => {
  it('sends at most a window of a local socket\'s bytes before the runner returns credit', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent: MuxFrame[] = [];
    const decoder = new MuxDecoder();
    stdin.on('data', (d: Buffer) => sent.push(...decoder.push(d)));
    const mux = new PortMux({ stdin, stdout });
    const server = await listen('127.0.0.1', (s) => mux.connect(80, s));
    cleanup.push(() => server.close());
    const client = net.connect({ port: portOf(server), host: '127.0.0.1' });
    cleanup.push(() => client.destroy());
    client.write(Buffer.alloc(1024 * 1024, 3));
    await until(() => sent.some((f) => f.type === MUX_OPEN));
    await new Promise((r) => setTimeout(r, 100));
    expect(sent.filter((f) => f.type === MUX_DATA)).toHaveLength(0); // nothing before OPENED
    stdout.write(encodeMuxFrame(MUX_OPENED, sent[0].streamId));
    const dataBytes = () => sent.filter((f) => f.type === MUX_DATA).reduce((n, f) => n + f.payload.length, 0);
    await until(() => dataBytes() >= MUX_WINDOW);
    await new Promise((r) => setTimeout(r, 200));
    expect(dataBytes()).toBe(MUX_WINDOW);
    mux.close();
  });
});
