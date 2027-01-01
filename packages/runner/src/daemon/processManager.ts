// CLI processes on this runner and their binding to control server channels.
//
// The disconnect rule (README): `eof` closes the process's stdin; `detach` (or a
// lost control server connection) unbinds the channel but keeps the process running;
// `kill` signals it. A process detached for longer than the TTL is killed. Ops
// that end with their channel (ops.ts) are killed by a detach.
// Recent stdout is retained by offset at all times, so an attach can resume
// exactly where a client left off (README "Replay and resume"). That also holds
// after a process ended: its output and exit status wait to be collected.
//
// Whether a process lives is decided by its session's VM, not by `docker exec`,
// which may never return once the VM is gone: endLost() and killSession() end an
// entry without waiting for it.
import { randomUUID } from 'node:crypto';

import { STREAM_STDERR, STREAM_STDOUT, type ChannelOp, type LeftoverProcess, type ProcessInfo, type ReplayInfo, type RunnerToControl, type StreamTag } from '../protocol/messages.ts';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { DaemonError } from './errors.ts';
import type { ExecBackend, ExecHandle, ExecTarget, ExitStatus, KillSignal } from './exec.ts';
import { endsWithChannel, runsInSession, type DataOp } from './ops.ts';
import { ReplayBuffer } from './replayBuffer.ts';
import { TurnWatch } from './turnWatch.ts';

/** Where the process manager sends control messages and stdout/stderr bytes. */
export interface ProcessSink {
  send(msg: RunnerToControl): void;
  sendData(channelId: number, stream: StreamTag, payload: Buffer): void;
  /** True while much of what was sent still waits on the connection. */
  congested?(): boolean;
}

export interface ProcessManagerOptions {
  backend: ExecBackend;
  sink: ProcessSink;
  replayBufferBytes: number;
  detachedTtlMs: number;
  defaultGraceMs?: number;
  /** How long after its SIGKILL a session's process may take to end before it counts as ended. Default 10 s. */
  killWaitMs?: number;
  /** Limits on what is kept of ended processes. */
  results?: ResultLimits;
  /** A process started or exited (the inventory's process counts changed). */
  onChange?: () => void;
  /** A Claude process of the session ended, however it did. Called before killSession() resolves. */
  onClaudeExit?: (sessionId: string) => void;
  logger?: Logger;
}

export interface ResultLimits {
  /** Nobody was attached at the end. */
  uncollectedMs: number;
  /** Someone was, but the connection may have dropped before the exit arrived. */
  collectedMs: number;
  /** Replay bytes of all results together; the oldest go first. */
  totalBytes: number;
}
const DEFAULT_RESULT_LIMITS: ResultLimits = { uncollectedMs: 24 * 60 * 60_000, collectedMs: 10 * 60_000, totalBytes: 128 * 1024 * 1024 };

/** A channel op that is already running; see ops.ts. */
export interface OpSpawnRequest {
  channelId: number;
  sessionId: string;
  op: DataOp;
  handle: ExecHandle;
}

