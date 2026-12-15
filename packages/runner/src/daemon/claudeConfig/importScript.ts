// The runner side of the user's Claude config (docs/CLAUDE_CONFIG.md). ops.ts
// runs this script for the config.import channel op, in the session host as
// root, on the Claude state volume.
import type { HookCheckReport, SkillDepsReport } from '../../protocol/claudeConfig.ts';
import { SKILL_DEPS_MARKER } from './skillDeps.ts';

/**
 * config.import's one stdout line: the hook check and the skill dependency
 * installs. One line, so a desktop that reads only `hookCheck` still finds it.
 */
export function configImportLine(hookCheck: HookCheckReport, skillDeps: SkillDepsReport): string {
  return `${JSON.stringify({ hookCheck, skillDeps })}\n`;
}

/**
 * Extracts the user's Claude config into a temp dir in the home volume, then
 * swaps each owned entry ("$3"...) in: present in the tar replaces, absent
 * removes. Before an entry is replaced, each node_modules in it that holds a
 * complete skill dependency install (its SKILL_DEPS_MARKER) moves into the same
 * folder of the new copy, when that folder is still there; the install step then
 * keeps it if the lockfile is unchanged (skillDeps.ts). memory/ is copied over
 * projects/"$2"/memory file by file: the desktop's files win, and files only the
 * session wrote stay. Everything goes to the home's owner.
 */
export const CONFIG_IMPORT_SCRIPT = `set -e
h="$1"; key="$2"; shift 2
t="$(mktemp -d "$h/.config-import.XXXXXX")"
if ! tar -C "$t" -xf -; then rm -rf "$t"; echo "config.import: the tar did not extract" >&2; exit 1; fi
own="$(stat -c %u:%g "$h")"
chown -R "$own" "$t"
for n in "$@"; do
  if [ -d "$h/$n" ] && [ ! -L "$h/$n" ] && [ -d "$t/$n" ] && [ ! -L "$t/$n" ]; then
    find "$h/$n" -type d -name node_modules -prune -print | while IFS= read -r m; do
      [ -f "$m/${SKILL_DEPS_MARKER}" ] || continue
      r=\${m#"$h/$n/"}
      case $r in node_modules) p=. ;; *) p=\${r%/node_modules} ;; esac
      if [ -d "$t/$n/$p" ] && [ ! -L "$t/$n/$p" ] && [ ! -e "$t/$n/$r" ]; then mv "$m" "$t/$n/$r" || true; fi
    done
  fi
  rm -rf "$h/$n"
  if [ -e "$t/$n" ] || [ -L "$t/$n" ]; then mv "$t/$n" "$h/$n"; fi
done
if [ -d "$t/memory" ]; then
  mkdir -p "$h/projects/$key/memory"
  chown "$own" "$h/projects" "$h/projects/$key" "$h/projects/$key/memory"
  cp -Rp "$t/memory/." "$h/projects/$key/memory/"
fi
rm -rf "$t"
`;
