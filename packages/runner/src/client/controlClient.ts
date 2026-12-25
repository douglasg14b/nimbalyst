// Desktop side of the control server connection: one reconnecting WebSocket that carries
// RPCs, runner status and the byte channels of every RunnerProcess.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import { decodeDataFrame, encodeDataFrame, parseControl, toBuffer } from '../protocol/frames.ts';
import {
  PROTOCOL_VERSION,
  STREAM_STDIN,
  type ClientToControl,
  type ControlRpcMethod,
  type ControlRpcMethods,
  type ControlSessionRecord,
  type ControlToClient,
  type ReplayInfo,
  type RunnerInfo,
  type RunnerRpcMethod,
  type RunnerRpcMethods,
  type StreamTag,
} from '../protocol/messages.ts';
import { ControlClientError, type ControlClientErrorCode } from './errors.ts';
import { RunnerProcess, type OpenProcessOptions } from './runnerProcess.ts';

export interface ControlClientOptions {
  /** First reconnect delay; doubles per failed attempt. Default 500 ms. */
  reconnectMinMs?: number;
  /** Reconnect delay cap. Default 10 s. */
  reconnectMaxMs?: number;
  /** WebSocket ping interval. Default 15 s. */
  pingIntervalMs?: number;
  /** Drop the socket (and reconnect) when no frame of any kind arrived for this long. Default 45 s. */
  pongTimeoutMs?: number;
  /** Client-side bound on rpc/list_runners/open, including time spent waiting for a connection. Default 130 s. */
  requestTimeoutMs?: number;
}

export interface ControlClientEvents {
  /** The control server sent `welcome` (first connect and every reconnect). */
  connected: [];
  /**
   * The socket closed after having been connected. Reconnect is already scheduled unless close() was called.
   * `reason` is set when this side hung up because nothing came: what the link still carried.
   */
  disconnected: [reason?: string];
  runner_status: [runner: RunnerInfo];
  /** A session's save was written on its runner, or failed. */
  session_saved: [session: ControlSessionRecord];
  /** close() was called. */
  closed: [];
  /** Connection-level problems (refused upgrade, socket errors). Only emitted when someone listens. */
  error: [error: Error];
}

type OpenMessage = Extract<ClientToControl, { type: 'open' }>;
export type OpenRequest = Omit<OpenMessage, 'type' | 'id'>;
export interface OpenedInfo extends ReplayInfo {
  channelId: number;
  processId: string;
}

/** What the client routes a channel's traffic to. Implemented by RunnerProcess. */
export interface ChannelSink {
  _onOpened(info: OpenedInfo): void;
  _onOpenFailed(error: ControlClientError): void;
  _onData(stream: StreamTag, payload: Buffer): void;
  _onExit(code: number | null, signal: string | null): void;
  _onDetached(reason: 'runner_offline' | 'replaced' | 'requested'): void;
}

interface PendingEntry {
  message: ClientToControl;
  sent: boolean;
  timer: NodeJS.Timeout;
  /** For `open`: bound to the channel id synchronously when `opened` arrives, before the next frame is read. */
  sink?: ChannelSink;
  /** Called synchronously with the reply, so an `opened` channel is bound before its next frame is read. */
  settle(reply: ControlToClient | ControlClientError): void;
}

const CONNECT_PATH = '/v1/connect';
/** Largest stdin payload per binary frame (ws rejects messages over 100 MiB by default). */
export const STDIN_FRAME_BYTES = 1024 * 1024;
/**
 * A stdin write is acknowledged once the socket's send buffer is back under this,
 * so an upload never queues more than this ahead of ping/pong on a slow link.
 */
const STDIN_BUFFERED_LIMIT = 1024 * 1024;
const DRAIN_POLL_MS = 10;

export class ControlClient extends EventEmitter<ControlClientEvents> {
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  private url: string | null = null;
  private token = '';
  private ws: WebSocket | null = null;
  private connected = false;
  private closed = false;
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastFrameAt = 0;
  /** The socket under the WebSocket, and its byte count at the last frame: what a silent link still carried. */
  private socket: Socket | null = null;
  private bytesAtLastFrame = 0;
  private hangupReason: string | undefined;
  /** Set while the control server speaks another version: requests fail with it instead of waiting. */
  private incompatible: ControlClientError | null = null;
  private firstConnect: { resolve(): void; reject(error: Error): void } | null = null;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly channels = new Map<number, ChannelSink>();