/** How Claude is started in a session. */
export interface ClaudeSpec {
  sessionId: string;
  target: ExecTarget;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface SpawnRequest extends ClaudeSpec {
  channelId: number;
}

/** A client on this runner: the turn host. It has no channel, so a lost control server connection does not reach it. */
export interface LocalClient {
  stdout(chunk: Buffer): void;
  stderr(chunk: Buffer): void;
  exit(status: ExitStatus): void;
}

export interface LocalSpawnRequest extends ClaudeSpec {
  processId: string;
  client: LocalClient;
}

interface ProcessEntry {
  processId: string;
  sessionId: string;
  op: ChannelOp;
  /** The CLI's dev container; null for an op, which is stopped by killing its local handle. */
  target: ExecTarget | null;
  handle: ExecHandle;
  startedAt: number;
  channelId: number | null;
  /** Set for good at the start: such a process never has a channel, and nothing of it is kept for a replay. */
  local: LocalClient | null;
  buffer: ReplayBuffer;
  /** Stdout offset at the last detach; null while attached. */
  detachedAtOffset: number | null;
  /** When it lost its last client. */
  detachedAt: number;
  /** Another Claude process of the session started since then. */
  superseded: boolean;
  /** A client wrote to it. */
  hadInput: boolean;
  turn: TurnWatch;
  stdinEnded: boolean;
  exited: boolean;
  killRequested: boolean;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

/** What is kept of an ended process. */
interface ProcessResult extends Pick<ProcessEntry, 'processId' | 'sessionId' | 'buffer' | 'detachedAtOffset'> {
  exit: ExitStatus;
  timer?: ReturnType<typeof setTimeout>;
}

/** Replay is sent in slices so one frame never carries the whole buffer. */
const REPLAY_SLICE_BYTES = 256 * 1024;
/** How long a transfer waits before it looks at a congested connection again. */
const CONGESTED_WAIT_MS = 50;

export class ProcessManager {
  private readonly processes = new Map<string, ProcessEntry>();
  /** Oldest first. */
  private readonly results = new Map<string, ProcessResult>();
  private readonly channels = new Map<number, string>();
  private readonly opts: Required<ProcessManagerOptions>;

  constructor(opts: ProcessManagerOptions) {
    this.opts = {
      defaultGraceMs: 5000, killWaitMs: 10_000, results: DEFAULT_RESULT_LIMITS, onChange: () => {}, onClaudeExit: () => {}, logger: noopLogger, ...opts,
    };
  }

  /** Starts a process bound to `channelId` and sends `opened` before any of its output. */
  spawn(req: SpawnRequest): string {
    if (this.channels.has(req.channelId)) throw new DaemonError('bad_request', `channel ${req.channelId} is already open`);
    const processId = randomUUID();
    const handle = this.opts.backend.spawn({
      target: req.target,
      processId,
      args: req.args,
      env: req.env,
      cwd: req.cwd,
    });
    return this.register(processId, req.channelId, req.sessionId, 'claude', req.target, handle);
  }

  /** Starts a process for a client on this runner, under the id that client chose. */
  spawnLocal({ processId, client, ...spec }: LocalSpawnRequest): void {
    if (this.processes.has(processId)) throw new DaemonError('bad_request', `process ${processId} exists already`);
    const handle = this.opts.backend.spawn({ processId, target: spec.target, args: spec.args, env: spec.env, cwd: spec.cwd });
    this.register(processId, null, spec.sessionId, 'claude', spec.target, handle, client);
  }

  /** The local client's bytes for the process's stdin. */
  localStdin(processId: string, payload: Buffer): void {
    this.write(this.processes.get(processId), payload);
  }

  localEof(processId: string): void {
    this.endStdin(this.processes.get(processId));
  }

  /** Registers a started channel op like a process: same streaming, replay, detach and `exit`. */
  spawnOp(req: OpSpawnRequest): string {
    if (this.channels.has(req.channelId)) {
      req.handle.killLocal();
      throw new DaemonError('bad_request', `channel ${req.channelId} is already open`);
    }
    return this.register(randomUUID(), req.channelId, req.sessionId, req.op, null, req.handle);
  }

  private register(processId: string, channelId: number | null, sessionId: string, op: ChannelOp, target: ExecTarget | null, handle: ExecHandle, local: LocalClient | null = null): string {
    const entry: ProcessEntry = {
      processId,
      sessionId,
      op,
      target,
      handle,
      startedAt: Date.now(),
      channelId,
      local,
      buffer: new ReplayBuffer(this.opts.replayBufferBytes),
      detachedAtOffset: null,
      detachedAt: 0,
      superseded: false,
      hadInput: false,
      turn: new TurnWatch(),
      stdinEnded: false,
      exited: false,
      killRequested: false,
      ttlTimer: null,
      killTimer: null,
    };
    if (op === 'claude') for (const e of this.inSession(sessionId)) if (!isAttached(e)) e.superseded = true;
    this.processes.set(processId, entry);
    if (channelId !== null) {
      this.channels.set(channelId, processId);
      this.opts.sink.send({ type: 'opened', channelId, processId, replayFromOffset: 0, replayedBytes: 0, gap: false });
    }
    this.wire(entry);
    this.opts.logger.info(`spawned ${processId} ${op}`, { processId, op, sessionId, ...(channelId === null ? {} : { channelId }) });
    this.opts.onChange();
    return processId;
  }

