/**
 * Each runner session's conversation, saved on this computer after every turn and
 * given back to a runner that rebuilt the session. After the runner drops a
 * session this is the only copy, so nothing here is overwritten or deleted:
 *
 * - A save adds a commit to the session's own repository. One that does not build
 *   on the previous save leaves that one reachable under refs/kept/.
 * - A save counts only when complete (git checks every file) and kept by the caller.
 *
 * The current copy is SAVED_REF when it exists, else the kit (a tar) from a
 * runner that sends the whole conversation. Either kind can be restored to
 * either kind of runner.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import type { RunnerLog } from '../RunnerService';
import type { KitReceipt, RunnerKitStore } from '../runnerKitStore';
import type { TransferChannel } from './channel';
import type { TransferTarget } from './index';
import { PrivateRepo } from './privateRepo';

const SAVED_REF = 'refs/heads/saved';

/** A received conversation that is not the current copy yet. */
export interface ConversationReceipt {
  /** Bytes as received. */
  bytes: number;
  keep(): Promise<void>;
  /** The current copy stays as it was. */
  discard(): void;
}

export interface ConversationTransferDeps {
  channel: TransferChannel;
  kits: RunnerKitStore;
  tempFile: (sessionId: string, name: string) => string;
  log: RunnerLog;
}

export class ConversationTransfer {
  constructor(private readonly deps: ConversationTransferDeps) {}

  async has(sessionId: string): Promise<boolean> {
    return this.deps.kits.has(sessionId) || (await this.saved(sessionId)) !== null;
  }

  /** A conversation file as last saved; null when there is none, or only a tar from an older runner. */
  async read(sessionId: string, conversationId: string): Promise<string | null> {
    const saved = await this.saved(sessionId);
    if (!saved) return null;
    const repo = this.repo(sessionId);
    const files = (await repo.git(['ls-tree', '-r', '-z', '--name-only', saved])).split('\0');
    const file = files.find((name) => name.endsWith(`/${conversationId}.jsonl`));
    return file ? repo.git(['show', `${saved}:${file}`]) : null;
  }

  /** The conversation as of now, not kept until the caller says so. */
  receive(target: TransferTarget): Promise<ConversationReceipt> {
    return target.transferVersion >= 1 ? this.receiveCommit(target) : this.receiveKit(target);
  }

  private async receiveCommit(target: TransferTarget): Promise<ConversationReceipt> {
    const { sessionId } = target;
    const repo = this.repo(sessionId);
    await repo.open();
    const since = await this.saved(sessionId);
    const file = this.deps.tempFile(sessionId, 'conversation.bundle');
    try {
      await this.deps.channel.run({
        ...target, op: 'conversation.save', opArgs: { since: since ? [since] : [] },
        consume: (stdout) => pipeline(stdout, fs.createWriteStream(file)),
      });
      const bytes = fs.statSync(file).size;
      if (bytes === 0) {
        if (!since) throw new Error('conversation.save sent nothing, and no earlier save is held');
        return { bytes, keep: async () => {}, discard: () => {} };
      }
      const commit = await repo.receive(file);
      return { bytes, keep: () => this.keep(sessionId, repo, since, commit), discard: () => {} };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  private async keep(sessionId: string, repo: PrivateRepo, previous: string | null, commit: string): Promise<void> {
    if (previous) {
      const removed = await repo.git(['diff', '--name-only', '--find-renames', '--diff-filter=D', previous, commit]);
      if (removed) {
        this.deps.log.warn(`[runner] session ${sessionId}: the saved conversation no longer has ${removed.split('\n').join(', ')}; the version with it stays at ${previous} in ${repo.dir}`);
      }
      if ((await repo.resolve(`${commit}^`)) !== previous) await repo.setRef(`refs/kept/${previous}`, previous);
    }
    await repo.setRef(SAVED_REF, commit);
  }

  private async receiveKit({ client, runnerId, sessionId }: TransferTarget): Promise<ConversationReceipt> {
    const { channel, kits } = this.deps;
    const received: { kit?: KitReceipt } = {};
    try {
      await channel.run({
        client, runnerId, sessionId, op: 'kit.export',
        consume: async (stdout) => {
          received.kit?.discard(); // a re-run replaces an earlier attempt's partial kit
          received.kit = await kits.receive(sessionId, stdout);
        },
      });
    } catch (error) {
      received.kit?.discard();
      throw error;
    }
    const kit = received.kit;
    if (!kit) throw new Error('kit.export produced no kit');
    return {
      bytes: kit.bytes,
      keep: async () => {
        kit.commit();
        // The kit is the newer copy now: the runner, or its control server, went back to an older version.
        const saved = await this.saved(sessionId);
        if (!saved) return;
        const repo = this.repo(sessionId);
        await repo.setRef(`refs/kept/${saved}`, saved);
        await repo.git(['update-ref', '-d', SAVED_REF, saved]);
      },
      discard: () => kit.discard(),
    };
  }

  /** Gives a rebuilt session its conversation back, without the history of earlier saves. */
  async restore(target: TransferTarget): Promise<void> {
    const { client, runnerId, sessionId, transferVersion } = target;
    const { channel, kits } = this.deps;
    const saved = await this.saved(sessionId);
    if (!saved) {
      await channel.run({ client, runnerId, sessionId, op: 'kit.import', input: () => kits.openRead(sessionId) });
      return;
    }
    const repo = this.repo(sessionId);
    await repo.open();
    const file = this.deps.tempFile(sessionId, 'conversation.restore');
    try {
      if (transferVersion < 1) {
        await repo.git(['-c', 'tar.umask=0077', 'archive', '--format=tar', '-o', file, `${saved}^{tree}`]);
        await channel.run({ client, runnerId, sessionId, op: 'kit.import', input: () => fs.createReadStream(file) });
        return;
      }
      const commit = (await repo.resolve(`${saved}^`)) ? await repo.commit(await repo.git(['rev-parse', `${saved}^{tree}`]), null) : saved;
      await repo.bundle(file, commit, null);
      await channel.run({ client, runnerId, sessionId, op: 'conversation.restore', opArgs: { commit }, input: () => fs.createReadStream(file) });
      // The next save builds on what the runner has now.
      if (commit !== saved) await this.keep(sessionId, repo, saved, commit);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  private repo(sessionId: string): PrivateRepo {
    return new PrivateRepo(path.join(this.deps.kits.dir(sessionId), 'conversation.git'));
  }

  private async saved(sessionId: string): Promise<string | null> {
    const repo = this.repo(sessionId);
    return repo.exists() ? repo.resolve(`${SAVED_REF}^{commit}`) : null;
  }
}
