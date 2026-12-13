// Channel ops other than `claude` (README "Channel ops"). Each op is an
// ExecHandle like a CLI process, so the process manager streams, buffers,
// detaches and reports `exit` for it the same way; exit code 0 is success.
//
// - kit.export / kit.import run in the session host as root, on the Claude state
//   volume (HOST_CLAUDE_HOME/projects). config.import too, on the user's config
//   entries in that volume; it then checks the copied hooks in the dev
//   container and prints the result as its one stdout line.
// - git.export runs in the session host as the workspace's owner, so refs and
//   objects it writes stay usable by the agent's own git.
// - git.push, git.mirrorHas and readDevcontainerConfig run in a short-lived
//   helper container from the session host image (it carries git), with the
//   `nim-mirrors` volume and no network (helperRunArgs; registryCache.ts uses it too). They need no session: the desktop feeds
//   the mirror before session.ensure. The daemon itself never runs git on the runner.
import { spawn } from 'node:child_process';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { noopLogger, type Logger } from '../log/logger.ts';
import { CLAUDE_CONFIG_ENTRIES, RUNNER_CLAUDE_HOME } from '../protocol/claudeConfig.ts';
import type { ChannelOp, ChannelOpArgs, ListeningPort, SessionRepoSpec } from '../protocol/messages.ts';
import { checkHooks, dockerHookCheckIO } from './claudeConfig/hookCheck.ts';
import { CONFIG_IMPORT_SCRIPT, configImportLine } from './claudeConfig/importScript.ts';
import { dockerSkillDepsIO, installSkillDeps } from './claudeConfig/skillDeps.ts';
import type { CommandRunner } from './command.ts';
import { COMMIT_SHA, HOST_CLAUDE_HOME, HOST_MIRRORS, LABEL_MANAGED, MIRRORS_VOLUME } from './containers.ts';
import { DaemonError } from './errors.ts';
import type { ExecHandle, ExecTarget, ExitStatus } from './exec.ts';
import { Mutex } from './inventory.ts';
import { listListeningPorts, startPortForwardOp } from './ports.ts';

export type DataOp = Exclude<ChannelOp, 'claude'>;
export const DATA_OPS: readonly DataOp[] = ['kit.export', 'kit.import', 'git.push', 'git.export', 'port.forward', 'config.import'];
/**
 * Ops whose input is stdin: a detach may have lost bytes, so they are killed, not
 * resumed. A port forward is a live TCP stream with nothing to replay, so it is too.
 */
export const STDIN_OPS: readonly DataOp[] = ['kit.import', 'git.push', 'port.forward', 'config.import'];
/** Ops that never resume keep only a small replay buffer (it is never read). */
export const SMALL_REPLAY_BYTES = 64 * 1024;

export interface OpRequest {
  op: DataOp;
  sessionId: string;
  opArgs: ChannelOpArgs;
  /** The running session, for ops that act inside it; null when it is not running. */
  target: ExecTarget | null;
}

export interface OpRunner {
  /** Validates and starts an op. Throws a DaemonError for a bad request or a session that is not running. */
  start(req: OpRequest): ExecHandle;
  /** Which of `shas` the mirror for repoId lacks. */
  mirrorHas(repoId: string, shas: string[]): Promise<string[]>;
  /** The TCP ports listening in a running session's dev container. */
  listPorts(target: ExecTarget): Promise<ListeningPort[]>;
}

export interface OpIO {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  signal: AbortSignal;
}

/**
 * An ExecHandle around an async body. `closed` settles after the body returned
 * and stdout/stderr were drained by their reader; a thrown error becomes exit 1
 * with its message on stderr; killLocal() aborts the body's children.
 */
