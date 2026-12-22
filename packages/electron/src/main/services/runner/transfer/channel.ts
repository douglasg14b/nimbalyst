/**
 * Runs one transfer over a control server channel to completion: input to the
 * op's stdin, its stdout to a consumer, one retry when the channel is lost, and
 * one log line with the bytes it moved. A transfer may take as long as it needs,
 * but fails when nothing moves: no bytes either way and no word from the runner.
 */
import { Transform, type Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { OpenProcessOptions } from '@nimbalyst/runner/client';
import type { TransferOp } from '@nimbalyst/runner/protocol';
import type { RunnerControlPort, RunnerLog } from '../RunnerService';

export interface TransferRequest {
  client: RunnerControlPort;
  runnerId: string;
  /** Names the channel. Ops on the runner's stores need no session behind it. */
  sessionId: string;
  op: TransferOp;
  opArgs?: OpenProcessOptions['opArgs'];
  /** Reaches only the ops that take one (takesEnv in the protocol). */
  env?: Record<string, string>;
  /** See TransferTarget; absent for the ops of older runners. */
  transferVersion?: number;
  /** A factory, since a retry reads the input again from the start. */
  input?: () => Readable;
  /** Called once per attempt; without it the output is drained. */
  consume?: (stdout: Readable) => Promise<unknown>;
}

export interface TransferChannelDeps {
  log: RunnerLog;
  /** How long nothing may move; tests shorten it. */
  stallMs?: number;
}

/** Channel loss: the op is run again once (runner README rev 3). Not a clean non-zero exit. */
const RETRYABLE_CODES = new Set(['output_gap', 'stdin_lost', 'process_gone', 'spawn_interrupted', 'replaced', 'runner_offline', 'disconnected']);
/** For the ops that report git's progress while they work. */
const STALL_MS = 2 * 60_000;
const REPORTS_PROGRESS: ReadonlySet<TransferOp> = new Set(['git.push', 'repo.fetch']);
/** For the others, which may be silent for minutes: skill installs, a workspace with large new files, an older runner. */
const SILENT_STALL_MS = 10 * 60_000;
const STDERR_TAIL = 2000;
const PROGRESS_LINE = /\d+% \(\d+\/\d+\)|^(remote: )?(Enumerating|Counting|Compressing|Total) /;

/** The runner's last words, for an error: without git's progress lines. */
function lastWords(stderr: string): string {
  const lines = stderr.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line && !PROGRESS_LINE.test(line));
  return lines.length ? `: ${lines.slice(-4).join('; ')}` : '';
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function counter(onBytes: (bytes: number) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      onBytes(chunk.length);
      callback(null, chunk);
    },
  });
}

export class TransferChannel {
  constructor(private readonly deps: TransferChannelDeps) {}

  /** Resolves on exit code 0; anything else rejects, with the runner's `exitCode` when the op itself failed. */
  async run(request: TransferRequest): Promise<void> {
    try {
      await this.attempt(request);
    } catch (error) {
      if (!RETRYABLE_CODES.has(String((error as { code?: unknown }).code))) throw error;
      this.deps.log.warn(`[runner] ${message(error)}; running ${request.op} again`);
      await this.attempt(request);
    }
  }

  private async attempt({ client, runnerId, sessionId, op, opArgs, env, transferVersion = 0, input, consume }: TransferRequest): Promise<void> {
    const label = `${op} on runner ${runnerId}`;
    const startedAt = Date.now();
    let sent = 0;
    let received = 0;
    let stderr = '';
    const process = client.openProcess({ runnerId, sessionId, op, ...(opArgs ? { opArgs } : {}), args: [], env: env ?? {} });

    const stallMs = this.deps.stallMs ?? (transferVersion >= 1 && REPORTS_PROGRESS.has(op) ? STALL_MS : SILENT_STALL_MS);
    let stalled = (): void => {};
    const timer = setTimeout(() => stalled(), stallMs);
    const moved = () => { timer.refresh(); };
    process.stderr?.on('data', (chunk: Buffer) => {
      moved();
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    const exited = new Promise<void>((resolve, reject) => {
      stalled = () => {
        process.kill('SIGKILL');
        reject(new Error(`${label} was stopped: nothing moved for ${Math.round(stallMs / 1000)} s${lastWords(stderr)}`));
      };
      process.once('error', (error) => {
        reject(Object.assign(new Error(`${label} failed: ${message(error)}`), { code: (error as { code?: unknown }).code }));
      });
      process.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`${label} failed (exit ${code ?? signal ?? 'unknown'})${lastWords(stderr)}`), { exitCode: code }));
      });
    });
    const output = counter((bytes) => { received += bytes; moved(); });
    const fed = input ? pipeline(input(), counter((bytes) => { sent += bytes; moved(); }), process.stdin) : Promise.resolve(process.stdin.end());
    const piped = pipeline(process.stdout, output);
    const consumed = consume ? consume(output) : Promise.resolve(output.resume());
    try {
      await Promise.all([exited, fed, piped, consumed]);
    } catch (error) {
      // Release this attempt's streams before a retry reuses the same files.
      process.stdin.destroy();
      process.stdout.destroy();
      await Promise.allSettled([fed, piped, consumed]);
      throw error;
    } finally {
      clearTimeout(timer);
      this.deps.log.info(`[runner] ${sessionId}: ${op} sent ${formatBytes(sent)}, received ${formatBytes(received)} in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
    }
  }
}
