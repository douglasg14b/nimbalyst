// The host's side of the IPC channel to the runner's daemon (hostIpc.ts): Claude processes
// in session VMs, as the Agent SDK wants them, the browsers beside them, and the desktops'
// connections.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { DaemonToHost, HostToDaemon, SessionExecResult } from '@nimbalyst/runner/host-ipc';
import type { RpcError } from '@nimbalyst/runner/protocol';

type RequestType = 'session.claim' | 'session.ensure' | 'session.exec' | 'session.make' | 'session.putHead' | 'session.fetchBranch' | 'process.start' | 'browser.start';
type Request<T extends RequestType> = Omit<Extract<HostToDaemon, { type: T }>, 'type' | 'id'>;

export interface DaemonLinkEvents {
  clientOpen: (clientId: string) => void;
  clientData: (clientId: string, data: Uint8Array) => void;
  clientClose: (clientId: string) => void;
  sessionGone: (sessionId: string) => void;
  park: (sessionId: string) => void;
  stop: () => void;
}

/** Why a VM may be there later though it is not now. */
const MAY_COME: ReadonlySet<string> = new Set(['queued', 'restarting', 'runner_full', 'runner_offline', 'timeout']);
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 60_000;
const COMPLAINT_CHARS = 2000;

/** A request the daemon refused; `code` is one of the runner protocol. */
export class DaemonRefusal extends Error {
  readonly code: string;

  constructor(error: RpcError) {
    super(error.message);
    this.code = error.code;
  }
}

/** The session's VM is not up, and vmReady may bring it up. */
export function isVmAway(error: unknown): boolean {
  return error instanceof DaemonRefusal && (error.code === 'not_found' || MAY_COME.has(error.code));
}

export class DaemonLink {
  private readonly post: (msg: HostToDaemon) => void;
  private readonly events: DaemonLinkEvents;
  private readonly waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly processes = new Map<string, SessionProcess>();

  constructor(post: (msg: HostToDaemon) => void, events: DaemonLinkEvents) {
    this.post = post;
    this.events = events;
  }

