// @vitest-environment node
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MUX_CREDIT, MUX_DATA, MUX_FIN, MUX_OPEN, MUX_OPENED, MUX_RESET, MUX_WINDOW,
  MuxDecoder, encodeMuxFrame, u16Payload, u32Payload, type MuxFrame,
} from '../../protocol/portMux.ts';
import { PORT_HELPER_SCRIPT, parseListeningPorts } from '../ports.ts';

/** The helper under this machine's node, as the session host runs it inside the dev container's namespace. */
function runHelper(args: string[]) {
  const child = spawn(process.execPath, ['-e', PORT_HELPER_SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

/** The mux helper spoken to in raw frames. */
function rawMux() {
  const child = spawn(process.execPath, ['-e', PORT_HELPER_SCRIPT, 'nim-mux'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const decoder = new MuxDecoder();
  const frames: MuxFrame[] = [];
  child.stdout.on('data', (d: Buffer) => frames.push(...decoder.push(d)));
  const send = (type: number, id: number, payload?: Buffer) => child.stdin.write(encodeMuxFrame(type, id, payload));
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const dataBytes = (id: number) => frames.filter((f) => f.type === MUX_DATA && f.streamId === id).reduce((n, f) => n + f.payload.length, 0);
  return { child, frames, send, exited, dataBytes };
}

async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function listen(host: string, onConnection: (s: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, onConnection);
    server.once('error', reject);
    server.listen(0, host, () => resolve(server));
  });
}
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;

const tmp = mkdtempSync(join(tmpdir(), 'nim-ports-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('the port mux helper (runner end)', () => {
  it('sends at most a window of DATA per stream until credit comes back', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    const server = await listen('127.0.0.1', (s) => s.end(big));
    const mux = rawMux();
    mux.send(MUX_OPEN, 1, u16Payload(portOf(server)));
    await until(() => mux.dataBytes(1) >= MUX_WINDOW);
    await new Promise((r) => setTimeout(r, 300));
    expect(mux.frames[0]).toMatchObject({ type: MUX_OPENED, streamId: 1 });
    expect(mux.dataBytes(1)).toBe(MUX_WINDOW);
    mux.send(MUX_CREDIT, 1, u32Payload(100_000));
    await until(() => mux.dataBytes(1) >= MUX_WINDOW + 100_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(mux.dataBytes(1)).toBe(MUX_WINDOW + 100_000);
    mux.send(MUX_CREDIT, 1, u32Payload(big.length));
    await until(() => mux.frames.some((f) => f.type === MUX_FIN && f.streamId === 1));
    expect(mux.dataBytes(1)).toBe(big.length);
    mux.child.stdin.end();
    expect(await mux.exited).toBe(0);
    server.close();
  });

  it('returns credit for DATA once it reached the socket, and half-closes on FIN', async () => {
    let received = Buffer.alloc(0);
    const server = await listen('127.0.0.1', (s) => {
      s.on('data', (d: Buffer) => { received = Buffer.concat([received, d]); });
      s.on('end', () => s.end(`got ${received.length}`));
    });
    const mux = rawMux();
    mux.send(MUX_OPEN, 7, u16Payload(portOf(server)));
    await until(() => mux.frames.some((f) => f.type === MUX_OPENED));
    mux.send(MUX_DATA, 7, Buffer.alloc(50_000, 2));
    mux.send(MUX_FIN, 7);
    await until(() => mux.frames.some((f) => f.type === MUX_FIN && f.streamId === 7));
    const credit = mux.frames.filter((f) => f.type === MUX_CREDIT).reduce((n, f) => n + f.payload.readUInt32BE(0), 0);
    expect(credit).toBe(50_000);
    const reply = Buffer.concat(mux.frames.filter((f) => f.type === MUX_DATA).map((f) => f.payload)).toString();
    expect(reply).toBe('got 50000');
    mux.child.stdin.end();
    await mux.exited;
    server.close();
  });

  it('resets a stream when nothing listens, falls back to ::1, and refuses a bad port', async () => {
    const closed = await listen('127.0.0.1', () => {});
    const deadPort = portOf(closed);
    await new Promise((r) => closed.close(r));
    let six: net.Server | null = null;
    try { six = await listen('::1', (s) => s.end('six')); } catch { /* no IPv6 loopback here */ }
    const mux = rawMux();
    mux.send(MUX_OPEN, 1, u16Payload(deadPort));
    mux.send(MUX_OPEN, 2, u16Payload(0));
    if (six) mux.send(MUX_OPEN, 3, u16Payload(portOf(six)));
    await until(() => mux.frames.filter((f) => f.type === MUX_RESET).length >= 2 && (!six || mux.frames.some((f) => f.type === MUX_FIN && f.streamId === 3)));
    const resets = Object.fromEntries(mux.frames.filter((f) => f.type === MUX_RESET).map((f) => [f.streamId, f.payload.toString()]));
    expect(resets[1]).toMatch(new RegExp(`port ${deadPort}: .*ECONNREFUSED`));
    expect(resets[2]).toBe('bad port');
    if (six) {
      mux.send(MUX_CREDIT, 3, u32Payload(0));
      expect(Buffer.concat(mux.frames.filter((f) => f.type === MUX_DATA && f.streamId === 3).map((f) => f.payload)).toString()).toBe('six');
      six.close();
    }
    mux.child.stdin.end();
    expect(await mux.exited).toBe(0);
  });

  it('exits 2 on a frame longer than the maximum', async () => {
    const mux = rawMux();
    const head = Buffer.alloc(9);
    head.writeUInt8(MUX_DATA, 0);
    head.writeUInt32BE(1, 1);
    head.writeUInt32BE(10 * 1024 * 1024, 5);
    mux.child.stdin.write(head);
    expect(await mux.exited).toBe(2);
  });
});

describe('the port listing helper', () => {
  it('lists LISTEN sockets of the namespace from /proc/<pid>/net/tcp and tcp6, decoded and sorted', async () => {
    const proc = join(tmp, 'proc');
    mkdirSync(join(proc, '42', 'net'), { recursive: true });
    const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    writeFileSync(join(proc, '42', 'net', 'tcp'), header
      + '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0\n'
      + '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 100 0 0 10 0\n'
      + '   2: 0100007F:1435 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 100 0 0 10 0\n');
    writeFileSync(join(proc, '42', 'net', 'tcp6'), header
      + '   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 444 1 0 100 0 0 10 0\n'
      + '   1: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  0        0 555 1 0 100 0 0 10 0\n'
      + '   2: 0000000000000000FFFF00000100007F:2382 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  0        0 666 1 0 100 0 0 10 0\n');
    // The owner of inode 111: a process in the same network namespace (needs symlinks, which some Windows setups refuse).
    let owners = true;
    try {
      mkdirSync(join(proc, '42', 'ns'), { recursive: true });
      mkdirSync(join(proc, '7', 'ns'), { recursive: true });
      mkdirSync(join(proc, '7', 'fd'), { recursive: true });
      symlinkSync('net:[4026532000]', join(proc, '42', 'ns', 'net'));
      symlinkSync('net:[4026532000]', join(proc, '7', 'ns', 'net'));
      symlinkSync('socket:[111]', join(proc, '7', 'fd', '19'));
      writeFileSync(join(proc, '7', 'cmdline'), '/usr/local/bin/node\0/workspaces/project/node_modules/.bin/vite\0--port\x005173\0');
    } catch {
      owners = false;
    }
    const r = await runHelper(['nim-ports', '42', proc]).done;
    expect(r.code).toBe(0);
    const ports = parseListeningPorts(r.stdout);
    expect(ports.map(({ port, address }) => ({ port, address }))).toEqual([
      { port: 80, address: '::' },
      { port: 3000, address: '0.0.0.0' },
      { port: 5173, address: '127.0.0.1' },
      { port: 8080, address: '::1' },
      { port: 9090, address: '127.0.0.1' },
    ]);
    // Program and first argument by basename only: a full command line can carry secrets.
    if (owners) expect(ports.find((p) => p.port === 5173)?.process).toBe('node vite');
  });

  it('drops malformed entries and refuses unreadable output', () => {
    expect(parseListeningPorts('[{"port":5173,"address":"::1"},{"port":0,"address":"x"},{"port":"80"},null]')).toEqual([{ port: 5173, address: '::1' }]);
    expect(() => parseListeningPorts('not json')).toThrow(/unreadable output/);
  });
});
