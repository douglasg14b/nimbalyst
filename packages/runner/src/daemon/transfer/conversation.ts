// A session's conversation: the Claude Code CLI's projects/ folder on the
// session's home volume. These run in the session host, as root.
//
// Between turns the conversation is a commit in a repository next to it, and a
// save sends the desktop only what it does not have yet. kit.export and
// kit.import, which move all of it as a tar, are for desktops from before that.
import { MISSING_BASE_EXIT, NEWEST_REF } from '../../protocol/transfer.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
import { GIT_STORE_FUNCTIONS } from './gitStore.ts';
import { opHandle, pipeChild } from './helper.ts';

/**
 * The Claude Code CLI's conversation folder name for a cwd: every character
 * other than a letter or digit becomes '-' (/workspaces/project ->
 * -workspaces-project).
 */
export function cwdProjectKey(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Rooted at projects/, so every entry starts with its <cwd-key>/ folder and kit.import can re-key it. */
export const KIT_EXPORT_SCRIPT = 'd="$1/projects"; mkdir -p "$d"; exec tar -C "$d" -cf - .';

/**
 * Swaps the conversation in "$t" in (keeping one previous copy), and gives it to
 * the home's owner. Re-key: the CLI finds a conversation only under its cwd's
 * folder, and one may come from another cwd (rev 3 sessions ran in
 * /workspaces/<sessionId>), so the entries of every other top-level folder move
 * into "$key" (the session's key) unless that name is taken; leftovers stay.
 */
const SWAP_IN = `mkdir -p "$t/$key"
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

/** Extracts a tar from stdin into a temp dir, then SWAP_IN. */
export const KIT_IMPORT_SCRIPT = `set -e
h="$1"; key="$2"
t="$(mktemp -d "$h/.kit-import.XXXXXX")"
if ! tar -C "$t" -xf -; then rm -rf "$t"; echo "kit.import: the tar did not extract" >&2; exit 1; fi
${SWAP_IN}`;

const STORE = '$h/.nim-conversation.git';

/**
 * Commits the conversation on top of "$2", the commit the desktop has, and
 * prints it as a bundle without that one. Prints nothing when nothing changed.
 * When the store no longer has "$2", or the desktop has nothing, the bundle holds
 * everything. Only "$2" and the new commit stay in the store.
 */
export const CONVERSATION_SAVE_SCRIPT = `set -e
h="$1"; since="$2"; store="${STORE}"; d="$h/projects"
${GIT_STORE_FUNCTIONS}
mkdir -p "$d"
open_store
if [ -n "$since" ] && g cat-file -e "$since^{tree}" 2>/dev/null; then keep_only "$since"; else since=""; fi
GIT_INDEX_FILE="$store/nim-index-$$"
export GIT_INDEX_FILE
list="$store/nim-list-$$"
trap 'rm -f "$GIT_INDEX_FILE" "$list"' EXIT
g read-tree --empty
cd "$d"
# Not piped: a listing that failed halfway must fail the save, not shorten it.
find . -name .git -prune -o \\( -type f -o -type l \\) -print0 > "$list"
git -c safe.directory='*' --git-dir="$store" --work-tree="$d" update-index -z --add --remove --stdin < "$list"
tree="$(g write-tree)"
if [ -n "$since" ] && [ "$(g rev-parse "$since^{tree}")" = "$tree" ]; then exit 0; fi
c="$(g commit-tree "$tree" \${since:+-p "$since"} -m 'Nimbalyst conversation')"
g update-ref ${NEWEST_REF} "$c"
g bundle create -q - ${NEWEST_REF} \${since:+"^$since"}
`;

/** Takes a bundle of commit "$3" on stdin, writes its files to a temp dir, then SWAP_IN. */
export const CONVERSATION_RESTORE_SCRIPT = `set -e
h="$1"; key="$2"; c="$3"; store="${STORE}"
${GIT_STORE_FUNCTIONS}
b="$(mktemp)"
GIT_INDEX_FILE="$store/nim-index-$$"
export GIT_INDEX_FILE
trap 'rm -f "$b" "$GIT_INDEX_FILE"' EXIT
cat > "$b"
open_store
receive "$c" "$b" || { echo "conversation.restore: the bundle does not hold commit $c" >&2; exit ${MISSING_BASE_EXIT}; }
keep_only "$c"
t="$(mktemp -d "$h/.kit-import.XXXXXX")"
g read-tree "$c"
if ! (umask 077; git -c safe.directory='*' --git-dir="$store" --work-tree="$t" checkout-index -a -f); then rm -rf "$t"; exit 1; fi
${SWAP_IN}`;

export function exportKit(docker: string, target: ExecTarget): ExecHandle {
  return opHandle((io) => pipeChild(docker, ['exec', target.hostId, 'sh', '-c', KIT_EXPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME], { ...io, stdin: undefined }));
}

export function importKit(docker: string, target: ExecTarget): ExecHandle {
  return opHandle((io) => pipeChild(docker, ['exec', '-i', target.hostId, 'sh', '-c', KIT_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir)], io));
}

/** conversation.save: what the desktop, which has `since`, lacks of the conversation. */
export function saveConversation(docker: string, target: ExecTarget, since: string | undefined): ExecHandle {
  return opHandle((io) => pipeChild(docker, ['exec', target.hostId, 'sh', '-c', CONVERSATION_SAVE_SCRIPT, 'sh', HOST_CLAUDE_HOME, since ?? ''], { ...io, stdin: undefined }));
}

/** conversation.restore: a rebuilt session gets the desktop's copy back. */
export function restoreConversation(docker: string, target: ExecTarget, commit: string): ExecHandle {
  return opHandle((io) => pipeChild(docker, [
    'exec', '-i', target.hostId, 'sh', '-c', CONVERSATION_RESTORE_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), commit,
  ], io));
}
