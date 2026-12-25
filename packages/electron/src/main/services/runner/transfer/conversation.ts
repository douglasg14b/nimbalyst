/**
 * Each runner session's conversation, saved on this computer after every turn and
 * given back to a runner that rebuilt the session. After the runner drops a
 * session this is the only copy, so nothing here is overwritten or deleted:
 *
 * - A save adds a commit to the session's own repository. One that does not build
 *   on the previous save leaves that one reachable under refs/kept/.
 * - A save counts only when complete (git checks every file) and kept by the caller.
 *
 * The current copy is SAVED_REF. A session that last ran when conversations were
 * saved as tars has a kit instead, which becomes a commit when it is restored.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { RunnerLog } from '../RunnerService';
import type { RunnerKitStore } from '../runnerKitStore';
import type { TransferTarget } from './index';
import { kitImportStream } from './kitTar';
import { PrivateRepo } from './privateRepo';
import type { FileUpload } from './resume';

const SAVED_REF = 'refs/heads/saved';
const KIT_REF = 'refs/heads/kit';

export interface ConversationTransferDeps {
  uploads: FileUpload;
  kits: RunnerKitStore;
  tempFile: (sessionId: string, name: string) => string;
  log: RunnerLog;
}

export class ConversationTransfer {
  constructor(private readonly deps: ConversationTransferDeps) {}

  async has(sessionId: string): Promise<boolean> {
    return this.deps.kits.has(sessionId) || (await this.saved(sessionId)) !== null;
  }

  /** A conversation file as last saved; null when there is none, or only a kit. */
  async read(sessionId: string, conversationId: string): Promise<string | null> {
    const saved = await this.saved(sessionId);
    if (!saved) return null;
    const repo = this.repo(sessionId);
    const files = (await repo.git(['ls-tree', '-r', '-z', '--name-only', saved])).split('\0');
    const file = files.find((name) => name.endsWith(`/${conversationId}.jsonl`));
    return file ? repo.git(['show', `${saved}:${file}`]) : null;
  }

  /**
   * Takes `commit` from a save's bundle, or finds it here when the save has none.
   * It is the current copy once the returned function ran; until then nothing changed.
   */
  async receive(sessionId: string, commit: string | undefined, bundle: string | null): Promise<() => Promise<void>> {
    if (!commit) return async () => {}; // Claude wrote no conversation
    const repo = this.repo(sessionId);
    await repo.open();
    if (bundle) await repo.receive(bundle);
    if (!(await repo.resolve(`${commit}^{commit}`))) {
      throw new Error(`the save builds on conversation ${commit}, which this computer does not have`);
    }
    return async () => this.keep(sessionId, repo, await this.saved(sessionId), commit);
  }

  private async keep(sessionId: string, repo: PrivateRepo, previous: string | null, commit: string): Promise<void> {
    if (previous === commit) return;
    if (previous) {
      const removed = await repo.git(['diff', '--name-only', '--find-renames', '--diff-filter=D', previous, commit]);
      if (removed) {
        this.deps.log.warn(`[runner] session ${sessionId}: the saved conversation no longer has ${removed.split('\n').join(', ')}; the version with it stays at ${previous} in ${repo.dir}`);
      }
      if ((await repo.resolve(`${commit}^`)) !== previous) await repo.setRef(`refs/kept/${previous}`, previous);
    }
    await repo.setRef(SAVED_REF, commit);
  }

  /** The kit as the session's first saved commit. The tar stays where it is. */
  private async saveKit(sessionId: string, repo: PrivateRepo): Promise<string> {
    await repo.git(['fast-import', '--quiet', '--force', '--date-format=raw'], { input: kitImportStream(this.deps.kits.kitPath(sessionId), KIT_REF) });
    const commit = await repo.git(['rev-parse', '--verify', KIT_REF]);
    await repo.setRef(SAVED_REF, commit);
    return commit;
  }

  /** Gives a rebuilt session its conversation back, without the history of earlier saves. */
  async restore({ client, runnerId, sessionId, report }: TransferTarget): Promise<void> {
    const repo = this.repo(sessionId);
    await repo.open();
    const saved = await this.saved(sessionId) ?? await this.saveKit(sessionId, repo);
    const file = this.deps.tempFile(sessionId, 'conversation.restore');
    try {
      const commit = (await repo.resolve(`${saved}^`)) ? await repo.commit(await repo.git(['rev-parse', `${saved}^{tree}`]), null) : saved;
      await repo.bundle(file, commit, null);
      await this.deps.uploads.run({ client, runnerId, sessionId, report, op: 'conversation.restore', opArgs: { commit } }, file);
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