  request<T extends RequestType>(type: T, params: Request<T>): Promise<unknown> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.post({ type, id, ...params } as unknown as HostToDaemon);
    });
  }

  /** Runs a short command in the session's dev container; fails when it does. */
  async exec(sessionId: string, command: string[], input?: Uint8Array): Promise<Buffer> {
    const { code, stdout, stderr } = await this.request('session.exec', { sessionId, command, ...(input ? { input } : {}) }) as SessionExecResult;
    if (code !== 0) throw new Error(stderr.trim() || `${command[0]} ended with code ${code}`);
    return Buffer.from(stdout);
  }

  handle(msg: DaemonToHost): void {
    switch (msg.type) {
      case 'reply': {
        const waiting = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (msg.ok) waiting?.resolve(msg.result);
        else waiting?.reject(new DaemonRefusal(msg.error));
        return;
      }
      case 'process.stdout':
        this.processes.get(msg.processId)?.stdout.write(msg.data);
        return;
      case 'process.stderr':
        this.processes.get(msg.processId)?.complained(msg.data);
        return;
      case 'process.exit':
        this.processes.get(msg.processId)?.exited(msg.code, msg.signal);
        this.processes.delete(msg.processId);
        return;
      case 'client.open':
        this.events.clientOpen(msg.clientId);
        return;
      case 'client.data':
        this.events.clientData(msg.clientId, msg.data);
        return;
      case 'client.close':
        this.events.clientClose(msg.clientId);
        return;
      case 'session.gone':
        this.events.sessionGone(msg.sessionId);
        return;
      case 'session.park':
        this.events.park(msg.sessionId);
        return;
      case 'stop':
        this.events.stop();
    }
  }

  /** Starts Claude in the session's dev container. The SDK's own command, folder and environment stay here. */
  spawnClaude(options: SpawnOptions, target: { sessionId: string; cwd: string; env: Record<string, string> }): SpawnedProcess {
    const { sessionId, env, cwd } = target;
    const child = this.start(sessionId, 'claude', (processId) => this.request('process.start', { processId, sessionId, args: options.args, env, cwd }));
    const abort = (): void => void child.kill('SIGTERM');
    if (options.signal.aborted) abort();
    else {
      options.signal.addEventListener('abort', abort, { once: true });
      child.once('exit', () => options.signal.removeEventListener('abort', abort));
    }
    return child;
  }

  /** Starts the browser of the session's VM: the DevTools protocol on stdin and stdout. */
  spawnBrowser(sessionId: string): SessionProcess {
    return this.start(sessionId, 'browser', (processId) => this.request('browser.start', { processId, sessionId }));
  }

  endBrowser(sessionId: string): void {
    for (const child of this.processesOf(sessionId, 'browser')) child.stdin.end();
  }

  /** Until no Claude process of the session is left: after a Stop, one still takes a moment to end. */
  async claudeEnded(sessionId: string): Promise<void> {
    await Promise.all(this.processesOf(sessionId, 'claude').map((child) => child.ended));
  }

  endClaude(sessionId: string): void {
    for (const child of this.processesOf(sessionId, 'claude')) child.kill('SIGTERM');
  }

  private start(sessionId: string, kind: SessionProcess['kind'], request: (processId: string) => Promise<unknown>): SessionProcess {
    const processId = randomUUID();
    const child = new SessionProcess(processId, sessionId, kind, (msg) => this.post(msg));
    this.processes.set(processId, child);
    request(processId).catch((error: Error) => {
      this.processes.delete(processId);
      child.failed(error);
    });
    return child;
  }

  private processesOf(sessionId: string, kind: SessionProcess['kind']): SessionProcess[] {
    return [...this.processes.values()].filter((child) => child.sessionId === sessionId && child.kind === kind);
  }

  /** The session's VM is up, however long that takes: the folder of its checkout. Also resolves when `signal` aborts: nobody needs it any more. */
  async vmReady(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    const waitingSince = new Date().toISOString();
    const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    for (let pause = RETRY_MIN_MS; !signal.aborted; pause = Math.min(pause * 2, RETRY_MAX_MS)) {
      try {
        const cwd = await Promise.race([this.request('session.ensure', { sessionId, waitingSince }), aborted]) as string | undefined;
        if (!signal.aborted) return cwd;
      } catch (error) {
        if (!(error instanceof DaemonRefusal) || !MAY_COME.has(error.code)) throw error;
      }
      await sleep(pause, undefined, { signal }).catch(() => {});
    }
    this.post({ type: 'session.cancelEnsure', sessionId });
    return undefined;
  }
}

/** A process in a session's VM that the daemon runs for the host. */
export class SessionProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  /** The end of what it wrote to stderr, or why it did not start. What Claude writes there is for diagnosis only. */
  complaint = '';
  readonly sessionId: string;
  readonly kind: 'claude' | 'browser';
  readonly ended: Promise<void>;
  private end!: () => void;
  private readonly processId: string;
  private readonly post: (msg: HostToDaemon) => void;

  constructor(processId: string, sessionId: string, kind: SessionProcess['kind'], post: (msg: HostToDaemon) => void) {
    super();
    this.processId = processId;
    this.sessionId = sessionId;
    this.kind = kind;
    this.post = post;
    this.ended = new Promise((resolve) => (this.end = resolve));
    this.stdin = new Writable({
      write: (data: Buffer, _encoding, done) => {
        post({ type: 'process.stdin', processId, data });
        done();
      },
      final: (done) => {
        post({ type: 'process.eof', processId });
        done();
      },
    });
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.post({ type: 'process.kill', processId: this.processId, signal: signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM' });
    return true;
  }

  complained(data: Uint8Array): void {
    this.complaint = (this.complaint + Buffer.from(data).toString('utf8')).slice(-COMPLAINT_CHARS);
  }

  exited(code: number | null, signal: string | null): void {
    this.exitCode = code;
    this.end();
    this.stdout.end();
    this.emit('exit', code, signal);
  }

  failed(error: Error): void {
    this.complaint = error.message;
    this.end();
    this.stdout.end();
    // The SDK listens; without a listener an 'error' event would end the host.
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }
}