  /**
   * Binds `channelId` to a live process and sends `opened`, then the replay,
   * then live output. A channel already bound to the process is silently
   * unbound; the control server infers the replacement from `opened`. For a
   * process that ended, `exit` follows the replay instead.
   *
   * With `resumeFromOffset` the replay continues exactly from that offset, or,
   * if it was evicted, from the oldest retained line with `gap: true`. Without
   * it the replay is the stdout since the last detach, from the start of the
   * line in progress at that moment.
   */
  attach(channelId: number, processId: string, sessionId?: string, resumeFromOffset?: number): ReplayInfo {
    const live = this.processes.get(processId);
    if (live?.local) throw new DaemonError('bad_request', `process ${processId} belongs to the turn host`);
    const result = this.results.get(processId);
    const from = live ?? result;
    if (!from || (sessionId !== undefined && from.sessionId !== sessionId)) throw new DaemonError('not_found', `no process ${processId}`);
    const bound = this.channels.get(channelId);
    if (bound !== undefined && bound !== processId) throw new DaemonError('bad_request', `channel ${channelId} is already open`);
    const { info, replay } = planReplay(from.buffer, from.detachedAtOffset, resumeFromOffset);

    if (live) {
      if (live.channelId !== null && live.channelId !== channelId) this.channels.delete(live.channelId);
      this.clearTtl(live);
      live.channelId = channelId;
      live.detachedAtOffset = null;
      live.superseded = false;
      this.channels.set(channelId, processId);
    }
    this.opts.sink.send({ type: 'opened', channelId, processId, ...info });
    for (let off = 0; off < replay.length; off += REPLAY_SLICE_BYTES) {
      this.opts.sink.sendData(channelId, STREAM_STDOUT, replay.subarray(off, off + REPLAY_SLICE_BYTES));
    }
    if (result) {
      this.opts.sink.send({ type: 'exit', channelId, processId, ...result.exit });
      this.keepFor(result, this.opts.results.collectedMs);
    }
    this.opts.logger.info(`attached ${processId}${result ? ', which had ended' : ''}`, { processId, channelId, from: info.replayFromOffset, replayedBytes: replay.length, gap: info.gap });
    return info;
  }

  /** Client bytes for the process's stdin. Frames for an unknown channel are dropped. */
  stdin(channelId: number, payload: Buffer): void {
    this.write(this.byChannel(channelId), payload);
  }

  private write(entry: ProcessEntry | undefined, payload: Buffer): void {
    if (!entry || entry.stdinEnded || entry.exited) return;
    entry.hadInput = true;
    entry.turn.input(payload);
    entry.handle.stdin.write(payload);
  }

  /** Session ended: close stdin so the CLI exits by itself. */
  eof(channelId: number): void {
    this.endStdin(this.byChannel(channelId));
  }

  private endStdin(entry: ProcessEntry | undefined): void {
    if (!entry || entry.stdinEnded) return;
    entry.stdinEnded = true;
    entry.handle.stdin.end();
  }

  /** Client went away: keep the process and buffer its stdout. */
  detach(channelId: number): void {
    const entry = this.byChannel(channelId);
    if (!entry) return;
    this.unbind(entry);
  }

  /** The control server connection dropped; every channel is gone, every process keeps running. */
  detachAll(): void {
    for (const entry of [...this.processes.values()]) {
      if (entry.channelId !== null) this.unbind(entry);
    }
  }

