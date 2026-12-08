// Live CLI processes on this runner and their binding to control server channels.
//
// The disconnect rule (README): `eof` closes the process's stdin; `detach` (or a
// lost control server connection) unbinds the channel but keeps the process running;
// `kill` signals it. A process detached for longer than the TTL is killed.
// Recent stdout is retained by offset at all times, so an attach can resume
// exactly where a client left off (README "Replay and resume").
import { randomUUID } from 'node:crypto';

import { STREAM_STDERR, STREAM_STDOUT, type ChannelOp, type ProcessInfo, type ReplayInfo, type RunnerToControl, type StreamTag } from '../protocol/messages.ts';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { DaemonError } from './errors.ts';
import type { ExecBackend, ExecHandle, ExecTarget, ExitStatus, KillSignal } from './exec.ts';
import { SMALL_REPLAY_BYTES, STDIN_OPS, type DataOp } from './ops.ts';
import { ReplayBuffer } from './replayBuffer.ts';

/** Where the process manager sends control messages and stdout/stderr bytes. */
export interface ProcessSink {
  send(msg: RunnerToControl): void;
  sendData(channelId: number, stream: StreamTag, payload: Buffer): void;
}

export interface ProcessManagerOptions {
  backend: ExecBackend;
  sink: ProcessSink;
  replayBufferBytes: number;
  detachedTtlMs: number;
  defaultGraceMs?: number;
  /** A process started or exited (the inventory's process counts changed). */
  onChange?: () => void;
  logger?: Logger;
}

/** A channel op (kit/git) that is already running; see ops.ts. */
export interface OpSpawnRequest {
  channelId: number;
  sessionId: string;
  op: DataOp;
  handle: ExecHandle;
}

export interface SpawnRequest {
  channelId: number;
  sessionId: string;
  target: ExecTarget;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

interface ProcessEntry {
  processId: string;
  sessionId: string;
  op: ChannelOp;
  /** The CLI's dev container; null for an op, which is stopped by killing its local handle. */
  target: ExecTarget | null;
  handle: ExecHandle;
  startedAt: string;
  channelId: number | null;
  buffer: ReplayBuffer;
  /** Stdout offset at the last detach; null while attached. */
  detachedAtOffset: number | null;
  stdinEnded: boolean;
  exited: boolean;
  killRequested: boolean;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

/** Replay is sent in slices so one frame never carries the whole buffer. */
const REPLAY_SLICE_BYTES = 256 * 1024;

export class ProcessManager {
  private readonly processes = new Map<string, ProcessEntry>();
  private readonly channels = new Map<number, string>();
  private readonly opts: Required<ProcessManagerOptions>;