export function opHandle(body: (io: OpIO) => Promise<number>): ExecHandle {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const abort = new AbortController();
  const ended = (stream: PassThrough) => new Promise<void>((resolve) => stream.once('end', resolve));
  const closed = (async (): Promise<ExitStatus> => {
    let status: ExitStatus;
    try {
      const code = await body({ stdin, stdout, stderr, signal: abort.signal });
      status = abort.signal.aborted ? { code: null, signal: 'SIGKILL' } : { code, signal: null };
    } catch (err) {
      stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      status = abort.signal.aborted ? { code: null, signal: 'SIGKILL' } : { code: 1, signal: null };
    }
    const drained = Promise.all([ended(stdout), ended(stderr)]);
    stdout.end();
    stderr.end();
    await drained;
    return status;
  })();
  return { stdin, stdout, stderr, closed, killLocal: () => abort.abort() };
}

/** Runs `cmd args`, piping `stdin` in (or closing it) and stdout/stderr out without ending them. Resolves with the exit code. */
export function pipeChild(cmd: string, args: string[], io: { stdin?: Readable; stdout?: Writable; stderr: Writable; signal: AbortSignal }): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: io.signal });
    child.stdin.on('error', () => {}); // the child may exit before reading everything
    if (io.stdin) io.stdin.pipe(child.stdin);
    else child.stdin.end();
    if (io.stdout) child.stdout.pipe(io.stdout, { end: false });
    else child.stdout.resume();
    child.stderr.pipe(io.stderr, { end: false });
    child.once('error', (err) => {
      if (child.pid === undefined) {
        io.stderr.write(`${cmd}: ${err.message}\n`);
        resolve(127);
      }
    });
    child.once('close', (code) => {
      if (io.stdin) io.stdin.unpipe(child.stdin);
      resolve(code ?? 1);
    });
  });
}

/** Rooted at projects/, so every entry starts with its <cwd-key>/ folder and kit.import can re-key it. */
export const KIT_EXPORT_SCRIPT = 'd="$1/projects"; mkdir -p "$d"; exec tar -C "$d" -cf - .';

/**
 * The Claude Code CLI's conversation folder name for a cwd: every character
 * other than a letter or digit becomes '-' (/workspaces/project ->
 * -workspaces-project).
 */
