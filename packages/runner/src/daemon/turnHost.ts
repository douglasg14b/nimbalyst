// The turn host as a child process of the daemon (packages/runner-host): it decides what
// runs in the sessions it drives, and the daemon does it (protocol/hostIpc.ts). It is
// started again when it ends. Its Claude processes are ended first, and so saved: the new
// host continues those turns, since nothing can rejoin a running one.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { errorMessage, isLogLevel, noopLogger, type Logger } from '../log/logger.ts';
import type { DaemonToHost, HostRequest, HostRequests, HostToDaemon } from '../protocol/hostIpc.ts';
import { DaemonError, toRpcError } from './errors.ts';
import { handleFromChild, type ExecHandle, type ExitStatus } from './exec.ts';
import type { HostedSessions } from './hostedSessions.ts';
import type { ProcessManager } from './processManager.ts';
import { runInSession } from './sessionExec.ts';

export interface TurnHostOptions {
  /** The host's one file; run with this Node. */
  file: string;
  /** Its whole environment. HOST_DIR is where it keeps its database. */
  env: Record<string, string>;
  processes: Pick<ProcessManager, 'localStdin' | 'localEof' | 'kill' | 'killSession'>;
  sessions: () => HostedSessions;
  /** The docker command. */
  docker?: string;
  /** First pause before it is started again; doubles up to RESTART_MAX_MS. */
  restartMs?: number;
  logger?: Logger;
}

const RESTART_MAX_MS = 30_000;
/** A host that ran this long starts again without a longer pause. */
const RESTART_RESET_MS = 60_000;
/** How long the daemon's stop waits for the host to write its turns down. */
const STOP_TURNS_MS = 5_000;
const EXIT_MS = 2_000;

interface Client {
  stdout: PassThrough;
  end(): void;
}

export class TurnHost {
  private readonly opts: TurnHostOptions;
  private readonly log: Logger;
  private child: ChildProcess | null = null;
  private ready = false;
  private readonly clients = new Map<string, Client>();
  /** Its Claude processes: process -> session. */
  private readonly owned = new Map<string, string>();
  /** Its browsers, by process. They are not turns: nothing is saved when one ends. */
  private readonly browsers = new Map<string, ExecHandle>();
  /** Whoever waits for a session to be parked. */
  private readonly parking = new Map<string, Array<(parked: boolean) => void>>();
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private pause: number;
  private stopping = false;
  private onStopped: (() => void) | null = null;
  private exited: Promise<void> = Promise.resolve();

  constructor(opts: TurnHostOptions) {
    this.opts = opts;
    this.log = opts.logger ?? noopLogger;
    this.pause = opts.restartMs ?? 1_000;
  }

