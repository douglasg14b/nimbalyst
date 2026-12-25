/**
 * A bare repository in Nimbalyst's own data folder, for content that is not the
 * user's project: the Claude config and each session's conversation. What the
 * other side has is a commit here too, so git can send only the difference.
 */
import * as fs from 'fs';
import * as path from 'path';
import { NEWEST_REF } from '@nimbalyst/runner/protocol';
import { execGit, SAME_PACK, type GitExecOptions } from '../runnerGit';

/** Files are stored byte for byte, whatever .gitattributes says. */
const VERBATIM_ATTRIBUTES = '* -text -eol -ident -filter -working-tree-encoding -export-ignore -export-subst\n';

/** With a fixed date the same content on the same parent is the same commit, so an upload that was cut off continues in the next turn. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Nimbalyst', GIT_AUTHOR_EMAIL: 'checkpoint@nimbalyst.invalid', GIT_AUTHOR_DATE: '1700000000 +0000',
  GIT_COMMITTER_NAME: 'Nimbalyst', GIT_COMMITTER_EMAIL: 'checkpoint@nimbalyst.invalid', GIT_COMMITTER_DATE: '1700000000 +0000',
};

export class PrivateRepo {
  private ready: Promise<void> | null = null;

  constructor(readonly dir: string) {}

  exists(): boolean {
    return fs.existsSync(path.join(this.dir, 'HEAD'));
  }

  /** Creates the repository, or completes one whose creation was interrupted. */
  open(): Promise<void> {
    this.ready ??= (async () => {
      fs.mkdirSync(this.dir, { recursive: true });
      await this.git(['init', '-q', '--bare', '--template=']);
      // A fetch then arrives as one pack, which appears only when complete.
      await this.git(['config', 'fetch.unpackLimit', '1']);
      fs.mkdirSync(path.join(this.dir, 'info'), { recursive: true });
      fs.writeFileSync(path.join(this.dir, 'info', 'attributes'), VERBATIM_ATTRIBUTES);
    })();
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  async git(args: string[], options: GitExecOptions = {}): Promise<string> {
    return (await execGit(this.dir, args, { ...options, env: { ...IDENTITY, LC_ALL: 'C', GIT_DIR: this.dir, ...options.env } })).trim();
  }

  /** The object a revision names; null when there is none. A repository git cannot read rejects: it is not an empty one. */
  async resolve(revision: string): Promise<string | null> {
    try {
      return (await this.git(['rev-parse', '--verify', '--quiet', revision])) || null;
    } catch (error) {
      const { stderr, code } = error as { stderr?: string; code?: unknown };
      if (code === 1 && !stderr) return null; // how --quiet says "no such revision"
      throw error;
    }
  }

  commit(tree: string, parent: string | null): Promise<string> {
    return this.git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Nimbalyst']);
  }

  async setRef(ref: string, sha: string): Promise<void> {
    await this.git(['update-ref', ref, sha]);
  }

  /** Bundles a commit without what `base` has. `base` must be its parent. */
  async bundle(file: string, commit: string, base: string | null): Promise<void> {
    await this.setRef(NEWEST_REF, commit);
    await this.git([...SAME_PACK, 'bundle', 'create', '-q', file, NEWEST_REF, ...(base ? [`^${base}`] : [])]);
  }

  /** Takes a bundle's commit. Rejects when it is incomplete; git checks every file it leads to. */
  async receive(file: string): Promise<string> {
    await this.git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', file, `+${NEWEST_REF}:${NEWEST_REF}`]);
    return this.git(['rev-parse', '--verify', NEWEST_REF]);
  }
}
