// Runs host commands (docker, git, devcontainer) with argv arrays only. Never a
// shell string on the runner side.
import { execFile } from 'node:child_process';

import { DaemonError } from './errors.ts';

export interface CommandResult {
  /** Exit code, or null when the command could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Written to the command's stdin, which is then closed. */
  input?: string;
  /** Gets stderr as it arrives; the result still holds all of it. */
  onStderr?: (chunk: string) => void;
}

export type CommandRunner = (cmd: string, args: string[], opts?: CommandOptions) => Promise<CommandResult>;

export const runCommand: CommandRunner = (cmd, args, opts = {}) =>
  new Promise(resolve => {
    const child = execFile(
      cmd,
      args,
      { env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        let code: number | null = 0;
        let errText = String(stderr);
        if (err) {
          const raw = (err as { code?: unknown }).code;
          code = typeof raw === 'number' ? raw : null;
          if (code === null) errText = `${errText}${errText ? '\n' : ''}${err.message}`;
        }
        resolve({ code, stdout: String(stdout), stderr: errText });
      },
    );
    const { onStderr } = opts;
    if (onStderr) child.stderr?.on('data', (chunk) => onStderr(String(chunk)));
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => {}); // a command that exits early must not crash the daemon with EPIPE
      child.stdin?.end(opts.input);
    }
  });

/** Throws an `internal` DaemonError naming `what` when the command did not exit 0. */
export function ensureOk(result: CommandResult, what: string): CommandResult {
  if (result.code !== 0) {
    const detail = result.stderr.trim().split('\n').slice(-5).join('\n');
    throw new DaemonError('internal', `${what} failed (exit ${result.code}): ${detail}`);
  }
  return result;
}
