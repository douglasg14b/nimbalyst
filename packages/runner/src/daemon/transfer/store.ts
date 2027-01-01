// The runner's git stores: bare repositories in a daemon-owned volume that hold
// what desktops already sent, so only the difference crosses their link. This is
// the only code that writes to them. It runs in helper containers from the
// session host image and needs no session: the desktop feeds the store before
// session.ensure. The daemon itself never runs git on the runner.
//
// Readers outside this file: session hosts mount the volume read-only, and
// docker/nim-session-setup.mjs clones workspaces from it.
import { PassThrough, Writable, type Readable } from 'node:stream';

import { errorMessage, noopLogger, type Logger } from '../../log/logger.ts';
import { GITHUB_REPO_URL, withGithubCredentialHelper } from '../../protocol/github.ts';
import type { ChannelOpArgs, SessionRepoSpec } from '../../protocol/messages.ts';
import { MISSING_BASE_EXIT, NEWEST_REF } from '../../protocol/transfer.ts';
import type { CommandRunner } from '../command.ts';
import { COMMIT_SHA, CONFIG_VOLUME, HOST_CONFIG, HOST_MIRRORS, LABEL_MANAGED, MIRRORS_VOLUME } from '../containers.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle } from '../exec.ts';
import { KeyedMutex } from '../inventory.ts';
import { GIT_STORE_FUNCTIONS } from './gitStore.ts';
import { helperRunArgs, opHandle, runHelper, type BlobIO, type ChildIO, type HelperSpec } from './helper.ts';

/**
 * Fetches a bundle from stdin into the repo's store (created on first use).
 * --progress: the desktop gives up on a transfer in which nothing moves.
 */
export const GIT_PUSH_SCRIPT = `set -e
store="${HOST_MIRRORS}/$1.git"
${GIT_STORE_FUNCTIONS}
b="$(mktemp)"
trap 'rm -f "$b"' EXIT
cat > "$b"
open_store
g bundle verify -q "$b" >/dev/null
set -- '+refs/*:refs/*'
if g bundle list-heads "$b" HEAD | grep -q .; then set -- "$@" '+HEAD:refs/nimbalyst/pushed-head'; fi
g fetch --progress --no-write-fetch-head "$b" "$@"
tidy
`;

/**
 * Fetches commits from GitHub ("$2") into the repo's store: "$3" of them, then
 * pairs of a ref to set and its commit, where the store has it afterwards.
 */
export const REPO_FETCH_SCRIPT = `set -e
store="${HOST_MIRRORS}/$1.git"; url="$2"; n="$3"; shift 3
${GIT_STORE_FUNCTIONS}
open_store
specs=""
while [ "$n" -gt 0 ]; do specs="$specs +$1:refs/nimbalyst/github/$1"; shift; n=$((n - 1)); done
g fetch --progress --no-tags --no-write-fetch-head "$url" $specs
while [ $# -gt 0 ]; do
  if g cat-file -e "$2^{commit}" 2>/dev/null; then g update-ref "$1" "$2"; fi
  shift 2
done
tidy
`;

