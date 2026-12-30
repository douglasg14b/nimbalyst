// A desktop's connection to a runner's turn host (protocol/host.ts), over a control
// server channel. It is opened again whenever it drops. A command is kept until the host
// has answered it and sent again after a drop, which its id makes safe.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import {
  HOST_CHANNEL_SESSION, JsonLines,
  type DesktopToHost, type HostCommand, type HostHello, type HostMethod, type HostMethods, type HostToDesktop, type LiveUpdate, type LogEntry,
} from '../protocol/host.ts';
import type { RunnerInfo } from '../protocol/messages.ts';
import type { ControlClient } from './controlClient.ts';
import { ControlClientError } from './errors.ts';
import type { RunnerProcess } from './runnerProcess.ts';

export interface HostClientOptions {
  client: ControlClient;
  runnerId: string;
  /**
   * Runs on every connection before the kept commands go out: hands the host its configuration. Its first part, up to
   * where it waits for something, also comes before every entry that follows the hello.
   */
  onHello?: (hello: HostHello) => Promise<void>;
  /** Pause before a new attempt after a failed one; doubles up to 30 s. Default 1 s. */
  retryMs?: number;
}

export interface HostClientEvents {
  /** The host is there, knows its configuration, and has the kept commands. */
  connected: [];
  disconnected: [];
  entry: [sessionId: string, logId: string, entry: LogEntry];
  live: [sessionId: string, live: LiveUpdate];
  made: [sessionId: string];
  /** An attempt to reach the host failed; another follows. */
  failed: [error: Error];
}

const RETRY_MAX_MS = 30_000;

interface Waiting {
  message: DesktopToHost;
  command: boolean;
  resolve: (result: never) => void;
  reject: (error: Error) => void;
}

export class HostClient extends EventEmitter<HostClientEvents> {
  readonly runnerId: string;
  private readonly client: ControlClient;
  private readonly onHello: (hello: HostHello) => Promise<void>;
  private readonly retryMs: number;
  private channel: RunnerProcess | null = null;
  private connected = false;
  /** What the host sent right behind its hello, which onHello has to see first. Null once it has. */
  private early: Array<Extract<HostToDesktop, { event: string }>> | null = [];
  private closed = false;
  private pause: number;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Unanswered requests, in the order they were made. */
  private readonly waiting = new Map<string, Waiting>();

  constructor({ client, runnerId, onHello, retryMs = 1_000 }: HostClientOptions) {
    super();
    this.client = client;
    this.runnerId = runnerId;
    this.onHello = onHello ?? (async () => {});
    this.retryMs = this.pause = retryMs;
    client.on('connected', this.now);
    client.on('runner_status', this.onRunner);
    this.open();
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Asks the host now; fails when the connection drops first. */
  request<M extends Exclude<HostMethod, HostCommand>>(method: M, params: HostMethods[M]['params']): Promise<HostMethods[M]['result']> {
    if (!this.channel) return Promise.reject(new ControlClientError('disconnected', 'the turn host is not connected'));
    return this.wait({ id: randomUUID(), method, params } as DesktopToHost, false);
  }

  /** Answered once the host has it, however long that takes. The caller keeps commandId when the command must survive a restart of the app. */
  command<M extends HostCommand>(method: M, params: Omit<HostMethods[M]['params'], 'commandId'> & { commandId?: string }): Promise<HostMethods[M]['result']> {
    if (this.closed) return Promise.reject(new ControlClientError('closed', 'the connection to the turn host is closed'));
    return this.wait({ id: randomUUID(), method, params: { commandId: randomUUID(), ...params } } as unknown as DesktopToHost, true);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.off('connected', this.now);
    this.client.off('runner_status', this.onRunner);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const channel = this.channel;
    this.dropped(null);
    channel?.stdin.end();
    for (const { reject } of this.waiting.values()) reject(new ControlClientError('closed', 'the connection to the turn host is closed'));
    this.waiting.clear();
  }

  private wait<R>(message: DesktopToHost, command: boolean): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this.waiting.set(message.id, { message, command, resolve: resolve as (result: never) => void, reject });
      // Commands made before the host has its configuration go out with the kept ones.
      if (!command || this.connected) this.send(message);
    });
  }

  private send(message: DesktopToHost): void {
    this.channel?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private readonly now = (): void => {
    if (this.channel || this.closed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pause = this.retryMs;
    this.open();
  };

  private readonly onRunner = (runner: RunnerInfo): void => {
    if (runner.runnerId === this.runnerId && runner.online) this.now();
  };

  private open(): void {
    this.retryTimer = null;
    const channel = this.client.openProcess({ runnerId: this.runnerId, sessionId: HOST_CHANNEL_SESSION, op: 'host' });
    this.channel = channel;
    this.early = [];
    const lines = new JsonLines<HostToDesktop>();
    channel.stdout.on('data', (chunk: Buffer) => {
      if (channel === this.channel) for (const message of lines.push(chunk)) this.receive(message);
    });
    channel.stderr.resume();
    const gone = (error: Error): void => {
      if (channel === this.channel) this.dropped(error);
    };
    channel.once('exit', () => gone(new ControlClientError('disconnected', 'the turn host closed the connection')));
    channel.once('error', gone);
    this.request('hello', {})
      .then(async (hello) => {
        if (channel !== this.channel) return;
        const ready = this.onHello(hello);
        const early = this.early ?? [];
        this.early = null;
        for (const message of early) this.receive(message);
        await ready;
        if (channel !== this.channel) return;
        this.pause = this.retryMs;
        this.connected = true;
        for (const { message, command } of this.waiting.values()) if (command) this.send(message);
        this.emit('connected');
      })
      .catch((error: Error) => {
        // A drop has been dealt with. Otherwise what onHello did failed, and the next connection does it again.
        if (channel !== this.channel) return;
        this.dropped(error);
        channel.stdin.end();
      });
  }

  /** null: closed on purpose. */
  private dropped(error: Error | null): void {
    this.channel = null;
    const was = this.connected;
    this.connected = false;
    for (const [id, { command, reject }] of this.waiting) {
      if (command) continue;
      this.waiting.delete(id);
      reject(new ControlClientError('disconnected', 'the connection to the turn host was lost'));
    }
    if (was) this.emit('disconnected');
    if (this.closed || !error) return;
    this.emit('failed', error);
    // The control client says when it is back; until then trying is pointless.
    if (!this.client.isConnected) return;
    this.retryTimer = setTimeout(() => this.open(), this.pause);
    this.pause = Math.min(this.pause * 2, RETRY_MAX_MS);
  }

  private receive(message: HostToDesktop): void {
    if ('event' in message) {
      if (this.early) this.early.push(message);
      else if (message.event === 'entry') this.emit('entry', message.sessionId, message.logId, message.entry);
      else if (message.event === 'live') this.emit('live', message.sessionId, message.live);
      else this.emit('made', message.sessionId);
      return;
    }
    const waiting = this.waiting.get(message.id);
    if (!waiting) return;
    this.waiting.delete(message.id);
    if (message.ok) waiting.resolve(message.result as never);
    else waiting.reject(new ControlClientError(message.error.code, message.error.message));
  }
}
