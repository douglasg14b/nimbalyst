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
}

export const TRANSFERS = {
  /** stdin is a git bundle, fetched into the runner's store for opArgs.repoId. Needs no session. */
  'git.push': { stdin: true, packed: true },
  /** stdout is a git bundle of the session branch and its checkpoint, without opArgs.since. */
  'git.export': { stdin: false, packed: true },
  /** stdin is a tar of the conversation folder, which replaces the session's. */
  'kit.import': { stdin: true, packed: false },
  /** stdout is a tar of the session's conversation folder. */
  'kit.export': { stdin: false, packed: false },
  /** stdin is a tar of the user's Claude config; stdout is one result line (CLAUDE_CONFIG.md). */
  'config.import': { stdin: true, packed: false },
} as const satisfies Record<string, TransferSpec>;

export type TransferOp = keyof typeof TRANSFERS;

export const TRANSFER_OPS = Object.keys(TRANSFERS) as TransferOp[];

export function isTransferOp(op: string): op is TransferOp {
  return Object.hasOwn(TRANSFERS, op);
}

/** Whether a channel's bytes are worth compressing on the wire. */
export function isPackedOp(op: string): boolean {
  return isTransferOp(op) && TRANSFERS[op].packed;
}