export function cwdProjectKey(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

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
for s; do if git cat-file -e "$s^{commit}" 2>/dev/null; then ex="$ex ^$s"; fi; done
n="$(git rev-list --count "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex)"
[ "$n" -gt 0 ] || exit 0
exec git bundle create -q - "refs/heads/$branch" "refs/nimbalyst/checkpoints/$sid" $ex
`;

/** Fetches a bundle from stdin into the repo's bare mirror (created on first use). */
export const GIT_PUSH_SCRIPT = `set -e
m="${HOST_MIRRORS}/$1.git"
[ -d "$m" ] || git init -q --bare "$m"
b="$(mktemp)"
trap 'rm -f "$b"' EXIT
cat > "$b"
g() { git -c safe.directory='*' -C "$m" "$@"; }
g bundle verify -q "$b" >/dev/null
set -- '+refs/*:refs/*'
if g bundle list-heads "$b" HEAD | grep -q .; then set -- "$@" '+HEAD:refs/nimbalyst/pushed-head'; fi
g fetch -q --no-write-fetch-head "$b" "$@"
`;

/** Prints "<sha> <type>" for each sha on stdin, or "<sha> missing". */
export const MIRROR_HAS_SCRIPT = `m="${HOST_MIRRORS}/$1.git"
if [ -d "$m" ]; then exec git -c safe.directory='*' -C "$m" cat-file --batch-check='%(objectname) %(objecttype)'; fi
while read -r s; do echo "$s missing"; done
`;

/**
 * Prints the dev-container config nim-session-setup builds for a repo spec: at the
 * checkpoint ($4), else the session branch's ($2) head in the mirror, else baseSha ($3),
 * from .devcontainer/devcontainer.json, else .devcontainer.json. Prints nothing when that
 * commit has neither; exits 3 when the mirror or the commit is missing.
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

const GIT_IDENTITY = ['GIT_AUTHOR_NAME=Nimbalyst', 'GIT_AUTHOR_EMAIL=checkpoint@nimbalyst.invalid', 'GIT_COMMITTER_NAME=Nimbalyst', 'GIT_COMMITTER_EMAIL=checkpoint@nimbalyst.invalid', 'HOME=/tmp'];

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

/**
 * `docker run` argv for a short-lived helper container from the session host image: no
 * network, one daemon-owned named volume, `entrypoint` with `args`.
 */
export function helperRunArgs(opts: { image: string; volume: string; target: string; readOnly: boolean; entrypoint: string; args: string[] }): string[] {
  return [
    'run', '--rm', '-i', '--network', 'none', '--entrypoint', opts.entrypoint,
    '--label', `${LABEL_MANAGED}=helper`,
    '--mount', `type=volume,src=${opts.volume},dst=${opts.target}${opts.readOnly ? ',readonly' : ''}`,
    opts.image, ...opts.args,
  ];
}

export interface DockerOpsOptions {
  run: CommandRunner;
  /** Resolves to the session host image (built if missing); git helpers use it. */
  helperImage: () => Promise<string>;
  docker?: string;
  logger?: Logger;
}

export class DockerOps implements OpRunner {
  private readonly run: CommandRunner;
  private readonly helperImage: () => Promise<string>;
  private readonly docker: string;
  private readonly log: Logger;
  private readonly mirrorLocks = new Map<string, Mutex>();
  private readonly configLocks = new Map<string, Mutex>();

  constructor(opts: DockerOpsOptions) {
    this.run = opts.run;
    this.helperImage = opts.helperImage;
    this.docker = opts.docker ?? 'docker';
    this.log = opts.logger ?? noopLogger;
  }

  start(req: OpRequest): ExecHandle {
    const { op, sessionId, opArgs } = req;
    switch (op) {
      case 'git.push': {
        const repoId = validateRepoId(opArgs.repoId);
        return opHandle((io) => lockOf(this.mirrorLocks, repoId).run(async () => {
          const image = await this.helperImage();
          await this.run(this.docker, ['volume', 'create', '--label', `${LABEL_MANAGED}=1`, MIRRORS_VOLUME]);
          const code = await pipeChild(this.docker, this.helperArgs(image, false, GIT_PUSH_SCRIPT, [repoId]), { ...io, stdout: io.stderr });
          const fields = { sessionId, repoId: repoId.slice(0, 12), code };
          if (code === 0) this.log.info(`git.push into mirror ${repoId.slice(0, 12)}: exit ${code}`, fields);
          else this.log.warn(`git.push into mirror ${repoId.slice(0, 12)}: exit ${code}`, fields);
          return code;
        }));
      }
      case 'port.forward': {
        if (!req.target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.ensure first`);
        return startPortForwardOp(req.target, this.docker);
      }
      case 'kit.export':
      case 'kit.import':
      case 'config.import':
      case 'git.export': {
        const target = req.target;
        if (!target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.ensure first`);
        if (op === 'config.import') {
          // One import per session at a time: a retried import (the desktop re-runs it after a lost
          // channel) waits for the previous one, whose install the in-container time limit bounds,
          // instead of replacing the entries under it.
          return opHandle((io) => lockOf(this.configLocks, sessionId).run(async () => {
            const code = await pipeChild(this.docker, ['exec', '-i', target.hostId, 'sh', '-c', CONFIG_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), ...CLAUDE_CONFIG_ENTRIES], io);
            if (code !== 0) return code;
            const hooks = await checkHooks(dockerHookCheckIO({ docker: this.docker, run: this.run, home: HOST_CLAUDE_HOME, target }));
            // Nobody reads the report of an abandoned import; the next import installs.
            if (io.signal.aborted) return code;
            const deps = await installSkillDeps(dockerSkillDepsIO({ docker: this.docker, run: this.run, home: HOST_CLAUDE_HOME, containerHome: RUNNER_CLAUDE_HOME, entries: CLAUDE_CONFIG_ENTRIES, target }));
            io.stdout.write(configImportLine(hooks, deps));
            return code;
          }));
        }
        if (op === 'kit.export') {
          return opHandle((io) => pipeChild(this.docker, ['exec', target.hostId, 'sh', '-c', KIT_EXPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME], { ...io, stdin: undefined }));
        }
        if (op === 'kit.import') {
          return opHandle((io) => pipeChild(this.docker, ['exec', '-i', target.hostId, 'sh', '-c', KIT_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir)], io));
        }
        const since = validateShas(opArgs.since, 'opArgs.since');
        return opHandle(async (io) => {
          const owner = await this.run(this.docker, ['exec', target.hostId, 'stat', '-c', '%u:%g', target.workspaceDir]);
          const uidGid = owner.stdout.trim();
          if (owner.code !== 0 || !/^\d+:\d+$/.test(uidGid)) throw new Error(`git.export: cannot read the workspace owner: ${owner.stderr.trim()}`);
          return pipeChild(this.docker, [
            'exec', '-u', uidGid, ...GIT_IDENTITY.flatMap((e) => ['-e', e]),
            target.hostId, 'sh', '-c', GIT_EXPORT_SCRIPT, 'sh', target.workspaceDir, sessionId, ...since,
          ], { ...io, stdin: undefined });
        });
      }
      default:
        throw new DaemonError('bad_request', `unknown op ${String(op)}`);
    }
  }

  async mirrorHas(repoId: string, shas: string[]): Promise<string[]> {
    validateRepoId(repoId);
    validateShas(shas, 'shas');
    if (shas.length === 0) return [];
    const image = await this.helperImage();
    const r = await this.run(this.docker, this.helperArgs(image, true, MIRROR_HAS_SCRIPT, [repoId]), { input: `${shas.join('\n')}\n`, timeoutMs: 60_000 });
    if (r.code !== 0) throw new DaemonError('internal', `git.mirrorHas failed (exit ${r.code}): ${r.stderr.trim()}`);
    return missingFrom(shas, r.stdout);
  }

  /**
   * The text of the devcontainer.json the session host's setup builds for `repo`
   * (DEVCONTAINER_CONFIG_SCRIPT), or null when there is none. Throws when the
   * mirror lacks the repo or the commit, or the helper fails.
   */
  async readDevcontainerConfig(repo: SessionRepoSpec): Promise<string | null> {
    const repoId = validateRepoId(repo.repoId);
    const [baseSha, checkpointSha = ''] = validateShas([repo.baseSha, ...(repo.checkpointSha === undefined ? [] : [repo.checkpointSha])], 'repo shas');
    if (typeof repo.branch !== 'string') throw new DaemonError('bad_request', 'repo.branch must be a string');
    const image = await this.helperImage();
    const r = await this.run(this.docker, this.helperArgs(image, true, DEVCONTAINER_CONFIG_SCRIPT, [repoId, repo.branch, baseSha, checkpointSha]), { input: '', timeoutMs: 60_000 });
    if (r.code !== 0) throw new DaemonError('internal', `reading devcontainer.json failed (exit ${r.code}): ${r.stderr.trim()}`);
    return r.stdout.trim() ? r.stdout : null;
  }

  listPorts(target: ExecTarget): Promise<ListeningPort[]> {
    return listListeningPorts(this.run, target, this.docker);
  }

  private helperArgs(image: string, readOnly: boolean, script: string, args: string[]): string[] {
    return helperRunArgs({ image, volume: MIRRORS_VOLUME, target: HOST_MIRRORS, readOnly, entrypoint: 'sh', args: ['-c', script, 'sh', ...args] });
  }
}

/** The key's lock in `locks`, made on first use. */
function lockOf(locks: Map<string, Mutex>, key: string): Mutex {
  let lock = locks.get(key);
  if (!lock) {
    lock = new Mutex();
    locks.set(key, lock);
  }
  return lock;
}
