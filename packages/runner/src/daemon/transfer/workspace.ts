// A session's commits and uncommitted files, for its save, and its commits for another
// session on the runner. Runs in the session host as the workspace's owner.
import { PassThrough, Writable } from 'node:stream';

import type { PutHeadResult } from '../../protocol/hostIpc.ts';
import { ensureOk, type CommandRunner } from '../command.ts';
import { HOST_MIRRORS } from '../containers.ts';
import { DaemonError } from '../errors.ts';
import { pipeChild } from './helper.ts';
import type { RepoStore } from './store.ts';

/** How long a save script may run in the session host. */
export const SAVE_TIMEOUT_S = 15 * 60;
const COMMITS_TIMEOUT_MS = 5 * 60_000;

/**
 * Collects the session branch and a checkpoint of the worktree in a bundle,
 * without the commits the desktop has ("$@"). Prints one line, tab-separated:
 * branch, its commit, the checkpoint, the bundle's bytes; then the bundle, which
 * is empty when the desktop already has everything. A workspace that is no
 * repository, or has no commit, prints empty fields, unless it should be one.
 *
 * It only reads from the workspace, because its disk may be full or read-only: new
 * objects, the index and both refs are made in a folder on the session host's own
 * file system. The runner's store for the repository ("$3") is read too: it holds
 * the checkpoints of earlier saves, which the desktop may have.
 */
export const WORKSPACE_SAVE_SCRIPT = `set -e
cd "$1"; sid="$2"; mirror="$3"; shift 3
nothing() {
  [ -z "$mirror" ] || { echo "$1" >&2; exit 1; }
  printf '\\t\\t\\t0\\n'; exit 0
}
export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
export GIT_CONFIG_KEY_1=core.splitIndex GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=core.fsmonitor GIT_CONFIG_VALUE_2=false
[ -e .git ] || nothing "the workspace has no repository"
branch="$(git config --get nimbalyst.branch || git symbolic-ref --quiet --short HEAD || true)"
[ -n "$branch" ] || nothing "the workspace has no session branch"
head="$(git rev-parse --verify -q "refs/heads/$branch^{commit}")" || nothing "branch $branch has no commit"
dir="$(git rev-parse --absolute-git-dir)"
format="$(git rev-parse --show-object-format)"
objects="$(git rev-parse --path-format=absolute --git-path objects)"
if [ -d "$mirror/objects" ]; then objects="$objects:$mirror/objects"; fi
# One an interrupted save left behind.
rm -rf "\${TMPDIR:-/tmp}"/nim-save-ws.*
t="$(mktemp -d "\${TMPDIR:-/tmp}/nim-save-ws.XXXXXX")"
trap 'rm -rf "$t"' EXIT
mkdir "$t/objects"
export GIT_OBJECT_DIRECTORY="$t/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
if [ -f "$dir/index" ]; then cp "$dir/index" "$t/index"; fi
GIT_INDEX_FILE="$t/index" git add -A
tree="$(GIT_INDEX_FILE="$t/index" git write-tree)"
checkpoint="$(git commit-tree "$tree" -p "$head" -m "Nimbalyst checkpoint for session $sid")"
git init -q --bare --object-format="$format" "$t/refs.git"
if [ -f "$dir/shallow" ]; then cp "$dir/shallow" "$t/refs.git/shallow"; fi
r() { git -C "$t/refs.git" "$@"; }
r update-ref "refs/heads/$branch" "$head"
r update-ref "refs/nimbalyst/checkpoints/$sid" "$checkpoint"
ex=""
# The tree too: the last checkpoint is not an ancestor of this one, so without it
# every uncommitted file would go again each turn.
for s; do if r cat-file -e "$s^{commit}" 2>/dev/null; then ex="$ex ^$s ^$s^{tree}"; fi; done
: > "$t/bundle"
if [ "$(r rev-list --count "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex)" -gt 0 ]; then
  r bundle create -q "$t/bundle" "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex
fi
printf '%s\\t%s\\t%s\\t%s\\n' "$branch" "$head" "$checkpoint" "$(($(wc -c < "$t/bundle")))"
cat "$t/bundle"
`;

const READ_CHECKOUT = `cd "$1"; mirror="$2"
export GIT_OPTIONAL_LOCKS=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
head="$(git rev-parse -q --verify 'HEAD^{commit}')" || { echo "the workspace has no commit" >&2; exit 1; }
`;

/** Prints the commit the checkout is at, and how many files differ from it. */
const HEAD_SCRIPT = `set -e
${READ_CHECKOUT}echo "$head $(git status --porcelain | wc -l)"
`;

