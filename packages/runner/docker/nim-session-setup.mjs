#!/usr/bin/env node
// nim-session-setup: runs as root inside a session host, started by the runner
// daemon with one JSON argument (README "Revision 4"): the control server's
// setup spec ({ repo?, defaultImage?, defaultDockerfile? }) plus host facts the
// daemon adds (paths, retarget, the dev container's id label). It
//   1. makes the workspace: clones it from the repo's mirror when missing, or,
//      for a workspace cloned from a base (retarget), moves it to the session's
//      branch;
//   2. starts the dev container: `devcontainer up` for a definition, else the
//      default image; either way an existing container with the id label is
//      reused, so a base's container serves every clone of it;
//   3. picks the dev container's non-root user and links ~/.claude.
// The last stdout line is {"devId","user","workspaceDir","timings"} (timings:
// milliseconds per step that ran: clone, retarget, devcontainer_up,
// default_container, prepare), or {"error"} with the
// whole reason on a failure; progress goes to stderr. Exit 2: invalid spec.
// Exit 3: the mirror lacks a commit (git.push it).
// Every child process gets an argv array; no user data reaches a shell string.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** A conservative subset of git's branch names; git check-ref-format runs too. */
export const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!.*\/$)(?!.*@\{)[A-Za-z0-9._/-]{1,200}$/;
/** A docker image reference that can never be read as an option. */
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const ABS_PATH = /^\/[A-Za-z0-9._/-]*$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*=[A-Za-z0-9._-]*$/;
/** Refs fetched from the mirror during a retarget live here and are deleted afterwards. */
const MIRROR_NS = 'refs/nim-mirror';

export class SetupError extends Error {
  /** @param {number} exitCode @param {string} message */
  constructor(exitCode, message) {
    super(message);
    this.exitCode = exitCode;
  }
}

const bad = (message) => new SetupError(2, message);

/** Validates the daemon's argument and returns a normalized spec. Throws SetupError(2). */
export function validateSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('the setup spec must be an object');
  const path = (key) => {
    const v = raw[key];
    if (typeof v !== 'string' || !ABS_PATH.test(v) || v.includes('..')) throw bad(`${key} must be an absolute path`);
    return v;
  };
  const spec = {
    workspaceDir: path('workspaceDir'),
    mirrorsDir: path('mirrorsDir'),
    claudeHome: path('claudeHome'),
    claudeHomeMount: path('claudeHomeMount'),
    cliBinary: path('cliBinary'),
    cliInContainer: path('cliInContainer'),
    ghBinary: path('ghBinary'),
    ghInContainer: path('ghInContainer'),
    retarget: raw.retarget === true,
    idLabel: raw.idLabel,
    defaultImage: raw.defaultImage,
    defaultDockerfile: raw.defaultDockerfile,
    repo: undefined,
  };
  if (typeof spec.idLabel !== 'string' || !LABEL.test(spec.idLabel)) throw bad('idLabel must be name=value');
  if (typeof spec.defaultImage !== 'string' || !IMAGE.test(spec.defaultImage)) throw bad('defaultImage is not a valid image reference');
  if (spec.defaultDockerfile !== undefined && typeof spec.defaultDockerfile !== 'string') throw bad('defaultDockerfile must be a string');
  if (raw.repo !== undefined) {
    const r = raw.repo ?? {};
    if (typeof r !== 'object') throw bad('repo must be an object');
    if (typeof r.repoId !== 'string' || !COMMIT_SHA.test(r.repoId)) throw bad('repo.repoId must be a commit sha');
    if (typeof r.baseSha !== 'string' || !COMMIT_SHA.test(r.baseSha)) throw bad('repo.baseSha must be a commit sha');
    if (typeof r.branch !== 'string' || !BRANCH.test(r.branch)) throw bad('repo.branch is not a valid branch name');
    if (r.checkpointSha !== undefined && (typeof r.checkpointSha !== 'string' || !COMMIT_SHA.test(r.checkpointSha))) throw bad('repo.checkpointSha must be a commit sha');
    spec.repo = { repoId: r.repoId, baseSha: r.baseSha, branch: r.branch, ...(r.checkpointSha ? { checkpointSha: r.checkpointSha } : {}) };
  }
  return spec;
}

