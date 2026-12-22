// The runner's side of the transfer system (packages/runner/docs/TRANSFER.md):
// starts a transfer by name. The names and their properties are in
// protocol/transfer.ts.
import { noopLogger, type Logger } from '../../log/logger.ts';
import type { ChannelOpArgs } from '../../protocol/messages.ts';
import type { TransferOp } from '../../protocol/transfer.ts';
import { ClaudeConfigImport } from '../claudeConfig/import.ts';
import type { CommandRunner } from '../command.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { exportKit, importKit, restoreConversation, saveConversation } from './conversation.ts';
import { RepoStore, validateConfigCommit, validateShas } from './store.ts';
import { exportWorkspace } from './workspace.ts';

export interface TransferRequest {
  op: TransferOp;
  sessionId: string;
  opArgs: ChannelOpArgs;
  /** The channel's env, for repo.fetch. */
  env?: Record<string, string>;
  /** The running session, for transfers that act inside it; null when it is not running. */
  target: ExecTarget | null;
}

export interface TransfersOptions {
  run: CommandRunner;
  docker: string;
  helperImage: () => Promise<string>;
  logger?: Logger;
}

export class Transfers {
  readonly store: RepoStore;
  private readonly opts: TransfersOptions;
  private readonly config: ClaudeConfigImport;

  constructor(opts: TransfersOptions) {
    this.opts = { ...opts, logger: opts.logger ?? noopLogger };
    this.store = new RepoStore(this.opts);
    this.config = new ClaudeConfigImport(this.opts);
  }

  /** Validates and starts a transfer. Throws a DaemonError for a bad request or a session that is not running. */
  start({ op, sessionId, opArgs, env, target }: TransferRequest): ExecHandle {
    const { docker, run } = this.opts;
    switch (op) {
      case 'repo.fetch':
        return this.store.fetchFromGithub(opArgs, env?.GH_TOKEN, sessionId);
      case 'git.push':
        return this.store.receive(opArgs.repoId, sessionId);
      case 'git.export':
        return exportWorkspace(
          docker, run, running(target, sessionId), sessionId, validateShas(opArgs.since, 'opArgs.since'),
          (bundle, signal) => this.store.keep(opArgs.repoId, sessionId, bundle, signal),
        );
      case 'conversation.save':
        return saveConversation(docker, running(target, sessionId), validateShas(opArgs.since, 'opArgs.since')[0]);
      case 'conversation.restore':
        return restoreConversation(docker, running(target, sessionId), validateShas([opArgs.commit], 'opArgs.commit')[0]);
      case 'kit.export':
        return exportKit(docker, running(target, sessionId));
      case 'kit.import':
        return importKit(docker, running(target, sessionId));
      case 'config.apply':
        return this.config.apply(running(target, sessionId), sessionId, validateConfigCommit(opArgs));
      case 'config.import':
        return this.config.start(running(target, sessionId), sessionId);
    }
  }
}

function running(target: ExecTarget | null, sessionId: string): ExecTarget {
  if (!target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.ensure first`);
  return target;
}
