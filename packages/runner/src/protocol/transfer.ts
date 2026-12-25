// The transfer system's contract (packages/runner/docs/TRANSFER.md): every kind of
// content that moves between a desktop and a runner is one row here. The control
// server's and the daemon's op lists are derived from it.

export interface TransferSpec {
  /**
   * It sends or receives one finished file from an offset. A detach ends it, and
   * the next attempt starts at the offset the receiver reached.
   */
  readonly resumes: boolean;
  /** Its bytes are git bundles: compressing them again only costs time. */
  readonly packed: boolean;
  /** It reads a file that blob.put uploaded (opArgs.blobId), and deletes it once it succeeded. */
  readonly blob?: true;
  /** It gives a rebuilt session its conversation back. */
  readonly restoresConversation?: true;
  /** The channel's env reaches it. It carries a credential; every other transfer gets none. */
  readonly env?: true;
}

export const TRANSFERS: Readonly<Record<TransferOp, TransferSpec>> = {
  'save.fetch': { resumes: true, packed: true },
  'blob.put': { resumes: true, packed: true },
  'repo.fetch': { resumes: false, packed: false, env: true },
  'git.push': { resumes: false, packed: false, blob: true },
  'config.apply': { resumes: false, packed: false, blob: true },
  'conversation.restore': { resumes: false, packed: false, blob: true, restoresConversation: true },
};

export type TransferOp =
  /** stdout is the save file opArgs.saveId from opArgs.offset. MISSING_SAVE_EXIT when the runner no longer has that one. Needs no session. */
  | 'save.fetch'
  /**
   * stdin is the file opArgs.blobId (its SHA-256) from opArgs.offset to its end at
   * opArgs.size. What arrived is kept when the channel drops. Exit 0 once the whole
   * file is there and its hash matches; BAD_BLOB_EXIT, and the file is dropped, when
   * it does not. Needs no session.
   */
  | 'blob.put'
  /**
   * The runner fetches opArgs.shas from GitHub (opArgs.url) into its store for
   * opArgs.repoId, so they do not cross the desktop's link, and sets opArgs.tips.
   * env.GH_TOKEN, when given, is the credential. Needs no session.
   */
  | 'repo.fetch'
  /** The blob is a git bundle, fetched into the runner's store for opArgs.repoId. Needs no session. */
  | 'git.push'
  /**
   * Puts opArgs.commit of the desktop's Claude config (opArgs.storeId) into the
   * session. The blob is a git bundle of it minus the commit the runner kept; there is
   * none when the runner has it. stdout is CONFIG_STORED_LINE, then the import's
   * report line. MISSING_BASE_EXIT when the runner needs all of it.
   */
  | 'config.apply'
  /** The blob is a git bundle of opArgs.commit, whose files replace the session's conversation. */
  | 'conversation.restore';

export const TRANSFER_OPS = Object.keys(TRANSFERS) as TransferOp[];

/** A transfer's exit code when the commit its bundle builds on is no longer on the runner: send everything. */
export const MISSING_BASE_EXIT = 3;

/** config.apply's exit code when the session's VM stopped meanwhile: ensure the session and send it again. */
export const SESSION_STOPPED_EXIT = 75;

/** save.fetch's exit code when the runner no longer has that save (a newer one replaced it): read the session's state again. */
export const MISSING_SAVE_EXIT = 4;

/** blob.put's exit code when the finished file does not have the hash it was announced with: send it again from 0. */
export const BAD_BLOB_EXIT = 5;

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