/** Set to 1 for a dev container's lifecycle commands (and, by the daemon, for the CLI's processes). */
export const RUNNER_ENV = 'NIMBALYST_RUNNER';
/** How much of a failed command's output its error keeps (the end, where the failure is). */
export const FAILURE_OUTPUT_CHARS = 8000;

/** The last lines of a failed command's stderr, without JavaScript stack frames (they hide the message). */
export function errorTail(stderr, lines = 5) {
  return stderr.trim().split('\n').filter((line) => !/^\s+at\s/.test(line)).slice(-lines).join('\n').slice(-FAILURE_OUTPUT_CHARS);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * Why `devcontainer up` failed. With `--log-format json` the CLI prints
 * `{"outcome":"error","message","description"}` on stdout: the description names
 * the step ("postCreateCommand from devcontainer.json failed.") and the message the
 * command, but neither carries the command's output. That output is on stderr as
 * JSON log records: `raw` records (a lifecycle command's or docker build's output)
 * and `text` records at info level or above (the CLI's own errors). The rest of
 * stderr is a JavaScript stack trace. The result is the outcome line followed by
 * the last FAILURE_OUTPUT_CHARS of that output; without JSON records, stderr
 * without stack frames.
 */
export function devcontainerFailure(stdout, stderr) {
  let head = '';
  for (const line of stdout.trim().split('\n').reverse()) {
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    if (!value || typeof value !== 'object' || value.outcome !== 'error') continue;
    head = [value.description, value.message].filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim()).join(' ');
    break;
  }
  let output = '';
  for (const line of stderr.split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec.text !== 'string') continue;
    if (rec.type === 'raw') output += rec.text;
    else if (rec.type === 'text' && typeof rec.level === 'number' && rec.level >= 3) output += `${rec.text}\n`;
  }
  output = output.replace(ANSI, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (output.length > FAILURE_OUTPUT_CHARS) {
    const cut = output.slice(-FAILURE_OUTPUT_CHARS);
    const nl = cut.indexOf('\n');
    output = `...\n${nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut}`;
  }
  if (!output) output = errorTail(stderr, 10);
  return [head, output].filter(Boolean).join('\n\nOutput:\n') || 'no output';
}

/**
 * Runs a command with an argv array. Resolves with its exit code and output;
 * throws SetupError(1) on a non-zero exit unless `allowFail`.
 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 1 << 20) stderr = stderr.slice(-(1 << 19)); });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
    child.once('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(new SetupError(1, `${cmd}: ${err.message}`));
    });
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      const result = { code: code ?? 1, stdout, stderr };
      if (result.code !== 0 && !opts.allowFail) {
        const detail = errorTail(stderr, 40);
        reject(new SetupError(1, `${opts.what ?? `${cmd} ${args[0] ?? ''}`} failed (exit ${result.code}): ${detail}`));
      } else {
        resolve(result);
      }
    });
  });
}

const git = (args, opts = {}) => run('git', ['-c', 'safe.directory=*', ...args], { what: `git ${args[0]}`, ...opts });
const log = (line) => process.stderr.write(`[nim-session-setup] ${line}\n`);
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

async function commitExists(ws, rev) {
  return (await git(['cat-file', '-e', `${rev}^{commit}`], { cwd: ws, allowFail: true })).code === 0;
}

async function checkBranchName(branch) {
  if ((await run('git', ['check-ref-format', '--branch', branch], { allowFail: true })).code !== 0) throw bad(`repo.branch ${branch} is not a valid branch name`);
}

/** Restores the checkpoint's tree into the worktree without moving HEAD. */
async function applyCheckpoint(ws, checkpointSha) {
  if (!(await commitExists(ws, checkpointSha))) throw new SetupError(3, `the mirror lacks checkpoint ${checkpointSha}; git.push it first`);
  await git(['restore', `--source=${checkpointSha}`, '--worktree', '--', '.'], { cwd: ws });
}

/**
 * A fresh workspace: a full local clone of the mirror (no alternates), the
 * session branch at its head in the mirror or at baseSha for a new branch, and
 * the checkpoint's tree on a rebuild. A failure removes the half-made workspace.
 */
async function cloneWorkspace(spec) {
  const { repoId, baseSha, branch, checkpointSha } = spec.repo;
  const ws = spec.workspaceDir;
  const mirror = `${spec.mirrorsDir}/${repoId}.git`;
  if (!isDir(mirror)) throw new SetupError(3, `the runner has no mirror for repo ${repoId}; git.push it first`);
  await checkBranchName(branch);
  try {
    await git(['clone', '-q', '--no-checkout', '--no-hardlinks', mirror, ws]);
    let start = baseSha;
    const head = await git(['rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}^{commit}`], { cwd: ws, allowFail: true });
    if (head.code === 0) start = head.stdout.trim();
    else if (!(await commitExists(ws, baseSha))) throw new SetupError(3, `the mirror lacks ${baseSha}; git.push it first`);
    await git(['checkout', '-q', '-B', branch, start], { cwd: ws });
    await git(['config', 'nimbalyst.branch', branch], { cwd: ws });
    await git(['remote', 'remove', 'origin'], { cwd: ws });
    if (checkpointSha) await applyCheckpoint(ws, checkpointSha);
  } catch (err) {
    rmSync(ws, { recursive: true, force: true });
    throw err;
  }
  log(`cloned ${repoId.slice(0, 12)} into ${ws} on ${branch}`);
}

/**
 * A workspace cloned from a base: fetch what the mirror has (into a private
 * ref namespace), then put the session branch where a fresh clone would
 * (the mirror's branch head, else baseSha), drop tracked changes and untracked
 * files (ignored ones such as node_modules stay), and apply the checkpoint.
 */
async function retargetWorkspace(spec) {
  const { repoId, baseSha, branch, checkpointSha } = spec.repo;
  const ws = spec.workspaceDir;
  const mirror = `${spec.mirrorsDir}/${repoId}.git`;
  if (!isDir(mirror)) throw new SetupError(3, `the runner has no mirror for repo ${repoId}; git.push it first`);
  await checkBranchName(branch);
  const previous = (await git(['config', '--get', 'nimbalyst.branch'], { cwd: ws, allowFail: true })).stdout.trim();
  await git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', mirror, `+refs/*:${MIRROR_NS}/*`], { cwd: ws });
  try {
    let start = baseSha;
    const head = await git(['rev-parse', '-q', '--verify', `${MIRROR_NS}/heads/${branch}^{commit}`], { cwd: ws, allowFail: true });
    if (head.code === 0) start = head.stdout.trim();
    else if (!(await commitExists(ws, baseSha))) throw new SetupError(3, `the mirror lacks ${baseSha}; git.push it first`);
    await git(['checkout', '-q', '-f', '-B', branch, start], { cwd: ws });
    await git(['reset', '-q', '--hard'], { cwd: ws });
    await git(['clean', '-q', '-fd'], { cwd: ws });
    await git(['config', 'nimbalyst.branch', branch], { cwd: ws });
    // The base's own branch means nothing to this session.
    if (previous && previous !== branch && BRANCH.test(previous)) await git(['branch', '-q', '-D', previous], { cwd: ws, allowFail: true });
    if (checkpointSha) await applyCheckpoint(ws, checkpointSha);
  } finally {
    const refs = await git(['for-each-ref', '--format=%(refname)', `${MIRROR_NS}/`], { cwd: ws, allowFail: true });
    const input = refs.stdout.split('\n').filter(Boolean).map((ref) => `delete ${ref}\n`).join('');
    if (input) await git(['update-ref', '--stdin'], { cwd: ws, input, allowFail: true });
  }
  log(`retargeted ${ws} to ${branch} at ${baseSha.slice(0, 12)}`);
}

/**
 * The runner's binaries in the dev container, each a single file of the session
 * host image: the Claude Code CLI and the GitHub CLI. A container keeps the
 * mounts it was created with, so one made before a binary was added lacks it.
 */
export function binaryMounts(spec) {
  return [
    { source: spec.cliBinary, target: spec.cliInContainer },
    { source: spec.ghBinary, target: spec.ghInContainer },
  ];
}

function devcontainerDefinition(ws) {
  return existsSync(`${ws}/.devcontainer/devcontainer.json`) || existsSync(`${ws}/.devcontainer.json`);
}

/** `devcontainer up`'s arguments. */
export function devcontainerUpArgs(spec) {
  return [
    'up',
    '--workspace-folder', spec.workspaceDir,
    '--id-label', spec.idLabel,
    '--mount', `type=bind,source=${spec.claudeHome},target=${spec.claudeHomeMount}`,
    // No read-only option here; the binaries are root-owned 0755 and the CLI runs as a non-root user.
    ...binaryMounts(spec).flatMap(({ source, target }) => ['--mount', `type=bind,source=${source},target=${target}`]),
    '--update-remote-user-uid-default', 'never',
    // Seen by onCreate/updateContent/postCreate/postStart commands (the CLI adds remote env to
    // every lifecycle command), so a repo's scripts can skip host-only steps on a runner.
    '--remote-env', `${RUNNER_ENV}=1`,
    '--log-format', 'json',
  ];
}

/** `devcontainer up`; with the stable id label an existing container (a base's) is started, not rebuilt. */
async function devcontainerUp(spec) {
  const started = Date.now();
  const up = await run('devcontainer', devcontainerUpArgs(spec), { what: 'devcontainer up', timeoutMs: 40 * 60_000, allowFail: true });
  if (up.code !== 0) throw new SetupError(1, `devcontainer up failed (exit ${up.code}): ${devcontainerFailure(up.stdout, up.stderr)}`);
  let outcome = null;
  for (const line of up.stdout.trim().split('\n').reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && 'outcome' in value) { outcome = value; break; }
    } catch { /* a log line */ }
  }
  if (!outcome || outcome.outcome !== 'success' || typeof outcome.containerId !== 'string') {
    throw new SetupError(1, `devcontainer up did not report success: ${up.stdout.trim().split('\n').slice(-1)[0] ?? ''}`);
  }
  log(`devcontainer up in ${Math.round((Date.now() - started) / 1000)}s`);
  return { devId: outcome.containerId, userHint: typeof outcome.remoteUser === 'string' ? outcome.remoteUser : '' };
}

/** The default image's container: reused when one with the id label exists, else built (if needed) and run. */
async function defaultContainer(spec) {
  const listed = await run('docker', ['ps', '-a', '--no-trunc', '--filter', `label=${spec.idLabel}`, '--format', '{{.ID}}\t{{.State}}']);
  const rows = listed.stdout.split('\n').map((l) => l.trim().split('\t')).filter(([id]) => id);
  const row = rows.find(([, state]) => state === 'running') ?? rows[0];
  let devId;
  if (row) {
    devId = row[0];
    if (row[1] !== 'running') await run('docker', ['start', devId], { what: 'docker start (dev container)' });
  } else {
    const image = spec.defaultImage;
    if (spec.defaultDockerfile && (await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { allowFail: true })).code !== 0) {
      log(`building ${image}`);
      await run('docker', ['build', '-q', '-t', image, '-'], { input: spec.defaultDockerfile, what: 'docker build (default dev image)', timeoutMs: 15 * 60_000 });
    }
    await run('docker', ['rm', '-f', 'nim-dev'], { allowFail: true });
    const ws = spec.workspaceDir;
    devId = (await run('docker', [
      'run', '-d', '--init',
      '--name', 'nim-dev',
      '--label', spec.idLabel,
      '-v', `${ws}:${ws}`,
      '-v', `${spec.claudeHome}:${spec.claudeHomeMount}`,
      ...binaryMounts(spec).flatMap(({ source, target }) => ['-v', `${source}:${target}:ro`]),
      '-w', ws,
      image, 'sleep', 'infinity',
    ], { what: 'docker run (dev container)', timeoutMs: 15 * 60_000 })).stdout.trim();
  }
  const userHint = (await run('docker', ['inspect', '--format', '{{.Config.User}}', devId], { allowFail: true })).stdout.trim();
  return { devId, userHint };
}

