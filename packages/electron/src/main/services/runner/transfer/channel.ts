/**
 * Runs one transfer over a control server channel to completion: input to the
 * op's stdin, its stdout to a consumer, one retry when the channel is lost, a
 * time limit, and one log line with the bytes it moved.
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
  /** A factory, since a retry reads the input again from the start. */
  input?: () => Readable;
  /** Called once per attempt; without it the output is drained. */
  consume?: (stdout: Readable) => Promise<unknown>;
}

export interface TransferChannelDeps {
  log: RunnerLog;
  /** Upper bound for one attempt. */
  timeoutMs?: number;
}

/** Channel loss: the op is run again once (runner README rev 3). Not a clean non-zero exit. */
const RETRYABLE_CODES = new Set(['output_gap', 'stdin_lost', 'process_gone', 'spawn_interrupted', 'replaced', 'runner_offline', 'disconnected']);
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** How much of the runner's stderr an error quotes. */
const STDERR_TAIL = 500;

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

  private async attempt({ client, runnerId, sessionId, op, opArgs, input, consume }: TransferRequest): Promise<void> {
    const label = `${op} on runner ${runnerId}`;
    const startedAt = Date.now();
    let sent = 0;
    let received = 0;
    let stderr = '';
    const process = client.openProcess({ runnerId, sessionId, op, ...(opArgs ? { opArgs } : {}), args: [], env: {} });
    process.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL); });

    const exited = new Promise<void>((resolve, reject) => {
      const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        process.kill('SIGKILL');
        reject(new Error(`${label} did not finish within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      process.once('error', (error) => {
        clearTimeout(timer);
        reject(Object.assign(new Error(`${label} failed: ${message(error)}`), { code: (error as { code?: unknown }).code }));
      });
      process.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else {
          const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
          reject(Object.assign(new Error(`${label} failed (exit ${code ?? signal ?? 'unknown'})${detail}`), { exitCode: code }));
        }
      });
    });
    const output = counter((bytes) => { received += bytes; });
    const fed = input ? pipeline(input(), counter((bytes) => { sent += bytes; }), process.stdin) : Promise.resolve(process.stdin.end());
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
      this.deps.log.info(`[runner] ${sessionId}: ${op} sent ${formatBytes(sent)}, received ${formatBytes(received)} in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
    }
  }
}
