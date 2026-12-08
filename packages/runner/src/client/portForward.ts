// Port forwards for one runner session (README "Ports"): local listeners on
// loopback whose connections ride one `port.forward` channel (the port mux).
//
// The channel is opened on the first connection and closed again when the
// forwards are idle, because an open channel keeps the session's VM from its
// idle stop and keeps the runner from updating: a forgotten browser tab must
// not pin a VM.
import { EventEmitter } from 'node:events';
import net from 'node:net';
import type { Readable, Writable } from 'node:stream';

import { noopLogger, type Logger } from '../log/logger.ts';
import { PortMux } from './portMux.ts';

/** The channel the tunnel runs on: a RunnerProcess opened with op `port.forward`. */
export interface PortForwardChannel {
  stdin: Writable;
  stdout: Readable;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** The channel was lost (socket drop, runner offline); the runner kills the op, so the mux is dead. */
  on(event: 'detached', listener: (info: { reason: string }) => void): unknown;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): unknown;
}

export interface LocalForward {
  /** Port in the session's dev container. */
  remotePort: number;
  /** Port on this machine's loopback. */
  localPort: number;
  /** `http://localhost:<localPort>/`. */
  url: string;
  /** Connections carried right now. */
  connections: number;
  createdAt: string;
}

export interface SessionPortTunnelOptions {
  openChannel: () => PortForwardChannel;
  /** Close the channel when no bytes moved for this long, even with connections open. Default 15 min. */
  idleMs?: number;
  /** Close the channel when no connection is open and no bytes moved for this long. Default 60 s. */
  emptyMs?: number;
  /** After a channel failed to open or died, connections are refused for this long. Default 2 s. */
  retryAfterMs?: number;
  /** Loopback hosts to listen on. Default 127.0.0.1, plus ::1 on the same port when available. */
  hosts?: string[];
  logger?: Logger;
  now?: () => number;
}

export interface SessionPortTunnelEvents {
  /** Forwards were added or removed, or their connection counts changed. */
  changed: [];
  /** Something the user should see: a channel that failed, a port nobody listens on. */
  problem: [{ remotePort?: number; message: string }];
}

interface ForwardEntry {
  remotePort: number;
  localPort: number;
  servers: net.Server[];
  sockets: Set<net.Socket>;
  createdAt: string;
}

const DEFAULT_IDLE_MS = 15 * 60_000;
const DEFAULT_EMPTY_MS = 60_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;

function listen(server: net.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', onError);
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

export function validateRemotePort(port: unknown): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The port must be an integer from 1 to 65535.');
  }
  return port;
}

export class SessionPortTunnel extends EventEmitter<SessionPortTunnelEvents> {
  private readonly forwards = new Map<number, ForwardEntry>();
  private mux: PortMux | null = null;
  private refuseUntil = 0;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly log: Logger;
  private readonly now: () => number;
  private disposed = false;

  private readonly opts: SessionPortTunnelOptions;

  constructor(opts: SessionPortTunnelOptions) {
    super();
    this.opts = opts;
    this.log = opts.logger ?? noopLogger;
    this.now = opts.now ?? Date.now;
    const every = Math.max(1000, Math.min(opts.emptyMs ?? DEFAULT_EMPTY_MS, 30_000) / 2);
    this.timer = setInterval(() => this.closeIfIdle(), every);
    this.timer.unref?.();
  }

