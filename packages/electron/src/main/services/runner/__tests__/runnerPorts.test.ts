// @vitest-environment node
import { spawn } from 'child_process';
import * as net from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PORT_HELPER_SCRIPT } from '../../../../../../runner/src/daemon/ports';
import { dispatchMetaAgentTool, setForwardPortFn, setMetaAgentToolFns } from '../../../mcp/metaAgentServer';
import { RunnerPorts, type RunnerPortsSnapshot } from '../runnerPorts';
import type { RunnerControlPort } from '../RunnerService';

/**
 * The runner end is the real port mux helper under this machine's node, so a
 * forward carries real TCP; only the control server between them is faked.
 */
function fakeClient(opts: { ports?: unknown; portsError?: { code: string; message: string } } = {}) {
  const opened: Array<{ runnerId: string; sessionId: string; op?: string }> = [];
  const client = {
    rpc: vi.fn(async (_runnerId: string, method: string) => {
      if (method !== 'session.ports') throw new Error(`unexpected ${method}`);
      if (opts.portsError) throw Object.assign(new Error(opts.portsError.message), { code: opts.portsError.code });
      return { ports: opts.ports ?? [] };
    }),
    openProcess: vi.fn((o: { runnerId: string; sessionId: string; op?: string }) => {
      opened.push({ runnerId: o.runnerId, sessionId: o.sessionId, op: o.op });
      const child = spawn(process.execPath, ['-e', PORT_HELPER_SCRIPT, 'nim-mux'], { stdio: ['pipe', 'pipe', 'inherit'] });
      return { stdin: child.stdin, stdout: child.stdout, on: (e: string, l: (...a: unknown[]) => void) => child.on(e, l), kill: () => child.kill() };
    }),
  };
  return { client: client as unknown as RunnerControlPort, opened, rpc: client.rpc };
}

const sessions = {
  get: async (id: string) => (id === 'local'
    ? { id, workspacePath: '/p', metadata: {} }
    : { id, workspacePath: '/p', metadata: { runner: { runnerId: 'r1' } } }),
};
const log = { info: () => {}, warn: () => {}, error: () => {} };

function listen(onConnection: (s: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer({ allowHalfOpen: true }, onConnection);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('error', reject);
    s.on('close', () => resolve(out));
    s.end('GET');
  });
}

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

describe('RunnerPorts', () => {
  it('forwards a runner session\'s port over a port.forward channel, and stops it when the session is archived', async () => {
    const server = await listen((s) => s.on('end', () => s.end('from the dev container')).resume());
    cleanup.push(() => server.close());
    const remotePort = (server.address() as net.AddressInfo).port;
    const { client, opened } = fakeClient();
    const ports = new RunnerPorts({ client: async () => client, sessions, log, tunnelOptions: { hosts: ['127.0.0.1'] } });
    cleanup.push(() => ports.closeAll());
    const snapshots: RunnerPortsSnapshot[] = [];
    ports.onChange((s) => snapshots.push(s));

    const forward = await ports.forward('s1', remotePort);
    expect(forward).toMatchObject({ sessionId: 's1', remotePort });
    expect(forward.url).toBe(`http://localhost:${forward.localPort}/`);
    expect(await request(forward.localPort)).toBe('from the dev container');
    expect(opened).toEqual([{ runnerId: 'r1', sessionId: 's1', op: 'port.forward' }]);
    await vi.waitFor(() => expect(snapshots.at(-1)?.forwards).toHaveLength(1));

    ports.closeSession('s1');
    expect(ports.snapshot().forwards).toEqual([]);
    await expect(request(forward.localPort)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('lists the dev container\'s ports, says when the VM is not running, and refuses a local session', async () => {
    const listening = [{ port: 5173, address: '::1', process: 'node vite' }];
    const ok = new RunnerPorts({ client: async () => fakeClient({ ports: listening }).client, sessions, log });
    expect(await ok.listPorts('s1')).toEqual({ running: true, ports: listening });
    const stopped = new RunnerPorts({ client: async () => fakeClient({ portsError: { code: 'not_found', message: 'no running session' } }).client, sessions, log });
    expect(await stopped.listPorts('s1')).toEqual({ running: false, ports: [] });
    await expect(ok.listPorts('local')).rejects.toThrow(/not on a runner/);
    await expect(ok.forward('local', 3000)).rejects.toThrow(/not on a runner/);
  });

  it('records a port nobody listens on as the session\'s problem', async () => {
    const probe = await listen(() => {});
    const dead = (probe.address() as net.AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const ports = new RunnerPorts({ client: async () => fakeClient().client, sessions, log, tunnelOptions: { hosts: ['127.0.0.1'] } });
    cleanup.push(() => ports.closeAll());
    // Any local port but the same number: the helper runs on this machine and would dial the forward itself.
    const forward = await ports.forward('s1', dead, 0);
    await request(forward.localPort).catch(() => '');
    await vi.waitFor(() => expect(ports.snapshot().problems.s1?.message).toMatch(new RegExp(`port ${dead}: .*ECONNREFUSED`)));
  });
});

describe('the agents\' forward_port tool', () => {
  it('forwards the calling session\'s port and returns the URL, refusing a bad port', async () => {
    setMetaAgentToolFns({} as Parameters<typeof setMetaAgentToolFns>[0]);
    const calls: Array<[string, number]> = [];
    setForwardPortFn(async (sessionId, port) => { calls.push([sessionId, port]); return `http://localhost:${port}/`; });
    cleanup.push(() => setForwardPortFn(null));
    expect(await dispatchMetaAgentTool('mcp__nimbalyst-host__forward_port', 'caller', '/p', { port: 5173 })).toMatch(/http:\/\/localhost:5173\//);
    expect(calls).toEqual([['caller', 5173]]);
    await expect(dispatchMetaAgentTool('forward_port', 'caller', '/p', { port: 70000 })).rejects.toThrow(/port must be an integer/);
  });
});