  constructor(opts: ProcessManagerOptions) {
    this.opts = { defaultGraceMs: 5000, onChange: () => {}, logger: noopLogger, ...opts };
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

  /** Registers a started channel op like a process: same streaming, replay, detach and `exit`. */
  spawnOp(req: OpSpawnRequest): string {
    if (this.channels.has(req.channelId)) {
      req.handle.killLocal();
      throw new DaemonError('bad_request', `channel ${req.channelId} is already open`);
    }
    return this.register(randomUUID(), req.channelId, req.sessionId, req.op, null, req.handle);
  }

  private register(processId: string, channelId: number, sessionId: string, op: ChannelOp, target: ExecTarget | null, handle: ExecHandle): string {
    const req = { channelId, sessionId };
    const entry: ProcessEntry = {
      processId,
      sessionId,
      op,
      target,
      handle,
      startedAt: new Date().toISOString(),
      channelId: req.channelId,
      buffer: new ReplayBuffer((STDIN_OPS as readonly string[]).includes(op) ? Math.min(SMALL_REPLAY_BYTES, this.opts.replayBufferBytes) : this.opts.replayBufferBytes),
      detachedAtOffset: null,
      stdinEnded: false,
      exited: false,
      killRequested: false,
      ttlTimer: null,
      killTimer: null,
    };
    this.processes.set(processId, entry);
    this.channels.set(req.channelId, processId);
    this.opts.sink.send({ type: 'opened', channelId: req.channelId, processId, replayFromOffset: 0, replayedBytes: 0, gap: false });
    this.wire(entry);
    this.opts.logger.info(`spawned ${processId} ${op}`, { processId, op, sessionId: req.sessionId, channelId: req.channelId });
    this.opts.onChange();
    return processId;
  }

  /**
   * Binds `channelId` to a live process and sends `opened`, then the replay,
   * then live output. A channel already bound to the process is silently
   * unbound; the control server infers the replacement from `opened`.
   *
   * With `resumeFromOffset` the replay continues exactly from that offset, or,
   * if it was evicted, from the oldest retained line with `gap: true`. Without
   * it the replay is the stdout since the last detach, from the start of the
   * line in progress at that moment.
   */
  attach(channelId: number, processId: string, sessionId?: string, resumeFromOffset?: number): ReplayInfo {
    const entry = this.processes.get(processId);
    if (!entry || entry.exited || (sessionId !== undefined && entry.sessionId !== sessionId)) {
      throw new DaemonError('not_found', `no live process ${processId}`);
    }
    const bound = this.channels.get(channelId);
    if (bound !== undefined && bound !== processId) throw new DaemonError('bad_request', `channel ${channelId} is already open`);
    const { buffer } = entry;
    if (resumeFromOffset !== undefined && (!Number.isSafeInteger(resumeFromOffset) || resumeFromOffset < 0 || resumeFromOffset > buffer.endOffset)) {
      throw new DaemonError('bad_request', `resumeFromOffset ${resumeFromOffset} is outside 0..${buffer.endOffset}`);
    }

    let from: number | null;
    if (resumeFromOffset !== undefined && resumeFromOffset >= buffer.startOffset) {
      from = resumeFromOffset;
    } else {
      const since = entry.detachedAtOffset ?? buffer.endOffset;
      from = resumeFromOffset === undefined && since >= buffer.startOffset ? buffer.lineStartAtOrBefore(since) : null;
    }
    // Wanted output was evicted: start at the oldest retained line start and say so.
    // The client drops its partial line on a gap, so a gap replay never starts mid-line;
    // only while the sole retained data is the tail of one over-cap line is there no line start.
    const gap = from === null;
    if (from === null) from = buffer.firstLineStart() ?? buffer.startOffset;

    if (entry.channelId !== null && entry.channelId !== channelId) this.channels.delete(entry.channelId);
    this.clearTtl(entry);
    entry.channelId = channelId;
    entry.detachedAtOffset = null;
    this.channels.set(channelId, processId);
    const replay = buffer.readFrom(from);
    const info: ReplayInfo = { replayFromOffset: from, replayedBytes: replay.length, gap };
    this.opts.sink.send({ type: 'opened', channelId, processId, ...info });
    for (let off = 0; off < replay.length; off += REPLAY_SLICE_BYTES) {
      this.opts.sink.sendData(channelId, STREAM_STDOUT, replay.subarray(off, off + REPLAY_SLICE_BYTES));
    }
    this.opts.logger.info(`attached ${processId}`, { processId, channelId, from, replayedBytes: replay.length, gap });
    return info;
  }

  /** Client bytes for the process's stdin. Frames for an unknown channel are dropped. */
  stdin(channelId: number, payload: Buffer): void {
    const entry = this.byChannel(channelId);
    if (!entry || entry.stdinEnded || entry.exited) return;
    entry.handle.stdin.write(payload);
  }

  /** Session ended: close stdin so the CLI exits by itself. */
  eof(channelId: number): void {
    const entry = this.byChannel(channelId);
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
    for (const entry of this.processes.values()) {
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

  /** Kills every process of a session and waits until they have exited. */
  async killSession(sessionId: string, graceMs = this.opts.defaultGraceMs): Promise<void> {
    const entries = [...this.processes.values()].filter(e => e.sessionId === sessionId);
    for (const entry of entries) this.kill(entry.processId, 'SIGTERM', graceMs);
    await Promise.all(entries.map(e => e.handle.closed));
  }

  list(sessionId?: string): ProcessInfo[] {
    const out: ProcessInfo[] = [];
    for (const e of this.processes.values()) {
      if (sessionId !== undefined && e.sessionId !== sessionId) continue;
      out.push({ processId: e.processId, sessionId: e.sessionId, attached: e.channelId !== null, startedAt: e.startedAt });
    }
    return out;
  }

  private byChannel(channelId: number): ProcessEntry | undefined {
    const processId = this.channels.get(channelId);
    return processId === undefined ? undefined : this.processes.get(processId);
  }

  private unbind(entry: ProcessEntry): void {
    if (entry.channelId !== null) this.channels.delete(entry.channelId);
    entry.channelId = null;
    entry.detachedAtOffset = entry.buffer.endOffset;
    this.clearTtl(entry);
    if (!entry.stdinEnded && (STDIN_OPS as readonly string[]).includes(entry.op)) {
      // Stdin has no resume: input may have been lost in flight, so the op cannot finish correctly.
      this.opts.logger.warn(`${entry.op} ${entry.processId} detached before its input ended; killing it`, { processId: entry.processId, op: entry.op });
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

  private wire(entry: ProcessEntry): void {
    const { handle } = entry;
    const logErr = (what: string) => (err: Error) => this.opts.logger.warn(`${what} error for ${entry.processId}: ${err.message}`, { processId: entry.processId, stream: what, err: err.message });
    // EPIPE on stdin after the process exited must not take the daemon down.
    handle.stdin.on('error', logErr('stdin'));
    handle.stdout.on('error', logErr('stdout'));
    handle.stderr.on('error', logErr('stderr'));
    handle.stdout.on('data', (chunk: Buffer) => {
      entry.buffer.append(chunk);
      if (entry.channelId !== null) this.opts.sink.sendData(entry.channelId, STREAM_STDOUT, chunk);
    });
    handle.stderr.on('data', (chunk: Buffer) => {
      // Stderr is not buffered while detached.
      if (entry.channelId !== null) this.opts.sink.sendData(entry.channelId, STREAM_STDERR, chunk);
    });
    handle.closed.then(status => this.onExit(entry, status));
  }

  private onExit(entry: ProcessEntry, status: ExitStatus): void {
    if (entry.exited) return;
    entry.exited = true;
    this.clearTtl(entry);
    if (entry.killTimer) clearTimeout(entry.killTimer);
    entry.killTimer = null;
    const { code, signal } = translateExit(status, entry.killRequested);
    const channelId = entry.channelId;
    if (channelId !== null) this.channels.delete(channelId);
    this.processes.delete(entry.processId);
    this.opts.sink.send({ type: 'exit', channelId, processId: entry.processId, code, signal });
    if (entry.target) this.opts.backend.cleanup(entry.target, entry.processId);
    this.opts.logger.info(`exited ${entry.processId} ${entry.op}`, { processId: entry.processId, op: entry.op, code, signal });
    this.opts.onChange();
  }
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
