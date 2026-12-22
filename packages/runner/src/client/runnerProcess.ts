// A Claude Code process on a runner, seen through a control server channel. Satisfies the
// Agent SDK's SpawnedProcess. The disconnect rule (README) is enforced here:
// ending stdin sends `eof`; losing the socket or the runner only detaches, and the
// process reattaches by processId when the control server and runner are back.
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { STREAM_STDERR, STREAM_STDOUT, type ChannelOp, type ChannelOpArgs, type RunnerInfo, type StreamTag } from '../protocol/messages.ts';
import { isPackedOp, takesEnv } from '../protocol/transfer.ts';
import { ControlClientError, RunnerProcessError, type RunnerProcessErrorCode } from './errors.ts';
import type { ChannelSink, ControlClient, OpenedInfo, OpenRequest } from './controlClient.ts';

export interface OpenProcessOptions {
  runnerId: string;
  sessionId: string;
  /**
   * What the channel runs (default `claude`). Other ops ignore args/env, stream
   * raw bytes (no line gating), succeed with exit code 0, fail with
   * `output_gap` if a reattach lost part of their stdout, and fail with
   * `stdin_lost` instead of reattaching if the channel drops after stdin was sent
   * (except when the runner went offline: the daemon kills such an op itself).
   */
  op?: ChannelOp;
  opArgs?: ChannelOpArgs;
  /** Passed to `claude` unchanged. Ignored when attaching and for non-claude ops. Default []. */
  args?: string[];
  /** The process's whole environment; nothing is inherited from the runner. Ignored when attaching and for ops that take none (takesEnv). Default {}. */
  env?: Record<string, string>;
  /** Defaults to the session's workspace directory on the runner. */
  cwd?: string;
  /** Attach to this live process instead of spawning one. */
  attachProcessId?: string;
}

export type DetachReason = 'runner_offline' | 'requested' | 'disconnected';

export interface RunnerProcessEvents {
  /** The runner reported the process exited. stdout has already ended. */
  exit: [code: number | null, signal: NodeJS.Signals | null];
  /** The process can no longer be driven from here (see RunnerProcessError codes). No `exit` follows. */
  error: [error: Error];
  /** A channel opened: the first spawn/attach and every reattach. */
  opened: [info: OpenedInfo];
  /** The channel dropped but the process is still alive; a reattach is pending. */
  detached: [info: { reason: DetachReason }];
  /**
   * The runner no longer had stdout from `expectedOffset`; replay resumed at `replayFromOffset`
   * (a line boundary) and any partial line held here was dropped. Emitted before `reattached`.
   */
  gap: [info: { replayFromOffset: number; expectedOffset: number }];
  /** Reattached after a detach. Run `query.reinitialize()` to recover prompts lost in the gap. */
  reattached: [info: { processId: string; replayedBytes: number; replayFromOffset: number; gap: boolean }];
}

type State = 'opening' | 'attached' | 'detached' | 'reattaching' | 'exited' | 'failed';

/** Stderr is diagnostics only; past this much unread data, further stderr is dropped. */
const STDERR_UNREAD_CAP = 1024 * 1024;

export class RunnerProcess extends EventEmitter<RunnerProcessEvents> implements ChannelSink {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Diagnostics only; not part of SpawnedProcess. Not replayed after a reattach. */
  readonly stderr: Readable;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly op: ChannelOp;

  private readonly client: ControlClient;
  private readonly openRequest: OpenRequest;
  private state: State = 'opening';
  private hasOpened = false;
  private currentChannelId: number | null = null;
  private currentProcessId: string | null;
  private killedFlag = false;
  private exitCodeValue: number | null = null;
  private signalCodeValue: NodeJS.Signals | null = null;
  private pendingKill: 'SIGTERM' | 'SIGKILL' | null = null;
  /** Stdout offset (bytes from the process's start) of the next byte the runner sends; resumeFromOffset on reattach. */
  private stdoutOffset = 0;
  /** A trailing partial stdout line, held until its newline so the SDK only sees whole lines. */
  private partialLine: Buffer = Buffer.alloc(0);
  /** A stdin chunk whose write callback is held until a channel is up; the Writable buffers the rest in order. */
  private heldWrite: { chunk: Buffer; callback: (error?: Error | null) => void } | null = null;
  /** stdin.end() arrived while the channel was down; eof goes out after reattach. */
  private heldFinal: ((error?: Error | null) => void) | null = null;
  /** Stdin bytes went out on a channel. A non-claude op then fails with `stdin_lost` if the channel drops. */
  private stdinSent = false;