  /** SIGTERM, then SIGKILL after `graceMs` if the process is still alive. */
  kill(processId: string, signal: KillSignal = 'SIGTERM', graceMs = this.opts.defaultGraceMs): boolean {
    const entry = this.processes.get(processId);
    if (!entry || entry.exited) return false;
    entry.killRequested = true;
    this.opts.logger.info(`kill ${processId} ${signal} requested (grace ${graceMs}ms)`, { processId, signal, graceMs });
    if (entry.target === null) {
      entry.handle.killLocal(); // an op: its children are local docker CLIs
      return true;
    }
    if (signal === 'SIGKILL') {
      this.hardKill(entry);
      return true;
    }
    this.opts.backend.signal(entry.target, processId, 'SIGTERM').catch(err => {
      this.opts.logger.warn(`SIGTERM ${processId} failed: ${errorMessage(err)}`, { processId, signal: 'SIGTERM', err: errorMessage(err) });
    });
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = null;
        if (!entry.exited) this.hardKill(entry);
      }, graceMs);
      entry.killTimer.unref?.();
    }
    return true;
  }

  /**
   * Kills every process in the session's VM and waits until they have exited, but
   * no longer than killWaitMs after their SIGKILL: what is left then counts as ended.
   */
  async killSession(sessionId: string, graceMs = this.opts.defaultGraceMs): Promise<void> {
    const entries = this.inSession(sessionId);
    if (entries.length === 0) return;
    for (const entry of entries) this.kill(entry.processId, 'SIGTERM', graceMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs + this.opts.killWaitMs);
    });
    await Promise.race([Promise.all(entries.map(e => e.handle.closed)), limit]);
    clearTimeout(timer);
    for (const entry of entries) this.forceEnd(entry, 'it did not end after SIGKILL');
  }

  /** Ends every process started up to `asOf` whose session's VM was not running then. */
  endLost(isRunning: (sessionId: string) => boolean, asOf = Date.now()): void {
    for (const entry of this.inSession()) {
      if (entry.startedAt <= asOf && !isRunning(entry.sessionId)) this.forceEnd(entry, "its session's VM is gone");
    }
  }

  /** The live processes in session VMs, of one session or of all. */
  list(sessionId?: string): ProcessInfo[] {
    return this.inSession(sessionId).map((e) => ({
      processId: e.processId, sessionId: e.sessionId, attached: isAttached(e), startedAt: new Date(e.startedAt).toISOString(),
    }));
  }

  /** The Claude processes nobody is attached to, of one session or of all, and what tells a forgotten one from one that works. */
  leftovers(sessionId?: string): LeftoverProcess[] {
    return this.inSession(sessionId).filter((e) => e.op === 'claude' && !isAttached(e) && !e.killRequested).map((e) => ({
      processId: e.processId, unattachedMs: Math.max(0, Date.now() - e.detachedAt), hadInput: e.hadInput, superseded: e.superseded, turnOver: e.turn.over, waiting: e.turn.waiting,
    }));
  }

  /** Whether a Claude process of the session is alive. */
  hasClaude(sessionId: string): boolean {
    return this.inSession(sessionId).some((e) => e.op === 'claude');
  }

  /** The sessions whose turn is not over: Claude is alive, its client has not ended its input, and nobody told it to end. */
  midTurn(): string[] {
    return this.inSession().filter((e) => e.op === 'claude' && !e.stdinEnded && !e.killRequested).map((e) => e.sessionId);
  }

  /**
   * Everything that runs, transfers that need no session included: the updater waits for all of it, unless it was asked not to.
   * Not the desktops' connections to the turn host, which last as long as the desktops do.
   */
  get running(): number {
    return [...this.processes.values()].filter((e) => e.op !== 'host').length;
  }

  private inSession(sessionId?: string): ProcessEntry[] {
    return [...this.processes.values()].filter((e) => runsInSession(e.op) && (sessionId === undefined || e.sessionId === sessionId));
  }

  private byChannel(channelId: number): ProcessEntry | undefined {
    const processId = this.channels.get(channelId);
    return processId === undefined ? undefined : this.processes.get(processId);
  }

  private unbind(entry: ProcessEntry): void {
    if (entry.channelId !== null) this.channels.delete(entry.channelId);
    entry.channelId = null;
    entry.detachedAtOffset = entry.buffer.endOffset;
    entry.detachedAt = Date.now();
    this.clearTtl(entry);
    if (endsWithChannel(entry.op)) {
      this.kill(entry.processId);
      return;
    }
    entry.ttlTimer = setTimeout(() => {
      entry.ttlTimer = null;
      this.opts.logger.info(`detached TTL expired for ${entry.processId}`, { processId: entry.processId, ttlMs: this.opts.detachedTtlMs });
      this.kill(entry.processId);
    }, this.opts.detachedTtlMs);
    entry.ttlTimer.unref?.();
  }

  private clearTtl(entry: ProcessEntry): void {
    if (entry.ttlTimer) clearTimeout(entry.ttlTimer);
    entry.ttlTimer = null;
  }

  private hardKill(entry: ProcessEntry): void {
    if (entry.target === null) {
      entry.handle.killLocal();
      return;
    }
    this.opts.backend.signal(entry.target, entry.processId, 'SIGKILL').catch(err => {
      // The PID file may not exist yet; killing the local exec client is the last resort.
      this.opts.logger.warn(`SIGKILL ${entry.processId} failed (${errorMessage(err)}); killing exec client`, { processId: entry.processId, signal: 'SIGKILL', err: errorMessage(err) });
      entry.handle.killLocal();
    });
  }

  private forceEnd(entry: ProcessEntry, reason: string): void {
    if (entry.exited) return;
    this.opts.logger.warn(`${entry.op} ${entry.processId} counts as ended: ${reason}`, { processId: entry.processId, op: entry.op, sessionId: entry.sessionId, reason });
    entry.handle.killLocal();
    this.onExit(entry, { code: null, signal: 'SIGKILL' });
  }

  private wire(entry: ProcessEntry): void {
    const { handle } = entry;
    const { sink } = this.opts;
    const logErr = (what: string) => (err: Error) => this.opts.logger.warn(`${what} error for ${entry.processId}: ${err.message}`, { processId: entry.processId, stream: what, err: err.message });
    // EPIPE on stdin after the process exited must not take the daemon down.
    handle.stdin.on('error', logErr('stdin'));
    handle.stdout.on('error', logErr('stdout'));
    handle.stderr.on('error', logErr('stderr'));
    // A file is read much faster than a connection carries it. Queued whole, it would
    // hold up every session's output and the pings behind it.
    const pace = (): void => {
      if (entry.channelId === null || !sink.congested?.()) return void handle.stdout.resume();
      setTimeout(pace, CONGESTED_WAIT_MS);
    };
    handle.stdout.on('data', (chunk: Buffer) => {
      if (entry.exited) return;
      if (entry.op === 'claude') entry.turn.output(chunk);
      if (entry.local) {
        entry.local.stdout(chunk);
        return;
      }
      if (entry.channelId !== null) sink.sendData(entry.channelId, STREAM_STDOUT, chunk);
      if (!endsWithChannel(entry.op)) {
        entry.buffer.append(chunk);
      } else if (sink.congested?.()) {
        handle.stdout.pause();
        pace();
      }
    });
    handle.stderr.on('data', (chunk: Buffer) => {
      if (entry.local && !entry.exited) entry.local.stderr(chunk);
      // Stderr is not buffered while detached.
      if (entry.channelId !== null && !entry.exited) sink.sendData(entry.channelId, STREAM_STDERR, chunk);
    });
    handle.closed.then(status => {
      if (entry.exited) return;
      this.onExit(entry, translateExit(status, entry.killRequested));
      if (entry.target) this.opts.backend.cleanup(entry.target, entry.processId);
    });
  }

  private onExit(entry: ProcessEntry, exit: ExitStatus): void {
    entry.exited = true;
    this.clearTtl(entry);
    if (entry.killTimer) clearTimeout(entry.killTimer);
    entry.killTimer = null;
    const { channelId, processId, op } = entry;
    if (channelId !== null) this.channels.delete(channelId);
    this.processes.delete(processId);
    if (entry.local) entry.local.exit(exit);
    else this.opts.sink.send({ type: 'exit', channelId, processId, ...exit });
    this.opts.logger.info(`exited ${processId} ${op}`, { processId, op, ...exit });
    if (!entry.local && !endsWithChannel(op)) this.keepResult(entry, exit);
    if (op === 'claude') this.opts.onClaudeExit(entry.sessionId);
    this.opts.onChange();
  }

  private keepResult(entry: ProcessEntry, exit: ExitStatus): void {
    const { processId, sessionId, buffer, detachedAtOffset } = entry;
    const { uncollectedMs, collectedMs, totalBytes } = this.opts.results;
    this.keepFor({ processId, sessionId, buffer, detachedAtOffset, exit }, entry.channelId === null ? uncollectedMs : collectedMs);
    let bytes = [...this.results.values()].reduce((n, r) => n + r.buffer.size, 0);
    for (const oldest of this.results.values()) {
      if (bytes <= totalBytes) break;
      bytes -= oldest.buffer.size;
      this.dropResult(oldest);
    }
  }

  private keepFor(result: ProcessResult, ms: number): void {
    clearTimeout(result.timer);
    result.timer = setTimeout(() => this.dropResult(result), ms);
    result.timer.unref?.();
    this.results.set(result.processId, result);
  }

  private dropResult(result: ProcessResult): void {
    clearTimeout(result.timer);
    this.results.delete(result.processId);
  }
}

