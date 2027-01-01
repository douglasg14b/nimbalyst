// What the runner daemon and its turn host say to each other, over the IPC channel of
// the host's child process (advanced serialization, so bytes travel as Uint8Array).
// The host decides what runs; the daemon starts, saves and ends it like any other
// Claude process, and carries the desktops' channels to the host without reading them.
import type { RpcError } from './messages.ts';

/** What the host asks the daemon for; each is answered with `reply`. */
export interface HostRequests {
  /**
   * From now on the host drives this session: the daemon starts Claude in it for the host
   * only. Kept on disk with the session's other state.
   */
  'session.claim': { params: { sessionId: string }; result: void };
  /**
   * Brings the session's VM up for a turn, which can take long. The result is the folder of the checkout.
   * waitingSince: when the host first asked for this turn, ISO.
   */
  'session.ensure': { params: { sessionId: string; waitingSince: string }; result: string };
  /**
   * The host makes a session of its own, which `from` started: it gets a branch of its own,
   * and Claude's config from that one. Its commit is where session.putHead put the branch.
   */
  'session.make': { params: { sessionId: string; from: string; branch: string }; result: void };
  /**
   * Puts the commit the session's checkout is at into the runner's store for the repository,
   * as this branch. Its VM is up. An error when the store does not have the commit afterwards.
   */
  'session.putHead': { params: { sessionId: string; branch: string }; result: PutHeadResult };
  /** Gets a branch out of that store into the session's checkout, as nimbalyst/<branch>. Its VM is up. */
  'session.fetchBranch': { params: { sessionId: string; branch: string }; result: void };
  /** Starts Claude in the session's dev container. Output and exit follow under processId. */
  'process.start': { params: { processId: string; sessionId: string; args: string[]; env: Record<string, string>; cwd?: string }; result: void };
  /** Runs a short command in the session's dev container, as its user. */
  'session.exec': { params: { sessionId: string; command: string[]; input?: Uint8Array }; result: SessionExecResult };
  /**
   * Starts the browser of the session's VM (docker/nim-browser.sh). It speaks the DevTools protocol on its
   * stdin and stdout, and ends when stdin does. Output and exit follow under processId.
   */
  'browser.start': { params: { processId: string; sessionId: string }; result: void };
}
export type HostRequest<T extends keyof HostRequests = keyof HostRequests> = { [K in T]: { type: K; id: string } & HostRequests[K]['params'] }[T];

export type HostToDaemon =
  | HostRequest
  /** The host is up and takes work. */
  | { type: 'ready' }
  /** The turn that waits for it was stopped. */
  | { type: 'session.cancelEnsure'; sessionId: string }
  /** What the session has ahead of it, whenever that changes; see HostedReport. waitingSince: epoch ms. */
  | { type: 'session.ahead'; sessionId: string; ahead: boolean; waitingSince?: number }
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
