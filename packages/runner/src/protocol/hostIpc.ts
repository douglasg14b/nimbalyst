// What the runner daemon and its turn host say to each other, over the IPC channel of
// the host's child process (advanced serialization, so bytes travel as Uint8Array).
// The host decides what runs; the daemon starts, saves and ends it like any other
// Claude process, and carries the desktops' channels to the host without reading them.
import type { RpcError } from './messages.ts';

export type HostToDaemon =
  /** The host is up and takes work. */
  | { type: 'ready' }
  /**
   * From now on the host drives this session: the daemon starts Claude in it for the host
   * only. Kept on disk with the session's other state. Answered with `reply`.
   */
  | { type: 'session.claim'; id: string; sessionId: string }
  /**
   * Brings the session's VM up for a turn. Answered with `reply`, its result the folder of the checkout, which can take long.
   * waitingSince: when the host first asked for this turn, ISO.
   */
  | { type: 'session.ensure'; id: string; sessionId: string; waitingSince: string }
  /**
   * The host makes a session of its own, which `from` started: it gets a branch of its own,
   * and Claude's config from that one. Its commit is where session.putHead put the branch.
   */
  | { type: 'session.make'; id: string; sessionId: string; from: string; branch: string }
  /**
   * Puts the commit the session's checkout is at into the runner's store for the repository,
   * as this branch. Its VM is up. Answered with `reply`, its result a PutHeadResult; an
   * error when the store does not have the commit afterwards.
   */
  | { type: 'session.putHead'; id: string; sessionId: string; branch: string }
  /** Gets a branch out of that store into the session's checkout, as nimbalyst/<branch>. Its VM is up. Answered with `reply`. */
  | { type: 'session.fetchBranch'; id: string; sessionId: string; branch: string }
  /** The turn that waits for it was stopped. */
  | { type: 'session.cancelEnsure'; sessionId: string }
  /** What the session has ahead of it, whenever that changes; see HostedReport. waitingSince: epoch ms. */
  | { type: 'session.ahead'; sessionId: string; ahead: boolean; waitingSince?: number }
  /** Starts Claude in the session's dev container. Answered with `reply`; output and exit follow under processId. */
  | { type: 'process.start'; id: string; processId: string; sessionId: string; args: string[]; env: Record<string, string>; cwd?: string }
  /** Runs a short command in the session's dev container, as its user. Answered with `reply`, its result a SessionExecResult. */
  | { type: 'session.exec'; id: string; sessionId: string; command: string[]; input?: Uint8Array }
  /**
   * Starts the browser of the session's VM (docker/nim-browser.sh). It speaks the DevTools protocol on its
   * stdin and stdout, and ends when stdin does. Answered with `reply`; output and exit follow under processId.
   */
  | { type: 'browser.start'; id: string; processId: string; sessionId: string }
  | { type: 'process.stdin'; processId: string; data: Uint8Array }
  | { type: 'process.eof'; processId: string }
  | { type: 'process.kill'; processId: string; signal: 'SIGTERM' | 'SIGKILL' }
  /** Bytes for a desktop's channel. */
  | { type: 'client.data'; clientId: string; data: Uint8Array }
  | { type: 'client.close'; clientId: string }
  /** Answers `session.park`, once the turn has ended. */
  | { type: 'session.parked'; sessionId: string; parked: boolean }
  /** Every turn is written down as cut off; answers `stop`. */
  | { type: 'stopped' };

export interface PutHeadResult {
  commit: string;
  /** How many files of the checkout differ from that commit. */
  uncommitted: number;
}

export interface SessionExecResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

export type DaemonToHost =
  | { type: 'reply'; id: string; ok: true; result?: unknown }
  | { type: 'reply'; id: string; ok: false; error: RpcError }
  | { type: 'process.stdout'; processId: string; data: Uint8Array }
  | { type: 'process.stderr'; processId: string; data: Uint8Array }
  | { type: 'process.exit'; processId: string; code: number | null; signal: string | null }
  | { type: 'client.open'; clientId: string }
  | { type: 'client.data'; clientId: string; data: Uint8Array }
  | { type: 'client.close'; clientId: string }
  /** Its VM is needed for others: end its turn if that waits for a person. Answered with `session.parked`. */
  | { type: 'session.park'; sessionId: string }
  /** The runner has purged the session (archived or deleted), its save too: forget it. */
  | { type: 'session.gone'; sessionId: string }
  /** The daemon is about to end every turn and exit. Start nothing more, and answer `stopped`. */
  | { type: 'stop' }
  /** Every turn has ended: leave. */
  | { type: 'exit' };