  start(): void {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [this.opts.file], { env: this.opts.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced' });
    this.child = child;
    createInterface({ input: child.stdout! }).on('line', (line) => this.logLine(line));
    createInterface({ input: child.stderr! }).on('line', (line) => this.log.warn(`turn host: ${line}`));
    child.on('message', (msg) => this.handle(msg as HostToDaemon));
    child.on('error', (err) => this.log.error(`turn host: ${err.message}`, { err: err.message }));
    this.exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        resolve();
        void this.ended(startedAt, code, signal);
      });
    });
  }

  /** A desktop's connection to the host, as the stdin and stdout of a channel op. */
  openClient(): ExecHandle {
    if (!this.ready || this.stopping) throw new DaemonError('restarting', "the runner's turn host is starting; try again in a moment");
    const clientId = randomUUID();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let settle: (status: ExitStatus) => void;
    const closed = new Promise<ExitStatus>((resolve) => (settle = resolve));
    const end = (): void => {
      if (!this.clients.delete(clientId)) return;
      stdout.end();
      stderr.end();
      settle({ code: 0, signal: null });
    };
    const leave = (): void => {
      this.send({ type: 'client.close', clientId });
      end();
    };
    this.clients.set(clientId, { stdout, end });
    this.send({ type: 'client.open', clientId });
    stdin.on('data', (data: Buffer) => this.send({ type: 'client.data', clientId, data }));
    stdin.once('end', leave);
    return { stdin, stdout, stderr, closed, killLocal: leave };
  }

  /** The session was purged. */
  gone(sessionId: string): void {
    this.send({ type: 'session.gone', sessionId });
  }

  /** Ends the session's turn if that waits for a person. False when it does not, or the host is away. */
  park(sessionId: string): Promise<boolean> {
    if (!this.ready || this.stopping) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.parking.set(sessionId, [...this.parking.get(sessionId) ?? [], resolve]);
      this.send({ type: 'session.park', sessionId });
    });
  }

  private parked(sessionId: string, parked: boolean): void {
    for (const resolve of this.parking.get(sessionId) ?? []) resolve(parked);
    this.parking.delete(sessionId);
  }

  /** The daemon stops: the host starts nothing more and writes down which turns are about to be cut off. */
  async stopTurns(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    if (!this.ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.onStopped = resolve;
      timer = setTimeout(() => {
        this.log.warn('stopping without the turn host: it does not answer');
        resolve();
      }, STOP_TURNS_MS);
      this.send({ type: 'stop' });
    });
    clearTimeout(timer);
  }

  /** Ends the host. Without a daemon it leaves by itself, since its IPC channel closes. */
  async exit(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    if (!child) return;
    this.send({ type: 'exit' });
    const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_MS);
    await this.exited;
    clearTimeout(timer);
  }

  private send(msg: DaemonToHost): void {
    // A host that is just ending: what it misses, the next one reads from its database.
    if (this.child?.connected) this.child.send(msg, (err) => { if (err) this.log.debug(`turn host: ${err.message}`); });
  }

  private handle(msg: HostToDaemon): void {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.log.info('turn host is ready');
        return;
      case 'session.claim':
        void this.answer(msg, () => this.opts.sessions().claim(msg.sessionId));
        return;
      case 'session.ensure':
        void this.answer(msg, () => this.opts.sessions().ensure(msg.sessionId, msg.waitingSince));
        return;
      case 'session.make':
        void this.answer(msg, () => this.opts.sessions().make(msg.sessionId, { sessionId: msg.from, branch: msg.branch }));
        return;
      case 'session.putHead':
        void this.answer(msg, () => this.opts.sessions().putHead(msg.sessionId, msg.branch));
        return;
      case 'session.fetchBranch':
        void this.answer(msg, () => this.opts.sessions().fetchBranch(msg.sessionId, msg.branch));
        return;
      case 'session.cancelEnsure':
        this.opts.sessions().cancelEnsure(msg.sessionId);
        return;
      case 'session.ahead':
        this.opts.sessions().planned(msg.sessionId, msg.ahead, msg.waitingSince);
        return;
      case 'session.parked':
        this.parked(msg.sessionId, msg.parked);
        return;
      case 'process.start':
        void this.answer(msg, () => this.startProcess(msg));
        return;
      case 'session.exec':
        void this.answer(msg, () => runInSession(this.opts.docker ?? 'docker', this.opts.sessions().target(msg.sessionId), msg));
        return;
      case 'browser.start':
        void this.answer(msg, () => this.startBrowser(msg));
        return;
      case 'process.stdin': {
        const browser = this.browsers.get(msg.processId);
        if (browser) browser.stdin.write(msg.data);
        else this.opts.processes.localStdin(msg.processId, Buffer.from(msg.data));
        return;
      }
      case 'process.eof': {
        const browser = this.browsers.get(msg.processId);
        if (browser) browser.stdin.end();
        else this.opts.processes.localEof(msg.processId);
        return;
      }
      case 'process.kill':
        this.opts.processes.kill(msg.processId, msg.signal);
        return;
      case 'client.data':
        this.clients.get(msg.clientId)?.stdout.write(Buffer.from(msg.data));
        return;
      case 'client.close':
        this.clients.get(msg.clientId)?.end();
        return;
      case 'stopped':
        this.onStopped?.();
        return;
      default:
        msg satisfies never;
        this.log.warn(`ignored a message of the turn host: ${(msg as { type: string }).type}`);
    }
  }

  private startProcess(msg: Extract<HostToDaemon, { type: 'process.start' }>): void {
    const { processId, sessionId } = msg;
    this.opts.sessions().start(msg, {
      stdout: (data) => this.send({ type: 'process.stdout', processId, data }),
      stderr: (data) => this.send({ type: 'process.stderr', processId, data }),
      exit: (status) => {
        this.owned.delete(processId);
        this.send({ type: 'process.exit', processId, ...status });
      },
    });
    this.owned.set(processId, sessionId);
  }

  private startBrowser({ processId, sessionId }: Extract<HostToDaemon, { type: 'browser.start' }>): void {
    const { hostId, containerId } = this.opts.sessions().target(sessionId);
    const browser = handleFromChild(spawn(this.opts.docker ?? 'docker', ['exec', '-i', hostId, 'nim-browser', containerId], { stdio: 'pipe', windowsHide: true }));
    this.browsers.set(processId, browser);
    browser.stdout.on('data', (data: Buffer) => this.send({ type: 'process.stdout', processId, data }));
    browser.stderr.on('data', (data: Buffer) => this.send({ type: 'process.stderr', processId, data }));
    browser.stdin.on('error', () => {}); // it has ended, which `closed` tells
    void browser.closed.then((status) => {
      this.browsers.delete(processId);
      this.send({ type: 'process.exit', processId, ...status });
    });
  }

  private async answer<T extends keyof HostRequests>({ id }: { type: T } & HostRequest, work: () => HostRequests[T]['result'] | Promise<HostRequests[T]['result']>): Promise<void> {
    try {
      const done = work();
      // Without a pause for what is done at once: output of a process never overtakes the reply to its start.
      const result = done instanceof Promise ? await done : done;
      this.send({ type: 'reply', id, ok: true, result });
    } catch (err) {
      const error = toRpcError(err);
      this.log.warn(`turn host asked for something that failed: ${error.message}`, { code: error.code, err: error.message });
      this.send({ type: 'reply', id, ok: false, error });
    }
  }

  private async ended(startedAt: number, code: number | null, signal: string | null): Promise<void> {
    this.child = null;
    this.ready = false;
    this.onStopped?.();
    for (const client of [...this.clients.values()]) client.end();
    for (const { stdin } of this.browsers.values()) stdin.end();
    for (const sessionId of [...this.parking.keys()]) this.parked(sessionId, false);
    if (this.stopping) return;
    this.log.error(`the turn host ended (${signal ?? `code ${code}`}); its turns are ended, and it is started again`, { code, signal });
    await Promise.all([...new Set(this.owned.values())].map((sessionId) => this.opts.processes.killSession(sessionId)))
      .catch((err: unknown) => this.log.error(`ending the turn host's turns: ${errorMessage(err)}`, { err: errorMessage(err) }));
    this.owned.clear();
    if (this.stopping) return;
    if (Date.now() - startedAt > RESTART_RESET_MS) this.pause = this.opts.restartMs ?? 1_000;
    this.restartTimer = setTimeout(() => this.start(), this.pause);
    this.pause = Math.min(this.pause * 2, RESTART_MAX_MS);
  }

  /** The host writes its log records as JSON lines (jsonLineSink). */
  private logLine(line: string): void {
    try {
      const { level, msg, time: _time, service: _service, ...fields } = JSON.parse(line) as Record<string, unknown>;
      if (isLogLevel(level) && typeof msg === 'string') return this.log[level](`turn host: ${msg}`, fields);
    } catch {
      // not a record
    }
    this.log.debug(`turn host: ${line}`);
  }
}
