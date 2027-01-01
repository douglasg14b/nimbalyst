// The runner's side of the transfer system (packages/runner/docs/TRANSFER.md):
// starts a transfer by name. The names and their properties are in
// protocol/transfer.ts.
import { noopLogger, type Logger } from '../../log/logger.ts';
import type { ChannelOpArgs, PrebuildConfig } from '../../protocol/messages.ts';
import type { TransferOp } from '../../protocol/transfer.ts';
import { ClaudeConfigImport } from '../claudeConfig/import.ts';
import type { CommandRunner } from '../command.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import type { BlobStore } from './blobs.ts';
import { restoreConversation } from './conversation.ts';
import { opHandle, type BlobIO } from './helper.ts';
import type { SaveFiles } from './saveFiles.ts';
import { RepoStore, type ConfigCommit, validateConfigCommit, validateRepoId, validateShas } from './store.ts';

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
  blobs: BlobStore;
  saves: SaveFiles;
  onConversationRestored?: (sessionId: string, commit: string) => void;
  onConfigApplied?: (sessionId: string, commit: ConfigCommit) => void;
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
    const { docker, blobs, saves } = this.opts;
    switch (op) {
      case 'save.fetch':
        return saves.fetch(sessionId, opArgs.saveId, opArgs.offset);
      case 'blob.put':
        return blobs.put(opArgs.blobId, opArgs.offset, opArgs.size);
      case 'repo.fetch':
        return this.store.fetchFromGithub(opArgs, env?.GH_TOKEN, sessionId);
      case 'git.push': {
        const repoId = validateRepoId(opArgs.repoId);
        if (opArgs.blobId === undefined) throw new DaemonError('bad_request', 'opArgs.blobId is required');
        return this.withBlob(opArgs.blobId, (io) => this.store.receive(repoId, sessionId, io));
      }
      case 'config.apply': {
        const session = running(target, sessionId);
        const commit = validateConfigCommit(opArgs);
        return this.withBlob(opArgs.blobId, async (io) => {
          const code = await this.config.apply(session, sessionId, commit, io);
          if (code === 0) this.opts.onConfigApplied?.(sessionId, commit);
          return code;
        });
      }
      case 'conversation.restore': {
        const session = running(target, sessionId);
        const [commit] = validateShas([opArgs.commit], 'opArgs.commit');
        return this.withBlob(opArgs.blobId, async (io) => {
          const code = await restoreConversation(docker, session, commit, io);
          if (code === 0) this.opts.onConversationRestored?.(sessionId, commit);
          return code;
        });
      }
    }
  }

  /** Puts a config the runner already has into a prebuild's builder (ClaudeConfigImport.prebuild). */
  async prebuildConfig(target: ExecTarget, config: PrebuildConfig, installSeconds: number): Promise<string[]> {
    return this.config.prebuild(target, validateConfigCommit(config), installSeconds);
  }

  /** Puts a config the runner already has into a session (ClaudeConfigImport.applyStored). */
  applyStoredConfig(target: ExecTarget, sessionId: string, config: ConfigCommit): Promise<void> {
    return this.config.applyStored(target, sessionId, config);
  }

  /** Runs `body` with the uploaded file as its input, or with none. The file goes once it succeeded: until then a retry needs it. */
  private withBlob(blobId: unknown, body: (io: BlobIO) => Promise<number>): ExecHandle {
    const blob = blobId === undefined ? null : this.opts.blobs.open(blobId);
    return opHandle(async (io) => {
      try {
        const code = await body({ ...io, stdin: blob?.stream });
        if (code === 0) await blob?.remove();
        return code;
      } finally {
        blob?.stream.destroy();
      }
    });
  }
}

function running(target: ExecTarget | null, sessionId: string): ExecTarget {
  if (!target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.ensure first`);
  return target;
}
