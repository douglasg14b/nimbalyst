/**
 * The connection to one runner's turn host. HostClient reopens it whenever it drops; this
 * adds what comes before that: the connection to the control server may fail, and is
 * replaced when the runner settings change.
 */
import { HostClient } from '@nimbalyst/runner/client';
import type { ControlClient } from '@nimbalyst/runner/client';
import type { HostCommand, HostHello, HostMethod, HostMethods, LiveUpdate, LogEntry } from '@nimbalyst/runner/protocol';
import type { RunnerLog } from '../RunnerService';

/** How long a prompt waits for the first connection before the user is told that it waits. */
const READY_TIMEOUT_MS = 15_000;
const CONNECT_RETRY_MS = 30_000;

export interface RunnerLinkOptions {
  runnerId: string;
  connect: () => Promise<ControlClient>;
  /** On every connection; what it does comes before any command. */
  onHello: (hello: HostHello) => Promise<void>;
  onEntry: (sessionId: string, logId: string, entry: LogEntry) => void;
  onLive: (sessionId: string, live: LiveUpdate) => void;
  /** A session on the runner started another one. */
  onMade: () => void;
  log: RunnerLog;
  readyTimeoutMs?: number;
  /** Tests shorten them. */
  retryMs?: number;
}

export class RunnerLink {
  /** Why there is no connection, when there was a try. */
  problem: string | null = null;
  private host: HostClient | null = null;
  private opening: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly waiting = new Set<(ready: boolean) => void>();

  constructor(private readonly options: RunnerLinkOptions) {}

  get isConnected(): boolean {
    return this.host?.isConnected ?? false;
  }

  request<M extends Exclude<HostMethod, HostCommand>>(method: M, params: HostMethods[M]['params']): Promise<HostMethods[M]['result']> {
    if (!this.host) return Promise.reject(new Error(this.problem ?? 'the runner is not connected'));
    return this.host.request(method, params);
  }

  /** See HostClient.command: it is kept until the host has answered it, or the app ends. */
  async command<M extends HostCommand>(method: M, params: Omit<HostMethods[M]['params'], 'commandId'> & { commandId?: string }): Promise<HostMethods[M]['result']> {
    if (!this.host) await this.open();
    if (!this.host) throw new Error(this.problem ?? 'the runner is not connected');
    return this.host.command(method, params);
  }

  open(): Promise<void> {
    if (this.host || this.closed) return Promise.resolve();
    return this.opening ??= this.connect().finally(() => (this.opening = null));
  }

  /** False when the host cannot be reached now. */
  async ready(): Promise<boolean> {
    void this.open();
    if (this.isConnected) return true;
    if (this.closed) return false;
    return new Promise((resolve) => {
      const settle = (ready: boolean): void => {
        clearTimeout(timer);
        this.waiting.delete(settle);
        resolve(ready);
      };
      const timer = setTimeout(() => settle(false), this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
      this.waiting.add(settle);
    });
  }

  close(): void {
    this.closed = true;
    this.drop();
    this.settle(false);
  }

  private async connect(): Promise<void> {
    const { runnerId, connect, onHello, onEntry, onLive, onMade, log, retryMs } = this.options;
    let client: ControlClient;
    try {
      client = await connect();
    } catch (error) {
      this.failed(error as Error);
      if (!this.closed) {
        this.retry = setTimeout(() => void this.open(), retryMs ?? CONNECT_RETRY_MS);
        this.retry.unref?.();
      }
      return;
    }
    if (this.closed) return;
    const host = this.host = new HostClient({ client, runnerId, onHello, ...(retryMs ? { retryMs } : {}) });
    host.on('entry', onEntry);
    host.on('live', onLive);
    host.on('made', onMade);
    host.on('connected', () => {
      this.problem = null;
      log.info(`[runner] connected to the turn host of runner ${runnerId}`);
      this.settle(true);
    });
    host.on('failed', (error) => this.failed(error));
    // The runner settings changed: another server, or another token.
    client.once('closed', () => {
      if (this.host !== host) return;
      this.drop();
      void this.open();
    });
  }

  private failed(error: Error & { code?: string }): void {
    if (this.problem !== error.message) this.options.log.warn(`[runner] no connection to the turn host of runner ${this.options.runnerId}: ${error.message}`);
    this.problem = error.message;
    // Others may pass by themselves in a moment, e.g. a host that starts.
    if (!this.host || error.code === 'runner_offline') this.settle(false);
  }

  private settle(ready: boolean): void {
    for (const settle of [...this.waiting]) settle(ready);
  }

  private drop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.host?.close();
    this.host = null;
  }
}
