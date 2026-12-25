// Repairs sessions whose disks went read-only, which ext4 does when a write fails
// because the session storage was full. Mounting them again after e2fsck
// (docker/session-host-entrypoint.sh) puts that right, so the session's VM is
// stopped and started: after a save, while nothing runs in it, and only with
// space, or the disk would go read-only again.
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerToControl } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import { HOST_CLAUDE_HOME, type SessionStore } from './containers.ts';

export interface DiskRepairOptions {
  run: CommandRunner;
  docker?: string;
  store: Pick<SessionStore, 'host' | 'restart'>;
  /** Nothing runs in the session and no save of it is in progress. */
  isIdle: (sessionId: string) => boolean;
  hasSpace: () => boolean;
  send: (msg: RunnerToControl) => void;
  logger?: Logger;
}

/** Prints the session's mounts that refuse a new file for any reason but being full. */
export const READ_ONLY_SCRIPT = `for d in "$@"; do
  if e="$(touch "$d/.nim-write-probe" 2>&1)"; then rm -f "$d/.nim-write-probe"; continue; fi
  case "$e" in *[Rr]ead-only*|*"I/O error"*) echo "$d" ;; esac
done
`;
const HOST_DISK_MOUNTS = ['/workspaces', '/var/lib/docker', HOST_CLAUDE_HOME];

export class DiskRepair {
  private readonly opts: DiskRepairOptions;
  private readonly docker: string;
  private readonly log: Logger;
  /** Sessions with a read-only disk that could not be repaired yet. */
  private readonly waiting = new Set<string>();

  constructor(opts: DiskRepairOptions) {
    this.opts = opts;
    this.docker = opts.docker ?? 'docker';
    this.log = opts.logger ?? noopLogger;
  }

  /** Looks at a session's disks, and repairs them now or as soon as that is possible. */
  async check(sessionId: string): Promise<void> {
    if ((await this.readOnly(sessionId)).length === 0) return;
    this.waiting.add(sessionId);
    await this.repair(sessionId);
  }

  /** Repairs the sessions that waited for space or for a process to end. */
  async repairWaiting(): Promise<void> {
    for (const sessionId of [...this.waiting]) await this.repair(sessionId);
  }

  async repair(sessionId: string): Promise<void> {
    if (!this.waiting.has(sessionId)) return;
    const { store, send } = this.opts;
    if (!store.host(sessionId)) {
      this.waiting.delete(sessionId); // stopped: its next start mounts the disks anew
      return;
    }
    if (!this.opts.hasSpace() || !this.opts.isIdle(sessionId)) return;
    this.waiting.delete(sessionId);
    try {
      this.log.warn(`session ${sessionId}: a disk is read-only; restarting its VM to repair it`, { sessionId });
      if (!(await store.restart(sessionId))) return; // stopped meanwhile
      const still = await this.readOnly(sessionId);
      if (still.length > 0) throw new Error(`still read-only after a restart: ${still.join(', ')}`);
      send({ type: 'event', sessionId, kind: 'session.repaired' });
    } catch (err) {
      this.log.error(`session ${sessionId}: its disks could not be repaired: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
      send({ type: 'event', sessionId, kind: 'session.repair_failed', detail: { error: errorMessage(err) } });
    }
  }

  private async readOnly(sessionId: string): Promise<string[]> {
    const host = this.opts.store.host(sessionId);
    if (!host) return [];
    const r = await this.opts.run(this.docker, ['exec', host.containerId, 'sh', '-c', READ_ONLY_SCRIPT, 'sh', ...HOST_DISK_MOUNTS], { timeoutMs: 30_000 });
    return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  }
}