/**
 * Runs as root in the dev container: picks the non-root user (the image's or
 * devcontainer's user if it is not root, else the uid 1000 account, else a new
 * `nim` account), links ~/.claude to the state mount, and hands the workspace
 * and state to that user. Prints the user name.
 */
export const PREPARE_SCRIPT = `set -e
u="\${1%%:*}"; ws="$2"; ch="$3"
if [ -z "$u" ] || [ "$u" = root ] || [ "$u" = 0 ]; then
  u="$(awk -F: '$3==1000 {print $1; exit}' /etc/passwd)"
  if [ -z "$u" ]; then
    useradd -m -u 1000 -s /bin/sh nim >/dev/null 2>&1 || adduser -D -u 1000 nim >/dev/null 2>&1
    u=nim
  fi
fi
line="$(awk -F: -v u="$u" '$1==u || $3==u {print; exit}' /etc/passwd)"
[ -n "$line" ] || { echo "user $u not found in /etc/passwd" >&2; exit 1; }
name="$(echo "$line" | cut -d: -f1)"; uid="$(echo "$line" | cut -d: -f3)"; gid="$(echo "$line" | cut -d: -f4)"; home="$(echo "$line" | cut -d: -f6)"
mkdir -p "$home" "$ch" "$ws"
if [ -e "$home/.claude" ] && [ ! -L "$home/.claude" ]; then mv "$home/.claude" "$home/.claude.image"; fi
ln -sfn "$ch" "$home/.claude"
chown -h "$uid:$gid" "$home/.claude"
chown -R "$uid:$gid" "$ch" "$ws"
printf '%s\\n' "$name"
`;

