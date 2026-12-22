// A session's conversation: the Claude Code CLI's projects/ folder on the
// session's home volume. These run in the session host, as root.
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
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
 * Extracts into a temp dir, swaps it in (keeping one previous copy), and gives
 * it to the home's owner. Re-key: the CLI finds a conversation only under its
 * cwd's folder, and a kit may come from another cwd (rev 3 sessions ran in
 * /workspaces/<sessionId>), so the entries of every other top-level folder move
 * into "$2" (the session's key) unless that name is taken; leftovers stay.
 */
export const KIT_IMPORT_SCRIPT = `set -e
h="$1"; key="$2"
t="$(mktemp -d "$h/.kit-import.XXXXXX")"
if ! tar -C "$t" -xf -; then rm -rf "$t"; echo "kit.import: the tar did not extract" >&2; exit 1; fi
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

export function exportKit(docker: string, target: ExecTarget): ExecHandle {
  return opHandle((io) => pipeChild(docker, ['exec', target.hostId, 'sh', '-c', KIT_EXPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME], { ...io, stdin: undefined }));
}

export function importKit(docker: string, target: ExecTarget): ExecHandle {
  return opHandle((io) => pipeChild(docker, ['exec', '-i', target.hostId, 'sh', '-c', KIT_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir)], io));
}