  constructor(client: ControlClient, options: OpenProcessOptions) {
    super();
    this.client = client;
    this.runnerId = options.runnerId;
    this.sessionId = options.sessionId;
    this.op = options.op ?? 'claude';
    this.currentProcessId = options.attachProcessId ?? null;
    const attaching = options.attachProcessId !== undefined;
    const isClaude = this.op === 'claude';
    this.openRequest = {
      runnerId: options.runnerId,
      sessionId: options.sessionId,
      ...(!attaching && !isClaude ? { op: this.op, ...(options.opArgs !== undefined ? { opArgs: options.opArgs } : {}) } : {}),
      // An attach never re-sends the spawn environment (it carries the OAuth token).
      args: attaching || !isClaude ? [] : (options.args ?? []),
      env: attaching || !takesEnv(this.op) ? {} : (options.env ?? {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.attachProcessId !== undefined ? { attachProcessId: options.attachProcessId } : {}),
    };
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => this.writeStdin(chunk, callback),
      final: (callback) => this.finalStdin(callback),
    });
    client.on('connected', this.onConnected);
    client.on('disconnected', this.onDisconnected);
    client.on('runner_status', this.onRunnerStatus);
    client.on('closed', this.onClientClosed);
    client._openChannel(this.openRequest, this);
  }

  get killed(): boolean {
    return this.killedFlag;
  }
  get exitCode(): number | null {
    return this.exitCodeValue;
  }
  get signalCode(): NodeJS.Signals | null {
    return this.signalCodeValue;
  }
  /** Known once the first `opened` arrives (or from attachProcessId). Persist it to reattach later. */
  get processId(): string | null {
    return this.currentProcessId;
  }
  get channelId(): number | null {
    return this.currentChannelId;
  }
  /** Stdout bytes received so far, as a process offset (what a reattach resumes from). */
  get stdoutBytesReceived(): number {
    return this.stdoutOffset;
  }

  /**
   * Ask the runner to kill the process (`process.kill` RPC) and mark it killed. Does
   * not wait. SIGKILL is passed through; every other signal becomes SIGTERM.
   * Before the process id is known the kill is sent as soon as `opened` arrives.
   * Returns false, and sends nothing, once the process exited or this object
   * stopped owning it (e.g. `replaced`), so cleanup cannot kill a process another
   * client now drives.
   */
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.isFinished()) return false;
    this.killedFlag = true;
    const killSignal = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
    if (this.currentProcessId === null) {
      if (this.pendingKill !== 'SIGKILL') this.pendingKill = killSignal;
      return true;
    }
    this.sendKill(this.currentProcessId, killSignal);
    return true;
  }

  // ---------- ChannelSink (called by ControlClient) ----------

  /** @internal */
  _onOpened(info: OpenedInfo): void {
    if (this.isFinished()) {
      this.client._unbindChannel(info.channelId, this);
      return;
    }
    const isReattach = this.hasOpened;
    if (info.gap && isReattach && this.op !== 'claude') {
      // A tar or bundle with a hole in it is worthless; there is no reinitialize() for bytes.
      this.client._unbindChannel(info.channelId, this);
      return this.fail('output_gap', `${this.op} output between offsets ${this.stdoutOffset} and ${info.replayFromOffset} was lost during a reattach`);
    }
    this.hasOpened = true;
    this.state = 'attached';
    this.currentChannelId = info.channelId;
    this.currentProcessId = info.processId;
    const expectedOffset = this.stdoutOffset;
    // Exact resume: equal to what we asked for. Gap or first attach: where the replay starts.
    this.stdoutOffset = info.replayFromOffset;
    if (info.gap) this.partialLine = Buffer.alloc(0); // never splice a line across the gap
    this.emit('opened', info);
    if (info.gap) this.emit('gap', { replayFromOffset: info.replayFromOffset, expectedOffset });
    if (this.pendingKill) {
      const signal = this.pendingKill;
      this.pendingKill = null;
      this.sendKill(info.processId, signal);
    }
    this.flushStdin();
    if (isReattach) {
      this.emit('reattached', { processId: info.processId, replayedBytes: info.replayedBytes, replayFromOffset: info.replayFromOffset, gap: info.gap });
    }
  }

  /** @internal */
  _onOpenFailed(error: ControlClientError): void {
    if (this.state !== 'opening' && this.state !== 'reattaching') return;
    if (error.code === 'closed') return this.fail('client_closed', 'control client closed');
    if (this.currentProcessId === null) {
      // A spawn. Resending after a lost reply could start a second CLI.
      if (error.code === 'disconnected') return this.fail('spawn_interrupted', 'control server connection lost while spawning; process state unknown');
      return this.fail(error.code, `open failed: ${error.message}`);
    }
    // Attaching is idempotent, so transient failures just wait for the next chance.
    if (error.code === 'disconnected' || error.code === 'runner_offline') {
      this.state = 'detached';
      if (error.code === 'runner_offline' || !this.client.isConnected) return;
      return this.reattach();
    }
    if (error.code === 'not_found') return this.fail('process_gone', `process ${this.currentProcessId} is gone (exited or reaped while detached)`);
    this.fail(error.code, `reattach failed: ${error.message}`);
  }

  /** @internal */
  _onData(stream: StreamTag, payload: Buffer): void {
    if (stream === STREAM_STDOUT) {
      this.stdoutOffset += payload.length;
      if (this.op !== 'claude') {
        this.stdout.push(Buffer.from(payload)); // binary op output: no line gating
        return;
      }
      const pending = this.partialLine.length ? Buffer.concat([this.partialLine, payload]) : payload;
      const end = pending.lastIndexOf(0x0a) + 1;
      if (end > 0) this.stdout.push(pending.subarray(0, end));
      this.partialLine = Buffer.from(pending.subarray(end));
    } else if (stream === STREAM_STDERR && this.stderr.readableLength < STDERR_UNREAD_CAP) this.stderr.push(payload);
  }

  /** @internal */
  _onExit(code: number | null, signal: string | null): void {
    if (this.isFinished()) return;
    this.state = 'exited';
    this.exitCodeValue = code;
    this.signalCodeValue = signal as NodeJS.Signals | null;
    if (this.partialLine.length) this.stdout.push(this.partialLine); // the CLI's last, unterminated output
    this.partialLine = Buffer.alloc(0);
    this.teardown();
    this.emit('exit', code, this.signalCodeValue);
  }

  /** @internal */
  _onDetached(reason: 'runner_offline' | 'replaced' | 'requested'): void {
    if (this.isFinished()) return;
    this.currentChannelId = null;
    if (reason === 'replaced') {
      return this.fail('replaced', `another client attached to process ${this.currentProcessId}`);
    }
    // runner_offline: the daemon itself kills an op whose stdin had not ended, so waiting for the
    // runner and reattaching settles it as process_gone, and the caller's retry runs with the runner back.
    if (reason !== 'runner_offline' && this.failIfStdinLost()) return;
    this.state = 'detached';
    this.emit('detached', { reason });
    // We never send `detach`, so 'requested' means the control server released us while the runner is up.
    if (reason === 'requested' && this.client.isConnected) this.reattach();
  }

  // ---------- connection events ----------

  private readonly onConnected = (): void => {
    if (this.state === 'detached') this.reattach();
  };

  private readonly onDisconnected = (): void => {
    if (this.state !== 'attached') return; // opening/reattaching settle through _onOpenFailed
    this.currentChannelId = null;
    if (this.failIfStdinLost()) return;
    this.state = 'detached';
    this.emit('detached', { reason: 'disconnected' });
  };

  private readonly onRunnerStatus = (runner: RunnerInfo): void => {
    if (this.state === 'detached' && runner.runnerId === this.runnerId && runner.online && this.client.isConnected) this.reattach();
  };

  private readonly onClientClosed = (): void => {
    this.fail('client_closed', 'control client closed');
  };

  // ---------- internals ----------

  private reattach(): void {
    if (this.currentProcessId === null) return;
    this.state = 'reattaching';
    this.client._openChannel(
      { runnerId: this.runnerId, sessionId: this.sessionId, args: [], env: {}, attachProcessId: this.currentProcessId, resumeFromOffset: this.stdoutOffset },
      this,
    );
  }

  private sendKill(processId: string, signal: 'SIGTERM' | 'SIGKILL'): void {
    this.client.rpc(this.runnerId, 'process.kill', { processId, signal }).catch((error: unknown) => {
      // The reply was lost with the socket; rpc() waits for the reconnect, so try again.
      if (error instanceof ControlClientError && error.code === 'disconnected' && !this.isFinished()) this.sendKill(processId, signal);
    });
  }

  /**
   * A non-claude op's stdin (a bundle, a tar) is not replayed after a reattach, and
   * bytes in flight on the lost channel may never have arrived, so the op would wait
   * forever on a truncated input. Fail it so the caller re-runs it with fresh input,
   * and kill the orphan. The kill goes out on reconnect; if the runner is offline it
   * is refused and the runner reaps the detached process itself.
   */
  private failIfStdinLost(): boolean {
    // port.forward handles `detached` itself: it closes its mux and kills the op.
    if (this.op === 'claude' || this.op === 'port.forward' || !this.stdinSent) return false;
    if (this.currentProcessId !== null) this.sendKill(this.currentProcessId, 'SIGKILL');
    this.fail('stdin_lost', `${this.op} lost its channel after stdin was sent; its input may be incomplete`);
    return true;
  }

  private writeStdin(chunk: Buffer, callback: (error?: Error | null) => void): void {
    if (this.isFinished()) return callback(); // like writing to a dead child: dropped
    if (this.state === 'attached' && this.currentChannelId !== null && this.client._sendStdin(this.currentChannelId, chunk, !isPackedOp(this.op))) {
      this.stdinSent = true;
      // Backpressure: the Writable sends its next chunk only once the socket has caught up.
      return this.client._whenDrained(callback);
    }
    this.heldWrite = { chunk, callback };
  }

  private finalStdin(callback: (error?: Error | null) => void): void {
    if (this.isFinished()) return callback(); // never eof a process we no longer own
    if (this.state === 'attached' && this.currentChannelId !== null && this.client._sendEof(this.currentChannelId)) {
      return callback();
    }
    this.heldFinal = callback;
  }

  private flushStdin(): void {
    const channelId = this.currentChannelId;
    if (channelId === null) return;
    const held = this.heldWrite;
    if (held) {
      if (!this.client._sendStdin(channelId, held.chunk, !isPackedOp(this.op))) return;
      this.heldWrite = null;
      this.stdinSent = true;
      this.client._whenDrained(held.callback); // the Writable then feeds its buffered chunks straight through writeStdin
    }
    const final = this.heldFinal;
    if (final && this.state === 'attached' && this.client._sendEof(channelId)) {
      this.heldFinal = null;
      final();
    }
  }

  private isFinished(): boolean {
    return this.state === 'exited' || this.state === 'failed';
  }

  private fail(code: RunnerProcessErrorCode, message: string): void {
    if (this.isFinished()) return;
    this.state = 'failed';
    this.teardown();
    if (this.listenerCount('error') > 0) this.emit('error', new RunnerProcessError(code, message));
  }

  private teardown(): void {
    this.client.off('connected', this.onConnected);
    this.client.off('disconnected', this.onDisconnected);
    this.client.off('runner_status', this.onRunnerStatus);
    this.client.off('closed', this.onClientClosed);
    if (this.currentChannelId !== null) this.client._unbindChannel(this.currentChannelId, this);
    this.currentChannelId = null;
    this.pendingKill = null;
    const held = this.heldWrite;
    const final = this.heldFinal;
    this.heldWrite = null;
    this.heldFinal = null;
    held?.callback();
    final?.();
    this.stdout.push(null);
    this.stderr.push(null);
  }
}