async function prepare(spec, devId, userHint) {
  const r = await run('docker', ['exec', '-u', 'root', devId, 'sh', '-c', PREPARE_SCRIPT, 'sh', userHint, spec.workspaceDir, spec.claudeHomeMount], { what: 'dev container prepare' });
  const user = r.stdout.trim().split('\n').pop() ?? '';
  if (!user) throw new SetupError(1, 'dev container prepare did not report a user');
  return user;
}

/** Runs fn and records its duration in milliseconds as timings[name], also when it throws. */
export async function timed(timings, name, fn, now = Date.now) {
  const started = now();
  try {
    return await fn();
  } finally {
    timings[name] = Math.max(0, now() - started);
  }
}

export async function setup(spec) {
  const ws = spec.workspaceDir;
  // Milliseconds per step that ran; the daemon reports them as setup.<name>.
  const timings = {};
  if (!isDir(ws)) {
    if (spec.repo) await timed(timings, 'clone', () => cloneWorkspace(spec));
    else mkdirSync(ws, { recursive: true });
  } else if (spec.retarget && spec.repo) {
    await timed(timings, 'retarget', () => retargetWorkspace(spec));
  }
  const { devId, userHint } = devcontainerDefinition(ws)
    ? await timed(timings, 'devcontainer_up', () => devcontainerUp(spec))
    : await timed(timings, 'default_container', () => defaultContainer(spec));
  const user = await timed(timings, 'prepare', () => prepare(spec, devId, userHint));
  return { devId, user, workspaceDir: ws, timings };
}

async function main() {
  let raw;
  try {
    raw = JSON.parse(process.argv[2] ?? '');
  } catch {
    throw bad('usage: nim-session-setup <spec json>');
  }
  const result = await setup(validateSpec(raw));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// Installed as a symlink (/usr/local/bin/nim-session-setup), so compare real paths.
const invoked = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invoked) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    // The whole reason, possibly many lines, for the daemon: stderr also holds progress lines.
    process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    process.exit(err instanceof SetupError ? err.exitCode : 1);
  });
}
