// The transfer system's contract (packages/runner/docs/TRANSFER.md): every kind of
// content that moves between a desktop and a runner is one row here. The control
// server's and the daemon's op lists are derived from it.

export interface TransferSpec {
  /**
   * Its input is the channel's stdin. A detach may have lost bytes, so such a
   * transfer is killed and run again, never resumed.
   */
  readonly stdin: boolean;
  /** Its bytes are a git bundle: compressing them again only costs time. */
  readonly packed: boolean;
  /**
   * What it does with the session's conversation. The control server decides from
   * it when a session's state is safe on the desktop, and when a rebuilt session
   * has its conversation back.
   */
  readonly conversation?: 'save' | 'restore';
  /** The channel's env reaches it. It carries a credential; every other transfer gets none. */
  readonly env?: true;
}

export const TRANSFERS: Readonly<Record<TransferOp, TransferSpec>> = {
  'repo.fetch': { stdin: false, packed: false, env: true },
  'git.push': { stdin: true, packed: true },
  'git.export': { stdin: false, packed: true },
  'config.apply': { stdin: true, packed: true },
  'conversation.save': { stdin: false, packed: true, conversation: 'save' },
  'conversation.restore': { stdin: true, packed: true, conversation: 'restore' },
  'kit.import': { stdin: true, packed: false, conversation: 'restore' },
  'kit.export': { stdin: false, packed: false, conversation: 'save' },
  'config.import': { stdin: true, packed: false },
};

export type TransferOp =
  /**
   * The runner fetches opArgs.shas from GitHub (opArgs.url) into its store for
   * opArgs.repoId, so they do not cross the desktop's link, and sets opArgs.tips.
   * env.GH_TOKEN, when given, is the credential. Needs no session.
   */
  | 'repo.fetch'
  /** stdin is a git bundle, fetched into the runner's store for opArgs.repoId. Needs no session. */
  | 'git.push'
  /** stdout is a git bundle of the session branch and its checkpoint, without opArgs.since. */
  | 'git.export'
  /**
   * Puts opArgs.commit of the desktop's Claude config (opArgs.storeId) into the
   * session. stdin is a git bundle of it minus the commit the runner kept, or
   * nothing when the runner has it. stdout is CONFIG_STORED_LINE, then
   * config.import's report line. MISSING_BASE_EXIT when the runner needs all of it.
   */
  | 'config.apply'
  /**
   * stdout is a git bundle of the session's conversation, without opArgs.since[0]
   * (what the desktop saved last). Empty when nothing changed since then.
   */
  | 'conversation.save'
  /** stdin is a git bundle of opArgs.commit, whose files replace the session's conversation. */
  | 'conversation.restore'
  /** Before TRANSFER_VERSION 1: stdin is a tar of the conversation folder, which replaces the session's. */
  | 'kit.import'
  /** Before TRANSFER_VERSION 1: stdout is a tar of the session's conversation folder. */
  | 'kit.export'
  /** Before TRANSFER_VERSION 1: stdin is a tar of the Claude config; stdout is one report line (CLAUDE_CONFIG.md). */
  | 'config.import';

export const TRANSFER_OPS = Object.keys(TRANSFERS) as TransferOp[];

/**
 * What a runner's hello says it supports. 1: content travels as git commits, so
 * only the difference is sent (config.apply, conversation.*), and the runner can
 * get the project's commits from GitHub itself (repo.fetch). A runner or control server from
 * before it reports nothing, and the desktop then uses the tar transfers.
 */
export const TRANSFER_VERSION = 1;

/** A transfer's exit code when the commit its bundle builds on is no longer on the runner: send everything. */
export const MISSING_BASE_EXIT = 3;

/** config.apply's and config.import's exit code when the session's VM stopped meanwhile: ensure the session and send it again. */
export const SESSION_STOPPED_EXIT = 75;

/** The one branch in a bundle of a private store (config, conversation). */
export const NEWEST_REF = 'refs/heads/newest';

/** config.apply's first stdout line: the runner holds the commit, so the next copy may build on it. */
export const CONFIG_STORED_LINE = '{"stored":true}';

export function isTransferOp(op: string): op is TransferOp {
  return Object.hasOwn(TRANSFERS, op);
}

/** Whether a channel's bytes are a git bundle, not worth compressing on the wire. */
export function isPackedOp(op: string): boolean {
  return isTransferOp(op) && TRANSFERS[op].packed;
}

/** Whether a channel's env is for what it runs. It is dropped for everything else. */
export function takesEnv(op: string): boolean {
  return op === 'claude' || (isTransferOp(op) && TRANSFERS[op].env === true);
}

/** What a channel does with the session's conversation, if anything. */
export function conversationRole(op: string): 'save' | 'restore' | undefined {
  return isTransferOp(op) ? TRANSFERS[op].conversation : undefined;
}