/** Prints a bundle of the checkout's commit "$3" without what the runner's store "$2" has, or nothing when that has all of it. */
const HEAD_BUNDLE_SCRIPT = `set -e
${READ_CHECKOUT}m() { git -C "$mirror" "$@"; }
if m cat-file -e "$3^{commit}" 2>/dev/null; then exit; fi
ex=""
for s in $(m for-each-ref --format='%(objectname)' | sort -u); do if git cat-file -e "$s^{commit}" 2>/dev/null; then ex="$ex ^$s"; fi; done
[ "$head" = "$3" ] || { echo "the workspace went on to another commit" >&2; exit 1; }
git bundle create -q - HEAD $ex
`;

/** Gets the branch "$3" of the runner's store "$2" into the checkout. */
const FETCH_BRANCH_SCRIPT = `set -e
cd "$1"
git -c safe.directory='*' fetch -q --no-tags --no-write-fetch-head "$2" "+refs/heads/$3:refs/remotes/nimbalyst/$3"
`;

interface SessionHost {
  hostId: string;
  workspaceDir: string;
}

/** The commits of a session's checkout and those of the runner's store for its repository, each way, without a desktop. */
export class CheckoutCommits {
  private readonly opts: { docker: string; run: CommandRunner; repos: Pick<RepoStore, 'setBranch'> };

  constructor(opts: { docker: string; run: CommandRunner; repos: Pick<RepoStore, 'setBranch'> }) {
    this.opts = opts;
  }

  /** The store has the checkout's commit as `branch` afterwards. */
  async put(host: SessionHost, sessionId: string, repoId: string, branch: string): Promise<PutHeadResult> {
    const { docker, run, repos } = this.opts;
    const said = ensureOk(await run(docker, await this.args(host, HEAD_SCRIPT, repoId)), 'reading the commit of the workspace');
    const [commit, uncommitted] = said.stdout.trim().split(' ');
    const signal = AbortSignal.timeout(COMMITS_TIMEOUT_MS);
    const bundle = new PassThrough();
    let problem = '';
    const stderr = new Writable({ write: (chunk, _encoding, done) => { problem += String(chunk); done(); } });
    const bundled = pipeChild(docker, await this.args(host, HEAD_BUNDLE_SCRIPT, repoId, commit), { stdout: bundle, stderr, signal }).finally(() => bundle.end());
    const stored = repos.setBranch(repoId, sessionId, branch, commit, bundle, signal);
    if (await bundled !== 0) {
      await stored.catch(() => {});
      throw new DaemonError('internal', `the commit of the workspace could not be read: ${problem.trim()}`);
    }
    await stored;
    return { commit, uncommitted: Number(uncommitted) };
  }

  /** The checkout has the store's `branch` as nimbalyst/<branch> afterwards. */
  async fetch(host: SessionHost, repoId: string, branch: string): Promise<void> {
    const { docker, run } = this.opts;
    ensureOk(await run(docker, await this.args(host, FETCH_BRANCH_SCRIPT, repoId, branch), { timeoutMs: COMMITS_TIMEOUT_MS }), `getting branch ${branch}`);
  }

  private async args(host: SessionHost, script: string, repoId: string, ...rest: string[]): Promise<string[]> {
    return [...await asOwner(this.opts.docker, this.opts.run, host), 'sh', '-c', script, 'sh', host.workspaceDir, `${HOST_MIRRORS}/${repoId}.git`, ...rest];
  }
}

/** The identity of the commits Nimbalyst makes itself. */
export const GIT_IDENTITY = ['GIT_AUTHOR_NAME=Nimbalyst', 'GIT_AUTHOR_EMAIL=checkpoint@nimbalyst.invalid', 'GIT_COMMITTER_NAME=Nimbalyst', 'GIT_COMMITTER_EMAIL=checkpoint@nimbalyst.invalid', 'HOME=/tmp'];

/** `docker` argv that starts a command in the session host as the workspace's owner. */
async function asOwner(docker: string, run: CommandRunner, host: SessionHost): Promise<string[]> {
  const owner = await run(docker, ['exec', host.hostId, 'stat', '-c', '%u:%g', host.workspaceDir], { timeoutMs: 30_000 });
  const uidGid = owner.stdout.trim();
  if (owner.code !== 0 || !/^\d+:\d+$/.test(uidGid)) throw new Error(`cannot read the workspace's owner: ${owner.stderr.trim()}`);
  return ['exec', '-u', uidGid, ...GIT_IDENTITY.flatMap((e) => ['-e', e]), host.hostId];
}

/** `docker` argv that runs WORKSPACE_SAVE_SCRIPT for a session. */
export async function workspaceSaveArgs(
  docker: string, run: CommandRunner, host: SessionHost, session: { sessionId: string; repoId?: string; have: string[] },
): Promise<string[]> {
  return [
    ...await asOwner(docker, run, host),
    'timeout', String(SAVE_TIMEOUT_S), 'sh', '-c', WORKSPACE_SAVE_SCRIPT, 'sh',
    host.workspaceDir, session.sessionId, session.repoId ? `${HOST_MIRRORS}/${session.repoId}.git` : '', ...session.have,
  ];
}
