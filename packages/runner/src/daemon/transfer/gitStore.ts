// Shell functions for the bare repositories transfers write to on the runner.
// They run in the session host image (busybox sh), on `$store`.
import { NEWEST_REF } from '../../protocol/transfer.ts';

/** Files are stored and written back byte for byte, whatever .gitattributes says. */
export const VERBATIM_ATTRIBUTES = '* -text -eol -ident -filter -working-tree-encoding -export-ignore -export-subst';

/**
 * - `g`: git on the store. unpackLimit=1 makes a fetch arrive as one pack, which
 *   appears only when complete: a commit that is there has all its files.
 * - `open_store`: creates it, or completes one whose creation was interrupted.
 * - `receive <commit> <bundle>`: the store has the commit afterwards. Fails when
 *   the bundle does not lead to it, e.g. because it builds on a commit that is gone.
 * - `keep_only <commit>`: drops everything else. The store would otherwise grow
 *   with every version of files that change on every transfer.
 * - `tidy`: for a store that keeps everything, merges small packs as they add up.
 *   It drops nothing, and a failure is left for the next time.
 */
export const GIT_STORE_FUNCTIONS = `
g() { git -c safe.directory='*' -c fetch.unpackLimit=1 -c gc.auto=0 -c maintenance.auto=false -c user.name=Nimbalyst -c user.email=checkpoint@nimbalyst.invalid -C "$store" "$@"; }
open_store() {
  git init -q --bare "$store"
  mkdir -p "$store/info"
  echo '${VERBATIM_ATTRIBUTES}' > "$store/info/attributes"
}
receive() {
  if g cat-file -e "$1^{tree}" 2>/dev/null; then return 0; fi
  [ -s "$2" ] || return 1
  g bundle verify -q "$2" >/dev/null 2>&1 || return 1
  g fetch -q --no-tags --no-write-fetch-head "$2" "+${NEWEST_REF}:refs/nimbalyst/incoming" || return 1
  g cat-file -e "$1^{tree}" 2>/dev/null
}
keep_only() {
  g update-ref ${NEWEST_REF} "$1"
  if g rev-parse -q --verify refs/nimbalyst/incoming >/dev/null; then g update-ref -d refs/nimbalyst/incoming; fi
  if [ "$(cat "$store/shallow" 2>/dev/null)" = "$1" ]; then return 0; fi
  echo "$1" > "$store/shallow"
  g reflog expire --expire=now --all
  g repack -adq
  g prune --expire=now
}
tidy() { g repack -q -d --geometric=2 || true; }
`;