  /**
   * Forwards `remotePort`. The local port is `localPort` when given and free (0:
   * any free port), else the same number when free, else one the OS picks. Forwarding a
   * port twice returns the existing forward.
   */
  async forward(remotePort: number, localPort?: number): Promise<LocalForward> {
    if (this.disposed) throw new Error('This session\'s port forwards are closed.');
    validateRemotePort(remotePort);
    const existing = this.forwards.get(remotePort);
    if (existing) return this.describe(existing);
    const hosts = this.opts.hosts ?? ['127.0.0.1', '::1'];
    const entry: ForwardEntry = { remotePort, localPort: 0, servers: [], sockets: new Set(), createdAt: new Date(this.now()).toISOString() };
    const make = () => {
      const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => this.accept(entry, socket));
      server.on('error', (err) => this.log.warn(`port forward ${remotePort}: listener error: ${err.message}`, { remotePort, err: err.message }));
      return server;
    };
    // An explicit local port is tried first (0: any free port), then the same number, then any.
    if (localPort !== undefined && localPort !== 0) validateRemotePort(localPort);
    const candidates = localPort === 0 ? [0, 0, 0] : [...new Set([...(localPort !== undefined ? [localPort] : []), remotePort]), 0, 0, 0];
    let lastError: Error | null = null;
    for (const candidate of candidates) {
      try {
        entry.servers = await this.listenAll(make, candidate, hosts);
        entry.localPort = (entry.servers[0].address() as net.AddressInfo).port;
        break;
      } catch (err) {
        lastError = err as Error;
      }
    }
    if (entry.servers.length === 0) throw new Error(`Could not listen on ${hosts.join(' and ')}: ${lastError?.message ?? 'unknown error'}`);
    if (this.disposed || this.forwards.has(remotePort)) {
      for (const s of entry.servers) s.close();
      const winner = this.forwards.get(remotePort);
      if (winner) return this.describe(winner);
      throw new Error('This session\'s port forwards are closed.');
    }
    this.forwards.set(remotePort, entry);
    this.log.info(`forwarding localhost:${entry.localPort} to port ${remotePort}`, { remotePort, localPort: entry.localPort });
    this.emit('changed');
    return this.describe(entry);
  }

  /**
   * Listens on `port` (0: one the OS picks for the first host) on every host.
   * A port counts as free only when it is free on all of them: a browser opening
   * `localhost:<port>` may try ::1 first, and another program holding
   * [::1]:<port> would then answer in the runner's place. Only a host this
   * machine does not have (no IPv6 loopback) is skipped. Throws, with every
   * listener closed, when the port is taken on any host.
   */
  private async listenAll(make: () => net.Server, port: number, hosts: string[]): Promise<net.Server[]> {
    const servers: net.Server[] = [];
    let chosen = port;
    try {
      for (const [i, host] of hosts.entries()) {
        const server = make();
        try {
          chosen = await listen(server, chosen, host);
          servers.push(server);
        } catch (err) {
          server.close();
          const code = (err as NodeJS.ErrnoException).code;
          if (i > 0 && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue;
          throw err;
        }
      }
      return servers;
    } catch (err) {
      for (const s of servers) s.close();
      throw err;
    }
  }

  /** Stops forwarding `remotePort`: closes its listeners and resets its connections. */
  unforward(remotePort: number): boolean {
    const entry = this.forwards.get(remotePort);
    if (!entry) return false;
    this.forwards.delete(remotePort);
    for (const server of entry.servers) server.close();
    for (const socket of entry.sockets) socket.destroy();
    this.log.info(`stopped forwarding port ${remotePort}`, { remotePort });
    if (this.forwards.size === 0) this.closeChannel('no forwards left');
    this.emit('changed');
    return true;
  }

  list(): LocalForward[] {
    return [...this.forwards.values()].map((e) => this.describe(e)).sort((a, b) => a.remotePort - b.remotePort);
  }

  /** True while the `port.forward` channel is open. */
  get channelOpen(): boolean {
    return this.mux !== null && !this.mux.closed;
  }

  /** Stops every forward and closes the channel. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    for (const port of [...this.forwards.keys()]) this.unforward(port);
    this.closeChannel('disposed');
  }

  private describe(entry: ForwardEntry): LocalForward {
    return {
      remotePort: entry.remotePort,
      localPort: entry.localPort,
      url: `http://localhost:${entry.localPort}/`,
      connections: entry.sockets.size,
      createdAt: entry.createdAt,
    };
  }

  private accept(entry: ForwardEntry, socket: net.Socket): void {
    if (!this.forwards.has(entry.remotePort)) {
      socket.destroy();
      return;
    }
    const mux = this.ensureMux();
    if (!mux) {
      socket.destroy();
      return;
    }
    entry.sockets.add(socket);
    socket.once('close', () => {
      entry.sockets.delete(socket);
      this.emit('changed');
    });
    mux.connect(entry.remotePort, socket);
    this.emit('changed');
  }

  private ensureMux(): PortMux | null {
    if (this.mux && !this.mux.closed) return this.mux;
    if (this.now() < this.refuseUntil) return null;
    let channel: PortForwardChannel;
    try {
      channel = this.opts.openChannel();
    } catch (err) {
      this.failed(`could not open the port forward channel: ${(err as Error).message}`);
      return null;
    }
    const mux = new PortMux(channel, this.now);
    this.mux = mux;
    this.log.info('port forward channel opened');
    mux.on('stream_failed', ({ port, reason }) => this.emit('problem', { remotePort: port, message: reason }));
    mux.on('closed', ({ reason }) => {
      if (this.mux === mux) {
        this.mux = null;
      }
      this.log.info(`port forward channel closed: ${reason}`, { reason });
    });
    channel.on('error', (error) => {
      if (this.mux === mux) this.failed(`the port forward channel failed: ${error.message}`);
      mux.close(error.message);
    });
    channel.on('exit', (code, signal) => {
      if (this.mux === mux && code !== 0) this.failed(`the port forward channel ended (exit ${code ?? signal ?? 'unknown'})`);
      mux.close('channel exited');
    });
    // A detached channel never resumes (the runner kills the op), and its stdin would only queue:
    // fail the connections now and make sure the runner end is gone.
    channel.on('detached', ({ reason }) => {
      if (this.mux === mux) this.failed(`the port forward channel was lost (${reason})`);
      mux.close('detached');
      channel.kill('SIGKILL');
    });
    return mux;
  }

  private failed(message: string): void {
    this.refuseUntil = this.now() + (this.opts.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
    this.log.warn(message);
    this.emit('problem', { message });
  }

  private closeChannel(reason: string): void {
    const mux = this.mux;
    if (!mux) return;
    this.mux = null;
    mux.close(reason);
  }

  private closeIfIdle(): void {
    const mux = this.mux;
    if (!mux || mux.closed) return;
    const quietMs = this.now() - mux.lastActivityAt;
    const idle = quietMs >= (this.opts.idleMs ?? DEFAULT_IDLE_MS);
    const empty = mux.streamCount === 0 && quietMs >= (this.opts.emptyMs ?? DEFAULT_EMPTY_MS);
    if (idle || empty) {
      this.log.info(`closing the idle port forward channel (${Math.round(quietMs / 1000)} s without traffic, ${mux.streamCount} connection(s))`, { quietMs, connections: mux.streamCount });
      this.closeChannel(idle ? 'idle' : 'no connections');
      this.emit('changed');
    }
  }
}
