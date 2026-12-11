// The runner side of the user's Claude config (docs/CLAUDE_CONFIG.md). ops.ts
// runs this script for the config.import channel op, in the session host as
// root, on the Claude state volume.

/**
 * Extracts the user's Claude config into a temp dir in the home volume, then
 * swaps each owned entry ("$3"...) in: present in the tar replaces, absent
 * removes. memory/ is copied over projects/"$2"/memory file by file: the
 * desktop's files win, and files only the session wrote stay. Everything goes
 * to the home's owner.
 */
export const CONFIG_IMPORT_SCRIPT = `set -e
h="$1"; key="$2"; shift 2
t="$(mktemp -d "$h/.config-import.XXXXXX")"
if ! tar -C "$t" -xf -; then rm -rf "$t"; echo "config.import: the tar did not extract" >&2; exit 1; fi
own="$(stat -c %u:%g "$h")"
chown -R "$own" "$t"
for n in "$@"; do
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
