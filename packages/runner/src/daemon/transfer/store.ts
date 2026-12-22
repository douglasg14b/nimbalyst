// The runner's git stores: bare repositories in a daemon-owned volume that hold
// what desktops already sent, so only the difference crosses their link. This is
// the only code that writes to them. It runs in helper containers from the
// session host image and needs no session: the desktop feeds the store before
// session.ensure. The daemon itself never runs git on the runner.
//
// Readers outside this file: session hosts mount the volume read-only, and
// docker/nim-session-setup.mjs clones workspaces from it.
import { noopLogger, type Logger } from '../../log/logger.ts';
import type { SessionRepoSpec } from '../../protocol/messages.ts';
import type { CommandRunner } from '../command.ts';
import { COMMIT_SHA, HOST_MIRRORS, LABEL_MANAGED, MIRRORS_VOLUME } from '../containers.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle } from '../exec.ts';
import { KeyedMutex } from '../inventory.ts';
import { helperRunArgs, opHandle, runHelper, type HelperSpec } from './helper.ts';

/** Fetches a bundle from stdin into the repo's store (created on first use). */
export const GIT_PUSH_SCRIPT = `set -e
m="${HOST_MIRRORS}/$1.git"
[ -d "$m" ] || git init -q --bare "$m"
b="$(mktemp)"
trap 'rm -f "$b"' EXIT
cat > "$b"
g() { git -c safe.directory='*' -C "$m" "$@"; }
g bundle verify -q "$b" >/dev/null
set -- '+refs/*:refs/*'
if g bundle list-heads "$b" HEAD | grep -q .; then set -- "$@" '+HEAD:refs/nimbalyst/pushed-head'; fi
g fetch -q --no-write-fetch-head "$b" "$@"
`;

/** Prints "<sha> <type>" for each sha on stdin, or "<sha> missing". */
export const MIRROR_HAS_SCRIPT = `m="${HOST_MIRRORS}/$1.git"
if [ -d "$m" ]; then exec git -c safe.directory='*' -C "$m" cat-file --batch-check='%(objectname) %(objecttype)'; fi
while read -r s; do echo "$s missing"; done
`;

/**
 * Prints the dev-container config nim-session-setup builds for a repo spec: at the
 * checkpoint ($4), else the session branch's ($2) head in the store, else baseSha ($3),
 * from .devcontainer/devcontainer.json, else .devcontainer.json. Prints nothing when that
 * commit has neither; exits 3 when the store or the commit is missing.
 */
export const DEVCONTAINER_CONFIG_SCRIPT = `m="${HOST_MIRRORS}/$1.git"
[ -d "$m" ] || { echo "no mirror for repo $1" >&2; exit 3; }
g() { git -c safe.directory='*' -C "$m" "$@"; }
c="$4"
[ -n "$c" ] || c="$(g rev-parse -q --verify "refs/heads/$2^{commit}")" || c="$3"
g cat-file -e "$c^{commit}" 2>/dev/null || { echo "the mirror lacks $c" >&2; exit 3; }
for f in .devcontainer/devcontainer.json .devcontainer.json; do
  if g cat-file -e "$c:$f" 2>/dev/null; then g show "$c:$f"; exit; fi
done
`;

export function validateRepoId(repoId: unknown): string {
  if (typeof repoId !== 'string' || !COMMIT_SHA.test(repoId)) throw new DaemonError('bad_request', 'repoId must be the repository root commit sha');
  return repoId;
}

export function validateShas(shas: unknown, what: string): string[] {
  if (shas === undefined) return [];
  if (!Array.isArray(shas) || shas.length > 10_000 || shas.some((s) => typeof s !== 'string' || !COMMIT_SHA.test(s))) {
    throw new DaemonError('bad_request', `${what} must be an array of commit shas`);
  }
  return shas as string[];
}

/** Parses MIRROR_HAS_SCRIPT output: everything not reported as a commit is missing. */
export function missingFrom(shas: string[], output: string): string[] {
  const commits = new Set<string>();
  for (const line of output.split('\n')) {
    const [sha, type] = line.trim().split(' ');
    if (type === 'commit') commits.add(sha);
  }
  return shas.filter((s) => !commits.has(s));
}

export interface StoreOptions {
  run: CommandRunner;
  docker: string;
  /** Resolves to the session host image (built if missing). */
  helperImage: () => Promise<string>;
  logger?: Logger;
}

export class RepoStore {
  private readonly opts: StoreOptions;
  private readonly log: Logger;
  /** One write per repo at a time. */
  private readonly writes = new KeyedMutex();

  constructor(opts: StoreOptions) {
    this.opts = opts;
    this.log = opts.logger ?? noopLogger;
  }

  /** Which of `shas` the store for repoId lacks. */
  async missing(repoId: string, shas: string[]): Promise<string[]> {
    validateRepoId(repoId);
    validateShas(shas, 'shas');
    if (shas.length === 0) return [];
    const r = await this.read(MIRROR_HAS_SCRIPT, [repoId], `${shas.join('\n')}\n`);
    if (r.code !== 0) throw new DaemonError('internal', `git.mirrorHas failed (exit ${r.code}): ${r.stderr.trim()}`);
    return missingFrom(shas, r.stdout);
  }

  /** git.push: takes a bundle on stdin. */
  receive(rawRepoId: unknown, sessionId: string): ExecHandle {
    const repoId = validateRepoId(rawRepoId);
    return opHandle((io) =>
      this.writes.run(repoId, async () => {
        const image = await this.opts.helperImage();
        await this.opts.run(this.opts.docker, ['volume', 'create', '--label', `${LABEL_MANAGED}=1`, MIRRORS_VOLUME]);
        const code = await runHelper(this.opts.docker, this.opts.run, this.helper(image, false, GIT_PUSH_SCRIPT, [repoId]), { ...io, stdout: io.stderr });
        this.log[code === 0 ? 'info' : 'warn'](`git.push into store ${repoId.slice(0, 12)}: exit ${code}`, { sessionId, repoId: repoId.slice(0, 12), code });
        return code;
      }),
    );
  }

  /**
   * The text of the devcontainer.json the session host's setup builds for `repo`
   * (DEVCONTAINER_CONFIG_SCRIPT), or null when there is none. Throws when the
   * store lacks the repo or the commit, or the helper fails.
   */
  async readDevcontainerConfig(repo: SessionRepoSpec): Promise<string | null> {
    const repoId = validateRepoId(repo.repoId);
    const [baseSha, checkpointSha = ''] = validateShas([repo.baseSha, ...(repo.checkpointSha === undefined ? [] : [repo.checkpointSha])], 'repo shas');
    if (typeof repo.branch !== 'string') throw new DaemonError('bad_request', 'repo.branch must be a string');
    const r = await this.read(DEVCONTAINER_CONFIG_SCRIPT, [repoId, repo.branch, baseSha, checkpointSha], '');
    if (r.code !== 0) throw new DaemonError('internal', `reading devcontainer.json failed (exit ${r.code}): ${r.stderr.trim()}`);
    return r.stdout.trim() ? r.stdout : null;
  }

  private async read(script: string, args: string[], input: string) {
    const image = await this.opts.helperImage();
    return this.opts.run(this.opts.docker, helperRunArgs(this.helper(image, true, script, args)), { input, timeoutMs: 60_000 });
  }

  private helper(image: string, readOnly: boolean, script: string, args: string[]): HelperSpec {
    return { image, volume: MIRRORS_VOLUME, target: HOST_MIRRORS, readOnly, entrypoint: 'sh', args: ['-c', script, 'sh', ...args] };
  }
}
