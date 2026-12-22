// A session's commits and uncommitted files, on their way back to the desktop.
// Runs in the session host as the workspace's owner, so the refs and objects it
// writes stay usable by the agent's own git.
import { PassThrough, type Readable } from 'node:stream';

import type { CommandRunner } from '../command.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { opHandle, pipeChild } from './helper.ts';

/**
 * Writes the checkpoint ref from the worktree through a temporary index (HEAD,
 * the branch and the real index untouched), then bundles the session branch and
 * the checkpoint, excluding the commits the desktop has. Prints nothing (exit 0)
 * when the desktop already has everything. A ref whose tip the desktop already
 * has may be left out of the bundle by git.
 */
export const GIT_EXPORT_SCRIPT = `set -e
cd "$1"; sid="$2"; shift 2
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
branch="$(git config --get nimbalyst.branch || git symbolic-ref --quiet --short HEAD || true)"
[ -n "$branch" ] || { echo "git.export: the workspace has no session branch" >&2; exit 1; }
head="$(git rev-parse --verify -q "refs/heads/$branch^{commit}")" || { echo "git.export: branch $branch has no commit" >&2; exit 1; }
idx="/tmp/nim-export-index-$$"
trap 'rm -f "$idx"' EXIT
cp .git/index "$idx" 2>/dev/null || true
GIT_INDEX_FILE="$idx" git add -A
tree="$(GIT_INDEX_FILE="$idx" git write-tree)"
cp_sha="$(git commit-tree "$tree" -p "$head" -m "Nimbalyst checkpoint for session $sid")"
git update-ref "refs/nimbalyst/checkpoints/$sid" "$cp_sha"
ex=""
# The tree too: the last checkpoint is not an ancestor of this one, so without it
# every uncommitted file would go again each turn.
for s; do if git cat-file -e "$s^{commit}" 2>/dev/null; then ex="$ex ^$s ^$s^{tree}"; fi; done
n="$(git rev-list --count "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex)"
[ "$n" -gt 0 ] || exit 0
exec git bundle create -q - "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex
`;

/** The identity of the commits Nimbalyst makes itself. */
export const GIT_IDENTITY = ['GIT_AUTHOR_NAME=Nimbalyst', 'GIT_AUTHOR_EMAIL=checkpoint@nimbalyst.invalid', 'GIT_COMMITTER_NAME=Nimbalyst', 'GIT_COMMITTER_EMAIL=checkpoint@nimbalyst.invalid', 'HOME=/tmp'];

/**
 * git.export: the session branch and its checkpoint, without the commits in
 * `since`. `keep` gets the same bundle, if there is one, and is waited for.
 */
export function exportWorkspace(
  docker: string, run: CommandRunner, target: ExecTarget, sessionId: string, since: string[],
  keep: (bundle: Readable, signal: AbortSignal) => Promise<void>,
): ExecHandle {
  return opHandle(async (io) => {
    const owner = await run(docker, ['exec', target.hostId, 'stat', '-c', '%u:%g', target.workspaceDir]);
    const uidGid = owner.stdout.trim();
    if (owner.code !== 0 || !/^\d+:\d+$/.test(uidGid)) throw new Error(`git.export: cannot read the workspace owner: ${owner.stderr.trim()}`);
    const bundle = new PassThrough();
    const copy = new PassThrough();
    let kept: Promise<void> | undefined;
    bundle.pipe(io.stdout, { end: false });
    bundle.pipe(copy);
    bundle.once('data', () => {
      kept = keep(copy, io.signal).finally(() => copy.resume()); // a copy nobody reads must not hold up the export
    });
    const ended = new Promise((resolve) => bundle.once('end', resolve));
    const code = await pipeChild(docker, [
      'exec', '-u', uidGid, ...GIT_IDENTITY.flatMap((e) => ['-e', e]),
      target.hostId, 'sh', '-c', GIT_EXPORT_SCRIPT, 'sh', target.workspaceDir, sessionId, ...since,
    ], { ...io, stdin: undefined, stdout: bundle });
    bundle.end();
    await ended;
    await kept;
    return code;
  });
}
