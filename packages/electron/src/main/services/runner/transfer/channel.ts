/**
 * Runs one transfer over a control server channel: input to the op's stdin, its
 * stdout to a consumer, and one log line with the bytes it moved. A transfer may
 * take as long as it needs, but fails when nothing moves: no bytes either way and
 * no word from the runner.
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

const LOST_CODES = new Set(['interrupted', 'output_gap', 'process_gone', 'spawn_interrupted', 'replaced', 'runner_offline', 'disconnected', 'timeout']);

/** The connection failed the transfer, not the transfer itself: trying again can help. */
export function isChannelLost(error: unknown): boolean {
  return LOST_CODES.has(String((error as { code?: unknown } | null)?.code));
}

/** For repo.fetch, which reports git's progress all along, and save.fetch, which only reads a file. */
const STALL_MS = 2 * 60_000;
/**
 * For the others, which may look idle for minutes: skill installs, a workspace
 * with large new files, and an upload, whose last megabyte counts as sent once it
 * is queued here, long before a slow link has carried it.
 */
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

  /** `attempt`, and once more when its channel is lost. For ops that move no file by offset (resume.ts has those). */
  async run(request: TransferRequest): Promise<void> {
    try {
      await this.attempt(request);
    } catch (error) {
      if (!isChannelLost(error)) throw error;
      this.deps.log.warn(`[runner] ${message(error)}; running ${request.op} again`);
      await this.attempt(request);
    }
  }

  /** Resolves on exit code 0; anything else rejects, with the runner's `exitCode` when the op itself failed. */
  async attempt({ client, runnerId, sessionId, op, opArgs, env, input, consume }: TransferRequest): Promise<void> {
    const label = `${op} on runner ${runnerId}`;
    const startedAt = Date.now();
    let sent = 0;
    let received = 0;
    let stderr = '';
    const process = client.openProcess({ runnerId, sessionId, op, ...(opArgs ? { opArgs } : {}), args: [], env: env ?? {} });

    const stallMs = this.deps.stallMs ?? (op === 'repo.fetch' || op === 'save.fetch' ? STALL_MS : SILENT_STALL_MS);
    let stalled = (): void => {};
    const timer = setTimeout(() => stalled(), stallMs);
    const moved = () => { timer.refresh(); };
    process.stderr?.on('data', (chunk: Buffer) => {
      moved();
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    /** The process is over and its stdout has ended, so what arrived of it can still be read. */
    let over = false;
    const exited = new Promise<void>((resolve, reject) => {
      stalled = () => reject(new Error(`${label} was stopped: nothing moved for ${Math.round(stallMs / 1000)} s${lastWords(stderr)}`));
      process.once('error', (error) => {
        over = true;
        reject(Object.assign(new Error(`${label} failed: ${message(error)}`), { code: (error as { code?: unknown }).code }));
      });
      process.once('exit', (code, signal) => {
        over = true;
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
      // Release this attempt's streams before a retry reuses the same files, which then hold all that arrived.
      process.stdin.destroy();
      if (!over) {
        process.kill('SIGKILL');
        process.stdout.destroy();
      }
      await Promise.allSettled([fed, piped, consumed]);
      throw error;
    } finally {
      clearTimeout(timer);
      this.deps.log.info(`[runner] ${sessionId}: ${op} sent ${formatBytes(sent)}, received ${formatBytes(received)} in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
    }
  }
}
