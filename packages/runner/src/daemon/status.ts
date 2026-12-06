// The daemon's status file, read by the updater (installer/update-runner.sh) to decide
// whether the runner is idle and whether a freshly restarted daemon reached the
// control server. Written atomically (temp file + rename) on connect, disconnect,
// process start and exit, and every 30 s; the updater treats a file older than 90 s
// as a dead daemon.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';

export const DEFAULT_STATUS_FILE = '/run/nimbalyst-runner/status.json';

export interface DaemonStatus {
  /** The release this daemon runs (the bundle's VERSION file), or `dev` for a source install. */
  version: string;
  pid: number;
  /** True between a control server welcome and the socket closing. */
  connected: boolean;
  /** Claude CLI processes and channel ops, attached or detached. */
  runningProcesses: number;
  /** Control server RPCs still being handled (a session.create can take minutes). */
  activeRpcs: number;
  updatedAt: string;
}

export interface StatusFileOptions {
  path: string;
  version: string;
  state: () => Pick<DaemonStatus, 'connected' | 'runningProcesses' | 'activeRpcs'>;
  intervalMs?: number;
  pid?: number;
  now?: () => Date;
  logger?: Logger;
}

/** The bundle's VERSION file next to `src/`, or `dev` when there is none (a source checkout). */
export function readReleaseVersion(versionFile: URL | string): string {
  try {
    const version = readFileSync(versionFile, 'utf8').trim();
    return version || 'dev';
  } catch {
    return 'dev';
  }
}

export class StatusFile {
  private readonly opts: Required<StatusFileOptions>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failing = false;

  constructor(opts: StatusFileOptions) {
    this.opts = { intervalMs: 30_000, pid: process.pid, now: () => new Date(), logger: noopLogger, ...opts };
  }

  start(): void {
    this.write();
    if (this.timer) return;
    this.timer = setInterval(() => this.write(), this.opts.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Writes the current status. Never throws: a status file problem must not take the daemon down. */
  write(): void {
    const { path, version, pid } = this.opts;
    try {
      const status: DaemonStatus = { version, pid, ...this.opts.state(), updatedAt: this.opts.now().toISOString() };
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o644 });
      renameSync(tmp, path);
      if (this.failing) this.opts.logger.info(`status file ${path} written again`, { path });
      this.failing = false;
    } catch (err) {
      // Logged once per failure streak, not every 30 s.
      if (!this.failing) this.opts.logger.warn(`cannot write status file ${path}: ${errorMessage(err)}`, { path, err: errorMessage(err) });
      this.failing = true;
    }
  }
}
