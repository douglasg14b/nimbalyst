// The runner's one outbound WebSocket to the control server. Reconnects with backoff
// (0.5 s doubling to a 10 s cap, reset by a welcome), answers the welcome with
// hello, and pings every 15 s, dropping a control server that has not ponged for 45 s.
import WebSocket from 'ws';

import { noopLogger, type Logger } from '../log/logger.ts';
import { parseControl, toBuffer } from '../protocol/frames.ts';
import { PROTOCOL_VERSION, type ControlToRunner, type RunnerToControl } from '../protocol/messages.ts';

export interface ControlConnectionOptions {
  url: string;
  token: string;
  /** Builds the hello sent after each welcome (it lists the live processes). */
  hello: () => RunnerToControl;
  onMessage: (msg: ControlToRunner) => void;
  onBinary: (frame: Buffer) => void;
  /** The connection is gone; every channel bound to it is gone too. */
  onDisconnect: () => void;
  /** After each welcome and hello (e.g. to send an inventory). */
  onReady?: () => void;
  logger?: Logger;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
}

/** Leaves the connection within the pong timeout even at 15 kB/s. */
const CONGESTED_BYTES = 512 * 1024;

/** Accepts a base URL (ws://host:8787) or a full one; an empty path becomes /v1/connect. */
export function connectUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = '/v1/connect';
  return parsed.toString();
}

export class ControlConnection {
  private readonly opts: Required<Omit<ControlConnectionOptions, 'onReady'>> & Pick<ControlConnectionOptions, 'onReady'>;
  private ws: WebSocket | null = null;
  private ready = false;
  private stopped = false;
  private backoffMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  runnerId: string | null = null;

  constructor(opts: ControlConnectionOptions) {
    this.opts = {
      logger: noopLogger,
      initialBackoffMs: 500,
      maxBackoffMs: 10_000,
      pingIntervalMs: 15_000,
      pongTimeoutMs: 45_000,
      ...opts,
    };
    this.backoffMs = this.opts.initialBackoffMs;
  }

  /** True between a welcome and the socket closing. */
  get connected(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Much of what was sent still waits here. Whoever reads a file into the connection waits too, so output and pings get through. */
  get congested(): boolean {
    return (this.ws?.bufferedAmount ?? 0) > CONGESTED_BYTES;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close(1001, 'daemon stopping');
  }

  /** Sends a control message; dropped (returns false) while not connected. */
  send(msg: RunnerToControl): boolean {
    if (!this.connected) return false;
    this.ws!.send(JSON.stringify(msg));
    return true;
  }

  /** Sends a binary data frame; dropped (returns false) while not connected. */
  sendFrame(frame: Buffer): boolean {
    if (!this.connected) return false;
    this.ws!.send(frame);
    return true;
  }

  private connect(): void {
    const url = connectUrl(this.opts.url);
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.opts.token}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.lastPongAt = Date.now();
      this.startPing(ws);
    });
    ws.on('pong', () => {
      this.lastPongAt = Date.now();
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.opts.onBinary(toBuffer(data as Buffer | ArrayBuffer | Buffer[]));
        return;
      }
      const msg = parseControl<ControlToRunner>(toBuffer(data as Buffer | ArrayBuffer | Buffer[]).toString('utf8'));
      if (!msg) {
        this.opts.logger.warn('ignored malformed control frame from control server');
        return;
      }
      if (msg.type === 'welcome') {
        if (msg.protocolVersion !== PROTOCOL_VERSION) {
          this.opts.logger.warn(`control server speaks protocol ${msg.protocolVersion}, daemon ${PROTOCOL_VERSION}`, { controlProtocol: msg.protocolVersion, daemonProtocol: PROTOCOL_VERSION });
        }
        this.ready = true;
        this.runnerId = msg.runnerId;
        this.backoffMs = this.opts.initialBackoffMs;
        this.opts.logger.info(`connected to control server as ${msg.runnerId}`, { runnerId: msg.runnerId });
        this.send(this.opts.hello());
        this.opts.onReady?.();
        return;
      }
      this.opts.onMessage(msg);
    });
    ws.on('error', err => {
      this.opts.logger.warn(`control server socket error: ${err.message}`, { err: err.message });
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      const wasReady = this.ready;
      this.ready = false;
      this.ws = null;
      this.stopPing();
      if (wasReady) this.opts.logger.warn('control server connection lost', { runnerId: this.runnerId });
      this.opts.onDisconnect();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.opts.maxBackoffMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private startPing(ws: WebSocket): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastPongAt > this.opts.pongTimeoutMs) {
        this.opts.logger.warn('control server missed pongs; dropping connection', { silentMs: Date.now() - this.lastPongAt });
        ws.terminate();
        return;
      }
      ws.ping();
    }, this.opts.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
}
