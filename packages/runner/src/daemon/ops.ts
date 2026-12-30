// Channel ops other than `claude` (README "Channel ops"): transfers (transfer/)
// and port forwards (ports.ts). Each op is an ExecHandle like a CLI process, so the
// process manager streams, buffers, detaches and reports `exit` for it the same way;
// exit code 0 is success.
import type { Logger } from '../log/logger.ts';
import { CHANNEL_OPS, type ChannelOp, type ChannelOpArgs, type ListeningPort, type PrebuildConfig, type SessionRepoSpec } from '../protocol/messages.ts';
import { TRANSFERS, isTransferOp } from '../protocol/transfer.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';
import type { ExecHandle, ExecTarget } from './exec.ts';
import { listListeningPorts, startPortForwardOp } from './ports.ts';
import type { BlobStore } from './transfer/blobs.ts';
import { Transfers } from './transfer/index.ts';
import type { SaveFiles } from './transfer/saveFiles.ts';
import type { ConfigCommit, RepoStore } from './transfer/store.ts';
import { CheckoutCommits } from './transfer/workspace.ts';

export type DataOp = Exclude<ChannelOp, 'claude'>;
export const DATA_OPS: readonly DataOp[] = CHANNEL_OPS.filter((op) => op !== 'claude');
/** Ops that work on the runner itself. They need no session, so the end of one does not end them. */
const RUNNER_OPS: readonly ChannelOp[] = ['save.fetch', 'blob.put', 'repo.fetch', 'git.push', 'host'];

/** Whether the process lives in the session's VM. */
export function runsInSession(op: ChannelOp): boolean {
  return !RUNNER_OPS.includes(op);
}

/**
 * Ops that end with their channel. A transfer that resumes is started again at an
 * offset, a port forward is a live TCP stream with nothing to replay, and a desktop
 * asks the turn host for what it missed.
 */
export function endsWithChannel(op: ChannelOp): boolean {
  return op === 'port.forward' || op === 'host' || (isTransferOp(op) && TRANSFERS[op].resumes);
}

export interface OpRequest {
  op: DataOp;
  sessionId: string;
  opArgs: ChannelOpArgs;
  /** The channel's env, for the ops that take one (takesEnv in protocol/transfer.ts). */
  env?: Record<string, string>;
  /** The running session, for ops that act inside it; null when it is not running. */
  target: ExecTarget | null;
}

export interface OpRunner {
  /** Validates and starts an op. Throws a DaemonError for a bad request or a session that is not running. */
  start(req: OpRequest): ExecHandle;
  /** Which of `shas` the runner's store for repoId lacks. */
  mirrorHas(repoId: string, shas: string[]): Promise<string[]>;
  /** How many bytes of an uploaded file the runner holds. */
  blobHas(blobId: unknown): Promise<number>;
  /** The TCP ports listening in a running session's dev container. */
  listPorts(target: ExecTarget): Promise<ListeningPort[]>;
  /**
   * Puts a Claude config the runner already has into a prebuild's builder and spends
   * up to `installSeconds` on its skill dependencies. Resolves with what did not work;
   * rejects when the config could not be copied.
   */
  prebuildConfig(target: ExecTarget, config: PrebuildConfig, installSeconds: number): Promise<string[]>;
  /** Gives a session the Claude config another one has: what config.apply does, without a desktop. */
  applyStoredConfig(target: ExecTarget, sessionId: string, config: ConfigCommit): Promise<void>;
  /** Carries commits between the sessions' checkouts, for the turn host. */
  readonly commits: Pick<CheckoutCommits, 'put' | 'fetch'>;
}

export interface DockerOpsOptions {
  run: CommandRunner;
  /** Resolves to the session host image (built if missing); helper containers use it. */
  helperImage: () => Promise<string>;
  blobs: BlobStore;
  saves: SaveFiles;
  /** A conversation.restore finished: the desktop holds this commit. */
  onConversationRestored?: (sessionId: string, commit: string) => void;
  /** A config.apply finished. */
  onConfigApplied?: (sessionId: string, commit: ConfigCommit) => void;
  docker?: string;
  logger?: Logger;
}

export class DockerOps implements OpRunner {
  private readonly run: CommandRunner;
  private readonly docker: string;
  private readonly blobs: BlobStore;
  private readonly transfers: Transfers;
  readonly commits: CheckoutCommits;

  constructor(opts: DockerOpsOptions) {
    this.run = opts.run;
    this.docker = opts.docker ?? 'docker';
    this.blobs = opts.blobs;
    this.transfers = new Transfers({ ...opts, docker: this.docker });
    this.commits = new CheckoutCommits({ docker: this.docker, run: this.run, repos: this.repos });
  }

  /** The runner's git stores, which a save feeds too. */
  get repos(): RepoStore {
    return this.transfers.store;
  }

  start(req: OpRequest): ExecHandle {
    const { op } = req;
    if (isTransferOp(op)) return this.transfers.start({ ...req, op });
    if (op !== 'port.forward') throw new DaemonError('bad_request', `unknown op ${String(op)}`);
    if (!req.target) throw new DaemonError('not_found', `no running session ${req.sessionId}; call session.ensure first`);
    return startPortForwardOp(req.target, this.docker);
  }

  mirrorHas(repoId: string, shas: string[]): Promise<string[]> {
    return this.transfers.store.missing(repoId, shas);
  }

  blobHas(blobId: unknown): Promise<number> {
    return this.blobs.have(blobId);
  }

  readDevcontainerConfig(repo: SessionRepoSpec): Promise<string | null> {
    return this.transfers.store.readDevcontainerConfig(repo);
  }

  listPorts(target: ExecTarget): Promise<ListeningPort[]> {
    return listListeningPorts(this.run, target, this.docker);
  }

  prebuildConfig(target: ExecTarget, config: PrebuildConfig, installSeconds: number): Promise<string[]> {
    return this.transfers.prebuildConfig(target, config, installSeconds);
  }

  applyStoredConfig(target: ExecTarget, sessionId: string, config: ConfigCommit): Promise<void> {
    return this.transfers.applyStoredConfig(target, sessionId, config);
  }
}