/** Makes "$3" the branch of commit "$2" in the repo's store. The commit comes as HEAD of a bundle on stdin, which is empty when the store has it. */
export const SET_BRANCH_SCRIPT = `set -e
store="${HOST_MIRRORS}/$1.git"
${GIT_STORE_FUNCTIONS}
b="$(mktemp)"
trap 'rm -f "$b"' EXIT
cat > "$b"
open_store
if [ -s "$b" ]; then g fetch -q --no-tags --no-write-fetch-head "$b" HEAD; fi
g update-ref "refs/heads/$3" "$2^{commit}"
tidy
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

/** The refs a desktop keeps for a session: its branch, base and checkpoint. */
const TIP_REF = /^refs\/(heads|nimbalyst)\/(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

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
  receive(repoId: string, sessionId: string, io: BlobIO): Promise<number> {
    return this.write('git.push', repoId, sessionId, (image) => this.helper(image, false, GIT_PUSH_SCRIPT, [repoId]), { ...io, stdout: io.stderr });
  }

  /**
   * repo.fetch: gets commits from GitHub instead of from the desktop. The only
   * helper with a network; the token exists only in its environment.
   */
  fetchFromGithub(opArgs: ChannelOpArgs, token: string | undefined, sessionId: string): ExecHandle {
    const repoId = validateRepoId(opArgs.repoId);
    const shas = validateShas(opArgs.shas, 'opArgs.shas');
    const tips = opArgs.tips ?? [];
    if (typeof opArgs.url !== 'string' || !GITHUB_REPO_URL.test(opArgs.url)) throw new DaemonError('bad_request', 'opArgs.url must be https://github.com/<owner>/<repo>.git');
    if (shas.length === 0) throw new DaemonError('bad_request', 'opArgs.shas is empty');
    if (!Array.isArray(tips) || tips.some((t) => typeof t?.ref !== 'string' || !TIP_REF.test(t.ref))) throw new DaemonError('bad_request', 'opArgs.tips must name branches or nimbalyst refs');
    validateShas(tips.map((t) => t.sha), 'opArgs.tips');
    if (token !== undefined && typeof token !== 'string') throw new DaemonError('bad_request', 'env.GH_TOKEN must be a string');
    const args = [repoId, opArgs.url, String(shas.length), ...shas, ...tips.flatMap((t) => [t.ref, t.sha])];
    return opHandle((io) => this.write('repo.fetch', repoId, sessionId, (image) => ({
      ...this.helper(image, false, REPO_FETCH_SCRIPT, args),
      network: true,
      env: { GIT_TERMINAL_PROMPT: '0', ...(token ? withGithubCredentialHelper({ GH_TOKEN: token }) : {}) },
    }), { ...io, stdout: io.stderr }));
  }

  /**
   * Stores the commits of a session's save. Otherwise the desktop would have to
   * send an agent's commits back before the session can be rebuilt. Resolves
   * whatever happens: without it, the desktop does send them.
   */
  async keep(repoId: string, sessionId: string, bundle: Readable, signal: AbortSignal): Promise<void> {
    try {
      const stderr = new PassThrough().resume();
      await this.write('save', repoId, sessionId, (image) => this.helper(image, false, GIT_PUSH_SCRIPT, [repoId]), { stdin: bundle, stderr, signal });
    } catch (err) {
      this.log.warn(`save: the runner's store did not take the commits: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
    } finally {
      bundle.destroy();
    }
  }

  /** Makes `branch` point to `commit`, which `bundle` brings when the store lacks it. Fails when the store does not have it afterwards. */
  async setBranch(repoId: string, sessionId: string, branch: string, commit: string, bundle: Readable, signal: AbortSignal): Promise<void> {
    if (!TIP_REF.test(`refs/heads/${branch}`)) throw new DaemonError('bad_request', `${branch} is not a branch name`);
    let said = '';
    const stderr = new Writable({ write: (chunk, _encoding, done) => { said += String(chunk); done(); } });
    const code = await this.write('branch', repoId, sessionId, (image) => this.helper(image, false, SET_BRANCH_SCRIPT, [repoId, commit, branch]), { stdin: bundle, stderr, signal });
    if (code !== 0) throw new DaemonError('internal', `the runner's store did not take commit ${commit}: ${said.trim()}`);
  }

  private write(op: string, repoId: string, sessionId: string, spec: (image: string) => HelperSpec, io: ChildIO): Promise<number> {
    if (this.writes.isHeld(repoId)) io.stderr.write('waiting for another transfer of this repository\n');
    return this.writes.run(repoId, async () => {
      const { docker, run } = this.opts;
      const image = await this.opts.helperImage();
      await run(docker, ['volume', 'create', '--label', `${LABEL_MANAGED}=1`, MIRRORS_VOLUME]);
      const code = await runHelper(docker, run, spec(image), io);
      this.log[code === 0 ? 'info' : 'warn'](`${op} into store ${repoId.slice(0, 12)}: exit ${code}`, { sessionId, repoId: repoId.slice(0, 12), code });
      return code;
    });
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

/** Prints the tree $t as a tar, with the memory of the project $key of commit $c in it when there is a $key. */
const ARCHIVE_CONFIG = `if [ -n "$key" ] && m="$(g rev-parse -q --verify "$c:memory/$key")"; then
  t="$({ g ls-tree -z "$t"; printf '040000 tree %s\\tmemory\\0' "$m"; } | g mktree -z)"
fi
g -c tar.umask=0022 archive --format=tar "$t"
`;

/**
 * Takes a bundle on stdin (or nothing), makes "$2" the store's only commit, and
 * prints it as the tar CONFIG_IMPORT_SCRIPT takes: config/ at the root, and the
 * project's memory/"$3" as memory/.
 */
export const CONFIG_UNPACK_SCRIPT = `set -e
store="${HOST_CONFIG}/$1.git"; c="$2"; key="$3"
${GIT_STORE_FUNCTIONS}
b="$(mktemp)"
trap 'rm -f "$b"' EXIT
cat > "$b"
open_store
receive "$c" "$b" || { echo "the runner does not have the config this builds on" >&2; exit ${MISSING_BASE_EXIT}; }
keep_only "$c"
t="$(g rev-parse -q --verify "$c:config" || g mktree </dev/null)"
${ARCHIVE_CONFIG}`;

/**
 * Prints the config of "$2" as such a tar, or of the store's newest commit when
 * another copy has replaced that one since. Changes nothing without a "$3".
 */
export const CONFIG_READ_SCRIPT = `store="${HOST_CONFIG}/$1.git"; c="$2"; key="$3"
${GIT_STORE_FUNCTIONS}
g cat-file -e "$c^{tree}" 2>/dev/null || c="${NEWEST_REF}"
t="$(g rev-parse -q --verify "$c:config" 2>/dev/null)" || { echo "the runner's store has no such config" >&2; exit 1; }
${ARCHIVE_CONFIG}`;

export interface ConfigCommit {
  storeId: string;
  commit: string;
  memoryKey?: string;
}

const STORE_NAME = /^[A-Za-z0-9-]{1,64}$/;

export function validateConfigCommit({ storeId, commit, memoryKey }: { storeId?: unknown; commit?: unknown; memoryKey?: unknown }): ConfigCommit {
  if (typeof storeId !== 'string' || !STORE_NAME.test(storeId)) throw new DaemonError('bad_request', 'opArgs.storeId is not valid');
  if (typeof commit !== 'string' || !COMMIT_SHA.test(commit)) throw new DaemonError('bad_request', 'opArgs.commit must be a commit sha');
  if (memoryKey === undefined) return { storeId, commit };
  if (typeof memoryKey !== 'string' || !STORE_NAME.test(memoryKey)) throw new DaemonError('bad_request', 'opArgs.memoryKey is not valid');
  return { storeId, commit, memoryKey };
}

/** The desktops' Claude configs, only the newest version of each. */
export class ConfigStore {
  private readonly opts: StoreOptions;
  private readonly uses = new KeyedMutex();

  constructor(opts: StoreOptions) {
    this.opts = opts;
  }

  /**
   * Receives the commit from `io.stdin` and hands its files to `extract` as a tar.
   * Resolves with the first exit code that is not 0. The next copy may drop this
   * commit, so it waits until these files are out.
   */
  unpack({ storeId, commit, memoryKey = '' }: ConfigCommit, io: ChildIO, extract: (tar: Readable) => Promise<number>): Promise<number> {
    return this.stream(storeId, false, [CONFIG_UNPACK_SCRIPT, 'sh', storeId, commit, memoryKey], io, extract);
  }

  /** Hands the files of a commit the store already has, or of the one that replaced it, to `extract`. */
  read({ storeId, commit, memoryKey = '' }: ConfigCommit, io: ChildIO, extract: (tar: Readable) => Promise<number>): Promise<number> {
    // A tree with the memory in it is made in the store, which drops it with the next copy.
    return this.stream(storeId, memoryKey === '', [CONFIG_READ_SCRIPT, 'sh', storeId, commit, memoryKey], io, extract);
  }

  private stream(storeId: string, readOnly: boolean, script: string[], io: ChildIO, extract: (tar: Readable) => Promise<number>): Promise<number> {
    return this.uses.run(storeId, async () => {
      const { docker, run } = this.opts;
      const image = await this.opts.helperImage();
      await run(docker, ['volume', 'create', '--label', `${LABEL_MANAGED}=1`, CONFIG_VOLUME]);
      const tar = new PassThrough();
      const unpacked = runHelper(docker, run, { image, volume: CONFIG_VOLUME, target: HOST_CONFIG, readOnly, entrypoint: 'sh', args: ['-c', ...script] }, { ...io, stdout: tar });
      void unpacked.finally(() => tar.end());
      // No tar when the commit could not be received: an empty one must not replace the session's config.
      const hasTar = new Promise<boolean>((resolve) => tar.once('readable', () => resolve(tar.readableLength > 0)));
      const extractCode = (await hasTar) ? await extract(tar) : 1;
      tar.resume(); // an extract that stopped early must not leave the helper blocked on its output
      return (await unpacked) || extractCode;
    });
  }
}
