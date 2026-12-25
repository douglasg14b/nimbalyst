/**
 * Sends the user's Claude config to a session as the difference from what its
 * runner already keeps.
 *
 * This computer has one private repository for it, with a ref per runner at the
 * commit that runner last stored. A new copy is a commit on top of that one, so
 * the bundle holds only what changed. A runner that lost its commit says so, and
 * gets one commit with everything.
 */
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { CONFIG_STORED_LINE, MISSING_BASE_EXIT } from '@nimbalyst/runner/protocol';
import type { ConfigCopy } from '../claudeConfig/collect';
import { configImportStream, memoryKey } from '../claudeConfig/commit';
import type { TransferChannel, TransferRequest } from './channel';
import type { TransferTarget } from './index';
import { PrivateRepo } from './privateRepo';
import { KeyedQueue } from './queue';
import type { FileUpload } from './resume';

const SNAPSHOT_REF = 'refs/heads/snapshot';
const STORE_ID_KEY = 'nimbalyst.storeId';
const storedRef = (runnerId: string) => `refs/runners/${Buffer.from(runnerId).toString('hex')}`;

export interface ConfigTransferDeps {
  channel: TransferChannel;
  uploads: FileUpload;
  /** The private repository's folder. */
  dir: () => string;
  tempFile: (sessionId: string, name: string) => string;
}

export class ConfigTransfer {
  private repo: PrivateRepo | null = null;
  private storeId: Promise<string> | null = null;
  private readonly queue = new KeyedQueue();

  constructor(private readonly deps: ConfigTransferDeps) {}

  /**
   * Resolves with the runner's report line. Sessions on one runner send one at a
   * time until the runner has stored the commit, since the next one builds on it;
   * its hook check and installs do not hold up the others.
   */
  send(target: TransferTarget, copy: ConfigCopy): Promise<string> {
    return new Promise((resolve, reject) => {
      void this.queue.run(`runner\n${target.runnerId}`, () => new Promise<void>((stored) => {
        this.sendNow(target, copy, stored).then(resolve, reject).finally(stored);
      }));
    });
  }

  private async sendNow(target: TransferTarget, copy: ConfigCopy, stored: () => void): Promise<string> {
    const { runnerId, sessionId } = target;
    const repo = this.open();
    const storeId = await (this.storeId ??= this.readStoreId(repo));
    const tree = await this.queue.run('snapshot', () => this.snapshot(repo, copy));
    const memory = memoryKey(copy);
    const runnerRef = storedRef(runnerId);

    const attempt = async (base: string | null): Promise<string> => {
      const unchanged = base !== null && (await repo.resolve(`${base}^{tree}`)) === tree;
      const commit = unchanged ? base : await repo.commit(tree, base);
      const file = this.deps.tempFile(sessionId, 'config.bundle');
      let report = '';
      try {
        if (!unchanged) await this.queue.run('bundle', () => repo.bundle(file, commit, base));
        const request: TransferRequest = {
          client: target.client, runnerId, sessionId, op: 'config.apply',
          opArgs: { storeId, commit, ...(memory ? { memoryKey: memory } : {}) },
          consume: async (stdout) => {
            report = '';
            for await (const chunk of stdout.setEncoding('utf8')) {
              const before = report.includes(CONFIG_STORED_LINE);
              report += chunk as string;
              if (before || !report.includes(CONFIG_STORED_LINE)) continue;
              await repo.setRef(runnerRef, commit);
              stored();
            }
          },
        };
        if (unchanged) await this.deps.channel.run(request);
        else await this.deps.uploads.run({ ...request, report: target.report }, file);
        return report;
      } finally {
        fs.rmSync(file, { force: true });
      }
    };

    const base = await repo.resolve(runnerRef);
    try {
      return await attempt(base);
    } catch (error) {
      if (base === null || (error as { exitCode?: unknown }).exitCode !== MISSING_BASE_EXIT) throw error;
      return attempt(null);
    }
  }

  /** The copy this runner last stored; null when it has none of this computer's. */
  async storedOn(runnerId: string): Promise<{ storeId: string; commit: string } | null> {
    const repo = this.open();
    const commit = repo.exists() ? await repo.resolve(storedRef(runnerId)) : null;
    if (!commit) return null;
    return { storeId: await (this.storeId ??= this.readStoreId(repo)), commit };
  }

  /** The tree of this copy. Its commit has no parent: only what runners have needs history. */
  private async snapshot(repo: PrivateRepo, copy: ConfigCopy): Promise<string> {
    const parent = await repo.resolve(`${SNAPSHOT_REF}^{commit}`);
    await repo.git(['fast-import', '--quiet', '--force', '--date-format=raw'], { input: configImportStream(copy, SNAPSHOT_REF, parent) });
    const tree = await repo.git(['rev-parse', '--verify', `${SNAPSHOT_REF}^{tree}`]);
    await repo.setRef(SNAPSHOT_REF, await repo.commit(tree, null));
    await repo.git(['gc', '--auto', '--quiet']);
    return tree;
  }

  private open(): PrivateRepo {
    return (this.repo ??= new PrivateRepo(path.join(this.deps.dir(), 'config.git')));
  }

  /** Names this computer's store on runners; kept in the repository, so both are lost together. */
  private async readStoreId(repo: PrivateRepo): Promise<string> {
    try {
      await repo.open();
      const known = await repo.git(['config', '--default', '', '--get', STORE_ID_KEY]);
      if (known) return known;
      const created = randomUUID();
      await repo.git(['config', STORE_ID_KEY, created]);
      return created;
    } catch (error) {
      this.storeId = null;
      throw error;
    }
  }
}
