// The runner's own updater (installer/update-runner.sh), a systemd service beside the
// daemon. The daemon can start it and reports what it says of itself. What is installed
// is the updater's decision alone.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { errorMessage } from '../log/logger.ts';
import type { RunnerUpdateStatus } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';

/** STATE_DIR in update-runner.sh. */
export const DEFAULT_UPDATE_DIR = '/var/lib/nimbalyst-runner/update';
const UPDATE_UNIT = 'nimbalyst-runner-update.service';
const STATES: readonly string[] = ['checking', 'waiting', 'updating', 'updated', 'current', 'failed'] satisfies RunnerUpdateStatus['state'][];

export class Updater {
  /** The updater writes it at every step. */
  readonly statusFile: string;
  private readonly dir: string;
  private readonly run: CommandRunner;

  constructor(opts: { run: CommandRunner; dir?: string }) {
    this.run = opts.run;
    this.dir = opts.dir ?? DEFAULT_UPDATE_DIR;
    this.statusFile = join(this.dir, 'status.json');
  }

  /**
   * Starts the updater. force: it does not wait until nothing runs. That request is a
   * file, so a run that is already waiting takes it too.
   */
  async start(force: boolean): Promise<void> {
    const request = join(this.dir, 'force');
    try {
      if (force) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeFileSync(request, '');
      }
      const r = await this.run('systemctl', ['start', '--no-block', UPDATE_UNIT], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(r.stderr.trim());
    } catch (err) {
      if (force) rmSync(request, { force: true });
      throw new DaemonError('bad_request', `this runner cannot update itself: its updater could not be started (${errorMessage(err)})`);
    }
  }

  /** What the updater did last. Undefined when it never ran or its file cannot be read. */
  status(): RunnerUpdateStatus | undefined {
    try {
      const { state, message, at, version } = JSON.parse(readFileSync(this.statusFile, 'utf8')) as RunnerUpdateStatus;
      if (!STATES.includes(state) || typeof message !== 'string' || typeof at !== 'string') return undefined;
      return { state, message, at, ...(typeof version === 'string' ? { version } : {}) };
    } catch {
      return undefined;
    }
  }
}
