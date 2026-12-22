// Channel ops other than `claude` (README "Channel ops"): transfers (transfer/)
// and port forwards (ports.ts). Each op is an ExecHandle like a CLI process, so the
// process manager streams, buffers, detaches and reports `exit` for it the same way;
// exit code 0 is success.
import type { Logger } from '../log/logger.ts';
import { CHANNEL_OPS, type ChannelOp, type ChannelOpArgs, type ListeningPort, type SessionRepoSpec } from '../protocol/messages.ts';
import { TRANSFERS, isTransferOp } from '../protocol/transfer.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';
import type { ExecHandle, ExecTarget } from './exec.ts';
import { listListeningPorts, startPortForwardOp } from './ports.ts';
import { Transfers } from './transfer/index.ts';

export type DataOp = Exclude<ChannelOp, 'claude'>;
export const DATA_OPS: readonly DataOp[] = CHANNEL_OPS.filter((op) => op !== 'claude');
/**
 * Ops whose input is stdin: a detach may have lost bytes, so they are killed, not
 * resumed. A port forward is a live TCP stream with nothing to replay, so it is too.
 */
export const STDIN_OPS: readonly DataOp[] = DATA_OPS.filter((op) => !isTransferOp(op) || TRANSFERS[op].stdin);
/** Ops that never resume keep only a small replay buffer (it is never read). */
export const SMALL_REPLAY_BYTES = 64 * 1024;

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
  /** The TCP ports listening in a running session's dev container. */
  listPorts(target: ExecTarget): Promise<ListeningPort[]>;
}

export interface DockerOpsOptions {
  run: CommandRunner;
  /** Resolves to the session host image (built if missing); helper containers use it. */
  helperImage: () => Promise<string>;
  docker?: string;
  logger?: Logger;
}

export class DockerOps implements OpRunner {
  private readonly run: CommandRunner;
  private readonly docker: string;
  private readonly transfers: Transfers;

  constructor(opts: DockerOpsOptions) {
    this.run = opts.run;
    this.docker = opts.docker ?? 'docker';
    this.transfers = new Transfers({ ...opts, docker: this.docker });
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

  readDevcontainerConfig(repo: SessionRepoSpec): Promise<string | null> {
    return this.transfers.store.readDevcontainerConfig(repo);
  }

  listPorts(target: ExecTarget): Promise<ListeningPort[]> {
    return listListeningPorts(this.run, target, this.docker);
  }
}