function isAttached(entry: ProcessEntry): boolean {
  return entry.channelId !== null || entry.local !== null;
}

/** What to resend for an attach; see ProcessManager.attach(). Throws for an offset the process never reached. */
function planReplay(buffer: ReplayBuffer, detachedAtOffset: number | null, resumeFromOffset?: number): { info: ReplayInfo; replay: Buffer } {
  if (resumeFromOffset !== undefined && (!Number.isSafeInteger(resumeFromOffset) || resumeFromOffset < 0 || resumeFromOffset > buffer.endOffset)) {
    throw new DaemonError('bad_request', `resumeFromOffset ${resumeFromOffset} is outside 0..${buffer.endOffset}`);
  }
  let from: number | null;
  if (resumeFromOffset !== undefined && resumeFromOffset >= buffer.startOffset) {
    from = resumeFromOffset;
  } else {
    const since = detachedAtOffset ?? buffer.endOffset;
    from = resumeFromOffset === undefined && since >= buffer.startOffset ? buffer.lineStartAtOrBefore(since) : null;
  }
  // Wanted output was evicted: start at the oldest retained line start and say so.
  // The client drops its partial line on a gap, so a gap replay never starts mid-line;
  // only while the sole retained data is the tail of one over-cap line is there no line start.
  const gap = from === null;
  if (from === null) from = buffer.firstLineStart() ?? buffer.startOffset;
  const replay = buffer.readFrom(from);
  return { info: { replayFromOffset: from, replayedBytes: replay.length, gap }, replay };
}

/**
 * `docker exec` reports a signal death inside the container as exit code 128+n.
 * When the daemon itself sent the signal, report it as a signal.
 */
function translateExit(status: ExitStatus, killRequested: boolean): ExitStatus {
  if (killRequested && status.signal === null) {
    if (status.code === 143) return { code: null, signal: 'SIGTERM' };
    if (status.code === 137) return { code: null, signal: 'SIGKILL' };
  }
  return status;
}
