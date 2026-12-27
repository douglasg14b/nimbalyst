/**
 * Each runner session's conversation, saved on this computer after every turn and
 * given back to a runner that rebuilt the session. After the runner drops a
 * session this is the only copy, so nothing here is overwritten or deleted:
 *
 * - A save adds a commit to the session's own repository. One that does not build
 *   on the previous save leaves that one reachable under refs/kept/.
 * - A save counts only when complete (git checks every file) and kept by the caller.
 *
 * The session's logs are also written out as plain files (exportLogs), where tools
 * that read Claude Code's logs find them. Those are copies: nothing here reads them.
 *
 * The current copy is SAVED_REF. A session that last ran when conversations were
 * saved as tars has a kit instead, which becomes a commit when it is restored.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import type { RunnerLog } from '../RunnerService';
import type { RunnerKitStore } from '../runnerKitStore';
import type { TransferTarget } from './index';
import { kitImportStream } from './kitTar';
import { PrivateRepo } from './privateRepo';
import type { FileUpload } from './resume';

const SAVED_REF = 'refs/heads/saved';
const KIT_REF = 'refs/heads/kit';
/** The commit whose logs were last written out. */
const EXPORTED_REF = 'refs/nimbalyst/exported';
/** The folders of a runner's CLIs. A runner must not be able to write into those of this computer's own projects. */
const RUNNER_FOLDER = /^-workspaces(-[^/]*)?\//;
/** Notes shared by a project's sessions, not a log of this one. */
const MEMORY = /^[^/]+\/memory\//;

export interface ConversationTransferDeps {
  uploads: FileUpload;
  kits: RunnerKitStore;
  tempFile: (sessionId: string, name: string) => string;
  /** Claude Code's folder for logs on this computer (`~/.claude/projects`). */
  logsDir: () => string;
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

  /** The text of every log in the saved conversation, subagents' included; none when there is only a kit. */
  async logs(sessionId: string): Promise<string[]> {
    const saved = await this.saved(sessionId);
    if (!saved) return [];
    const files = (await this.files(sessionId, saved)).filter(({ name }) => name.endsWith('.jsonl') && !MEMORY.test(name));
    const texts: string[] = [];
    for (const { sha } of files) texts.push(await this.repo(sessionId).git(['cat-file', 'blob', sha]));
    return texts;
  }

  /**
   * Writes the logs of the saved conversation that changed since the last export to
   * logsDir. A log the runner no longer has stays there.
   */
  async exportLogs(sessionId: string): Promise<void> {
    const saved = await this.saved(sessionId);
    if (!saved) return;
    const repo = this.repo(sessionId);
    const exported = await repo.resolve(`${EXPORTED_REF}^{commit}`);
    if (exported === saved) return;
    const before = new Set((exported ? await this.files(sessionId, exported) : []).map(({ name, sha }) => `${sha} ${name}`));
    const changed = (await this.files(sessionId, saved))
      .filter(({ name, sha }) => RUNNER_FOLDER.test(name) && !MEMORY.test(name) && !before.has(`${sha} ${name}`));
    const staging = this.deps.tempFile(sessionId, 'logs');
    try {
      if (changed.length > 0) {
        fs.mkdirSync(staging, { mode: 0o700 });
        const env = { GIT_WORK_TREE: staging, GIT_INDEX_FILE: path.join(staging, '.index') };
        await repo.git(['read-tree', saved], { env });
        await repo.git(['checkout-index', '-q', '-z', '--stdin', `--prefix=${staging}/`], { env, input: Readable.from([changed.map(({ name }) => `${name}\0`).join('')]) });
      }
      for (const { name } of changed) {
        const target = path.join(this.deps.logsDir(), name);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        // In one step: a tool that reads the logs meanwhile never finds half of one.
        await fs.promises.copyFile(path.join(staging, name), `${target}.nimbalyst-tmp`);
        await fs.promises.chmod(`${target}.nimbalyst-tmp`, 0o600);
        await fs.promises.rename(`${target}.nimbalyst-tmp`, target);
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    await repo.setRef(EXPORTED_REF, saved);
  }

  /** The regular files of a saved conversation. */
  private async files(sessionId: string, commit: string): Promise<Array<{ sha: string; name: string }>> {
    return (await this.repo(sessionId).git(['ls-tree', '-r', '-z', commit])).split('\0')
      .map((line) => /^100\d{3} blob ([0-9a-f]+)\t([^]+)$/.exec(line))
      .filter((match): match is RegExpExecArray => !!match)
      .map(([, sha, name]) => ({ sha, name }));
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