  constructor(options: ControlClientOptions = {}) {
    super();
    this.setMaxListeners(0); // every live RunnerProcess subscribes to connection events
    this.reconnectMinMs = options.reconnectMinMs ?? 500;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 10_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 15_000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 45_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 130_000;
    this.backoffMs = this.reconnectMinMs;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /**
   * Dial the control server and keep the connection up until close(). `url` is the control server's
   * base ws(s) URL; `/v1/connect` is appended unless already present. Resolves on
   * the first `welcome`. Rejects (and stops) only if that first attempt is refused
   * with HTTP 401 or by a control server of another protocol version; any other
   * failure is retried with backoff. A control server that changes version later is
   * retried too: requests fail with `incompatible` until the versions match again.
   */
  connect(url: string, token: string): Promise<void> {
    if (this.url !== null) throw new Error('ControlClient.connect() was already called');
    if (this.closed) throw new Error('ControlClient is closed');
    this.url = url.replace(/\/+$/, '').endsWith(CONNECT_PATH) ? url : url.replace(/\/+$/, '') + CONNECT_PATH;
    this.token = token;
    return new Promise<void>((resolve, reject) => {
      this.firstConnect = { resolve, reject };
      this.dial();
    });
  }

  /** Stop reconnecting, fail outstanding requests and close the socket. Runner processes keep running. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.connected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopPing();
    this.failPending(() => true, 'closed', 'ControlClient closed');
    this.channels.clear();
    this.firstConnect?.reject(new ControlClientError('closed', 'ControlClient closed before connecting'));
    this.firstConnect = null;
    this.emit('closed');
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'client closing');
      else ws.terminate();
    });
  }

  listRunners(): Promise<RunnerInfo[]> {
    return new Promise((resolve, reject) => {
      this.request({ type: 'list_runners', id: randomUUID() }, (reply) => {
        if (reply instanceof ControlClientError) reject(reply);
        else if (reply.type === 'runners') resolve(reply.runners);
        else reject(new ControlClientError('internal', `unexpected reply ${reply.type} to list_runners`));
      });
    });
  }

  /** Call a runner RPC. Waits for the connection if the client is reconnecting. */
  rpc<M extends RunnerRpcMethod>(runnerId: string, method: M, params: RunnerRpcMethods[M]['params']): Promise<RunnerRpcMethods[M]['result']> {
    return this.rpcRequest({ type: 'rpc', id: randomUUID(), runnerId, method, params });
  }

  /**
   * Call a method the control server answers itself (state, session.ensure,
   * session.copied, session.purge). Waits for the connection like rpc().
   * `timeoutMs` overrides requestTimeoutMs for this call: session.ensure can
   * build a dev container for many minutes (the control server allows 30).
   */
  controlRpc<M extends ControlRpcMethod>(method: M, params: ControlRpcMethods[M]['params'], options: { timeoutMs?: number } = {}): Promise<ControlRpcMethods[M]['result']> {
    return this.rpcRequest({ type: 'control_rpc', id: randomUUID(), method, params }, options.timeoutMs);
  }

  /**
   * Spawn `claude <args>` in the session's container (or run a channel `op` such
   * as save.fetch), or attach to a live process with `attachProcessId`. Returns at
   * once; stdin writes queue until the channel opens.
   */
  openProcess(options: OpenProcessOptions): RunnerProcess {
    if (this.closed) throw new Error('ControlClient is closed');
    return new RunnerProcess(this, options);
  }

  // ---------- package-internal API used by RunnerProcess ----------

  /** @internal Send `open`; the sink is bound to the channel synchronously on `opened`. */
  _openChannel(request: OpenRequest, sink: ChannelSink): void {
    const message: OpenMessage = { type: 'open', id: randomUUID(), ...request };
    this.request(message, (reply) => {
      if (reply instanceof ControlClientError) sink._onOpenFailed(reply);
      else if (reply.type === 'opened') {
        const { channelId, processId, replayFromOffset, replayedBytes, gap } = reply;
        sink._onOpened({ channelId, processId, replayFromOffset, replayedBytes, gap });
      }
      else if (reply.type === 'open_failed') sink._onOpenFailed(new ControlClientError(reply.error.code, reply.error.message));
    }, sink);
  }

  /** @internal */
  _unbindChannel(channelId: number, sink: ChannelSink): void {
    if (this.channels.get(channelId) === sink) this.channels.delete(channelId);
  }

  /**
   * @internal Returns false when the socket is not usable; the caller keeps the bytes.
   * Large writes go out as frames of at most STDIN_FRAME_BYTES,
   * all queued at once, so the payload never exceeds a peer's maximum message size.
   * `compress: false` is for bytes that are compressed already.
   */
  _sendStdin(channelId: number, payload: Uint8Array, compress = true): boolean {
    // Between terminate() and the close event ws.send() drops data silently, so check readyState too.
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    let off = 0;
    do {
      this.ws.send(encodeDataFrame(channelId, STREAM_STDIN, payload.subarray(off, off + STDIN_FRAME_BYTES)), { compress });
      off += STDIN_FRAME_BYTES;
    } while (off < payload.length);
    return true;
  }

  /**
   * @internal Calls `callback` once the socket has sent all but STDIN_BUFFERED_LIMIT of
   * what is queued on it, or once that socket is gone (its queued bytes are lost either way).
   */
  _whenDrained(callback: () => void): void {
    const ws = this.ws;
    const check = (): void => {
      if (!ws || ws !== this.ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= STDIN_BUFFERED_LIMIT) callback();
      else setTimeout(check, DRAIN_POLL_MS).unref();
    };
    check();
  }

  /** @internal */
  _sendEof(channelId: number): boolean {
    return this.sendControl({ type: 'eof', channelId });
  }

  // ---------- connection ----------

  private dial(): void {
    if (this.closed || !this.url) return;
    const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.token}` } });
    ws.binaryType = 'nodebuffer';
    this.ws = ws;
    this.socket = null;
    this.hangupReason = undefined;
    ws.on('upgrade', (response) => {
      if (ws === this.ws) this.socket = response.socket;
    });
    ws.on('message', (data, isBinary) => {
      if (ws !== this.ws) return;
      this.frameArrived();
      this.onMessage(data as Buffer | ArrayBuffer | Buffer[], isBinary);
    });
    for (const event of ['ping', 'pong'] as const) {
      ws.on(event, () => {
        if (ws === this.ws) this.frameArrived();
      });
    }
    ws.on('error', (error) => {
      if (ws !== this.ws) return;
      const status = /Unexpected server response: (\d+)/.exec(error.message)?.[1];
      if (status === '401' && this.firstConnect) {
        const first = this.firstConnect;
        this.firstConnect = null;
        void this.close();
        first.reject(new ControlClientError('unauthorized', 'control server refused the token (HTTP 401)'));
        return;
      }
      this.emitError(error);
    });
    ws.on('close', () => this.onSocketClosed(ws));
  }

  private onSocketClosed(ws: WebSocket): void {
    if (ws !== this.ws) return;
    this.ws = null;
    this.stopPing();
    const wasConnected = this.connected;
    this.connected = false;
    // Channel ids die with the socket; processes reattach by processId.
    this.channels.clear();
    // Requests already on the wire are lost; unsent ones wait for the next connection.
    this.failPending((entry) => entry.sent, 'disconnected', 'control server connection lost');
    if (wasConnected) this.emit('disconnected', this.hangupReason);
    if (this.closed) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.reconnectMaxMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dial();
    }, delay);
  }

  private onWelcome(protocolVersion: number): void {
    if (protocolVersion !== PROTOCOL_VERSION) {
      const older = !(protocolVersion > PROTOCOL_VERSION);
      this.incompatible = new ControlClientError('incompatible', older
        ? `The control server is older than this Nimbalyst (protocol ${protocolVersion}, needed ${PROTOCOL_VERSION}). Redeploy the control server.`
        : `The control server is newer than this Nimbalyst (protocol ${protocolVersion}, this app has ${PROTOCOL_VERSION}). Update Nimbalyst.`);
      const first = this.firstConnect;
      this.firstConnect = null;
      this.failPending(() => true, this.incompatible.code, this.incompatible.message);
      if (first) {
        void this.close();
        first.reject(this.incompatible);
      } else this.ws?.terminate(); // dialed again with backoff, until one of the two was updated
      return;
    }
    this.incompatible = null;
    this.connected = true;
    this.backoffMs = this.reconnectMinMs;
    this.startPing();
    const first = this.firstConnect;
    this.firstConnect = null;
    for (const entry of this.pending.values()) {
      if (!entry.sent) this.sendPending(entry);
    }
    first?.resolve();
    this.emit('connected');
  }

  private frameArrived(): void {
    this.lastFrameAt = Date.now();
    this.bytesAtLastFrame = this.socket?.bytesRead ?? 0;
  }

  private startPing(): void {
    this.frameArrived();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws) return;
      const silentMs = Date.now() - this.lastFrameAt;
      if (silentMs > this.pongTimeoutMs) {
        // Bytes without a frame mean the link was slow, not dead.
        this.hangupReason = `no answer for ${Math.round(silentMs / 1000)} s: 0 frames and ${(this.socket?.bytesRead ?? 0) - this.bytesAtLastFrame} bytes arrived, ${ws.bufferedAmount} bytes were waiting to be sent`;
        ws.terminate();
        return;
      }
      ws.ping();
    }, this.pingIntervalMs);
    this.pingTimer.unref();
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private onMessage(data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void {
    if (isBinary) {
      const frame = decodeDataFrame(toBuffer(data));
      if (frame) this.channels.get(frame.channelId)?._onData(frame.stream, frame.payload);
      return;
    }
    const message = parseControl<ControlToClient>(toBuffer(data).toString('utf8'));
    if (!message) return;
    switch (message.type) {
      case 'welcome':
        this.onWelcome(message.protocolVersion);
        return;
      case 'runner_status':
        this.emit('runner_status', message.runner);
        return;
      case 'session_saved':
        this.emit('session_saved', message.session);
        return;
      case 'runners':
      case 'rpc_result':
      case 'open_failed':
        this.takePending(message.id)?.settle(message);
        return;
      case 'opened': {
        const entry = this.takePending(message.id);
        if (!entry) {
          // Our open timed out but the runner opened anyway: release the channel, keep the process.
          this.sendControl({ type: 'detach', channelId: message.channelId });
          return;
        }
        if (entry.sink) this.channels.set(message.channelId, entry.sink);
        entry.settle(message);
        return;
      }
      case 'exit': {
        const sink = this.channels.get(message.channelId);
        this.channels.delete(message.channelId);
        sink?._onExit(message.code, message.signal);
        return;
      }
      case 'detached': {
        const sink = this.channels.get(message.channelId);
        this.channels.delete(message.channelId);
        sink?._onDetached(message.reason);
        return;
      }
    }
  }

  // ---------- requests ----------

  private rpcRequest<T>(message: Extract<ClientToControl, { type: 'rpc' | 'control_rpc' }>, timeoutMs?: number): Promise<T> {
    return new Promise((resolve, reject) => {
      this.request(message, (reply) => {
        if (reply instanceof ControlClientError) reject(reply);
        else if (reply.type !== 'rpc_result') reject(new ControlClientError('internal', `unexpected reply ${reply.type} to ${message.type}`));
        else if (reply.ok) resolve(reply.result as T);
        else reject(new ControlClientError(reply.error.code, reply.error.message));
      }, undefined, timeoutMs);
    });
  }

  private request(
    message: ClientToControl & { id: string },
    settle: (reply: ControlToClient | ControlClientError) => void,
    sink?: ChannelSink,
    timeoutMs = this.requestTimeoutMs,
  ): void {
    if (this.closed) {
      settle(new ControlClientError('closed', 'ControlClient closed'));
      return;
    }
    if (this.incompatible) {
      settle(this.incompatible);
      return;
    }
    const entry: PendingEntry = {
      message,
      sent: false,
      settle,
      sink,
      timer: setTimeout(() => {
        if (this.pending.get(message.id) !== entry) return;
        this.pending.delete(message.id);
        settle(new ControlClientError('timeout', `no reply to ${message.type} within ${timeoutMs} ms`));
      }, timeoutMs),
    };
    entry.timer.unref();
    this.pending.set(message.id, entry);
    if (this.connected) this.sendPending(entry);
  }

  private sendPending(entry: PendingEntry): void {
    if (this.sendControl(entry.message)) entry.sent = true;
  }

  private takePending(id: string): PendingEntry | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }

  private failPending(match: (entry: PendingEntry) => boolean, code: ControlClientErrorCode, message: string): void {
    for (const [id, entry] of [...this.pending]) {
      if (!match(entry)) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.settle(new ControlClientError(code, message));
    }
  }

  private sendControl(message: ClientToControl): boolean {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  private emitError(error: Error): void {
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }
}
