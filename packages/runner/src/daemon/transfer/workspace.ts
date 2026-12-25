// A session's commits and uncommitted files, for its save. Runs in the session
// host as the workspace's owner.
import type { CommandRunner } from '../command.ts';
import { HOST_MIRRORS } from '../containers.ts';

/** How long a save script may run in the session host. */
export const SAVE_TIMEOUT_S = 15 * 60;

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

/** The identity of the commits Nimbalyst makes itself. */
export const GIT_IDENTITY = ['GIT_AUTHOR_NAME=Nimbalyst', 'GIT_AUTHOR_EMAIL=checkpoint@nimbalyst.invalid', 'GIT_COMMITTER_NAME=Nimbalyst', 'GIT_COMMITTER_EMAIL=checkpoint@nimbalyst.invalid', 'HOME=/tmp'];

/** `docker` argv that runs WORKSPACE_SAVE_SCRIPT for a session. */
export async function workspaceSaveArgs(
  docker: string, run: CommandRunner, host: { hostId: string; workspaceDir: string }, session: { sessionId: string; repoId?: string; have: string[] },
): Promise<string[]> {
  const owner = await run(docker, ['exec', host.hostId, 'stat', '-c', '%u:%g', host.workspaceDir], { timeoutMs: 30_000 });
  const uidGid = owner.stdout.trim();
  if (owner.code !== 0 || !/^\d+:\d+$/.test(uidGid)) throw new Error(`cannot read the workspace's owner: ${owner.stderr.trim()}`);
  return [
    'exec', '-u', uidGid, ...GIT_IDENTITY.flatMap((e) => ['-e', e]), host.hostId,
    'timeout', String(SAVE_TIMEOUT_S), 'sh', '-c', WORKSPACE_SAVE_SCRIPT, 'sh',
    host.workspaceDir, session.sessionId, session.repoId ? `${HOST_MIRRORS}/${session.repoId}.git` : '', ...session.have,
  ];
}
