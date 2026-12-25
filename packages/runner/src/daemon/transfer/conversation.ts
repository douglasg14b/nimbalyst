// A session's conversation: the Claude Code CLI's projects/ folder in its Claude
// home. These run in the session host, as root.
//
// Between turns the conversation is a commit in a repository of its own, so a
// save holds only what the desktop does not have yet. That repository is on the
// session host's own file system, because the session's disks may be full or
// read-only. It is a cache: a session host that lost it saves the whole
// conversation once.
import { MISSING_BASE_EXIT, NEWEST_REF } from '../../protocol/transfer.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
import type { ExecTarget } from '../exec.ts';
import { GIT_STORE_FUNCTIONS } from './gitStore.ts';
import { pipeChild, type BlobIO } from './helper.ts';
import { SAVE_TIMEOUT_S } from './workspace.ts';

export const HOST_CONVERSATION_STORE = '/var/lib/nimbalyst/conversation.git';

/**
 * The Claude Code CLI's conversation folder name for a cwd: every character
 * other than a letter or digit becomes '-' (/workspaces/project ->
 * -workspaces-project).
 */
export function cwdProjectKey(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Commits the conversation on top of the newest commit the desktop has ("$@",
 * newest first) and the store still holds. Prints one line, tab-separated: the
 * commit and the bundle's bytes; then a bundle of it without that one, which is
 * empty when nothing changed. Without such a commit the bundle holds everything.
 * Only that commit and the new one stay in the store. A session without a
 * conversation prints empty fields.
 */
export const CONVERSATION_SAVE_SCRIPT = `set -e
h="$1"; store="$2"; shift 2; d="$h/projects"
[ -d "$h" ] || { echo "the session has no Claude files folder" >&2; exit 1; }
[ -d "$d" ] || { printf '\\t0\\n'; exit 0; }
${GIT_STORE_FUNCTIONS}
umask 077
mkdir -p "$store"
open_store
since=""
for s; do if g cat-file -e "$s^{tree}" 2>/dev/null; then since="$s"; break; fi; done
if [ -n "$since" ]; then keep_only "$since"; fi
rm -f "$store"/nim-*
GIT_INDEX_FILE="$store/nim-index"
export GIT_INDEX_FILE
trap 'rm -f "$store"/nim-*' EXIT
g read-tree --empty
cd "$d"
# Not piped: a listing that failed halfway must fail the save, not shorten it.
find . -name .git -prune -o \\( -type f -o -type l \\) -print0 > "$store/nim-list"
git -c safe.directory='*' --git-dir="$store" --work-tree="$d" update-index -z --add --remove --stdin < "$store/nim-list"
tree="$(g write-tree)"
if [ -n "$since" ] && [ "$(g rev-parse "$since^{tree}")" = "$tree" ]; then printf '%s\\t0\\n' "$since"; exit 0; fi
c="$(g commit-tree "$tree" \${since:+-p "$since"} -m 'Nimbalyst conversation')"
g update-ref ${NEWEST_REF} "$c"
g bundle create -q "$store/nim-bundle" ${NEWEST_REF} \${since:+"^$since"}
printf '%s\\t%s\\n' "$c" "$(($(wc -c < "$store/nim-bundle")))"
cat "$store/nim-bundle"
`;

/**
 * Takes a bundle of commit "$3" on stdin, writes its files to a temp dir and swaps
 * them in, keeping one previous copy. Re-key: the CLI finds a conversation only
 * under its cwd's folder, and one may come from another cwd (rev 3 sessions ran in
 * /workspaces/<sessionId>), so the entries of every other top-level folder move
 * into "$key" (the session's key) unless that name is taken; leftovers stay.
 */
export const CONVERSATION_RESTORE_SCRIPT = `set -e
h="$1"; key="$2"; c="$3"; store="$4"
${GIT_STORE_FUNCTIONS}
b="$(mktemp)"
trap 'rm -f "$b" "$store/nim-index"' EXIT
cat > "$b"
(umask 077; mkdir -p "$store")
open_store
receive "$c" "$b" || { echo "conversation.restore: the bundle does not hold commit $c" >&2; exit ${MISSING_BASE_EXIT}; }
keep_only "$c"
GIT_INDEX_FILE="$store/nim-index"
export GIT_INDEX_FILE
t="$(mktemp -d "$h/.conversation-restore.XXXXXX")"
g read-tree "$c"
if ! (umask 077; git -c safe.directory='*' --git-dir="$store" --work-tree="$t" checkout-index -a -f); then rm -rf "$t"; exit 1; fi
mkdir -p "$t/$key"
for d in "$t"/* "$t"/.[!.]*; do
  [ -d "$d" ] && [ ! -L "$d" ] && [ "$d" != "$t/$key" ] || continue
  for f in "$d"/* "$d"/.[!.]*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    n="\${f##*/}"
    [ -e "$t/$key/$n" ] || [ -L "$t/$key/$n" ] || mv "$f" "$t/$key/$n"
  done
  rmdir "$d" 2>/dev/null || true
done
rm -rf "$h/projects.prev"
if [ -d "$h/projects" ]; then mv "$h/projects" "$h/projects.prev"; fi
mv "$t" "$h/projects"
chown -R "$(stat -c %u:%g "$h")" "$h/projects"
`;

/** `docker` argv that runs CONVERSATION_SAVE_SCRIPT for a session. */
export function conversationSaveArgs(hostId: string, have: string[]): string[] {
  return ['exec', hostId, 'timeout', String(SAVE_TIMEOUT_S), 'sh', '-c', CONVERSATION_SAVE_SCRIPT, 'sh', HOST_CLAUDE_HOME, HOST_CONVERSATION_STORE, ...have];
}

/** conversation.restore: a rebuilt session gets the desktop's copy back. */
export function restoreConversation(docker: string, target: ExecTarget, commit: string, io: BlobIO): Promise<number> {
  return pipeChild(docker, [
    'exec', '-i', target.hostId, 'sh', '-c', CONVERSATION_RESTORE_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), commit, HOST_CONVERSATION_STORE,
  ], io);
}
