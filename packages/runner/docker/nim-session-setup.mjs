#!/usr/bin/env node
// nim-session-setup: runs as root inside a session host, started by the runner
// daemon with one JSON argument (README "Revision 4"): the control server's
// setup spec ({ repo?, defaultImage?, defaultDockerfile? }) plus host facts the
// daemon adds (paths, retarget, the dev container's id label). It
//   1. makes the workspace: clones it from the repo's mirror when missing, or,
//      for a workspace cloned from a base (retarget), moves it to the session's
//      branch;
//   2. starts the dev container: `devcontainer up` with the runner's Features for a
//      definition, else the default image; either way an existing container with
//      the id label is reused, so a base's container serves every clone of it. A dev container
//      that has its own dockerd is pointed at the runner's registry mirror
//      before any of the repo's lifecycle commands run (`up --skip-post-create`,
//      then `run-user-commands`);
//   3. picks the dev container's non-root user and links ~/.claude.
// `nim-session-setup --mirror-relay <url>` instead relays MIRROR_RELAY_PORT to the
// mirror; the session host's entrypoint runs it (see startMirrorRelay).
// The last stdout line is {"devId","user","workspaceDir","timings","featuresMissing"?,"featuresFailed"?}
// (timings: milliseconds per step that ran: clone, retarget, devcontainer_up,
// default_container, prepare; featuresMissing: the runner's Features the dev
// container lacks, read from its devcontainer.metadata label; featuresFailed: why
// `devcontainer up` failed with the runner's Features, when it then succeeded
// without them), or {"error"} with the
// whole reason on a failure; progress goes to stderr. Exit 2: invalid spec.
// Exit 3: the mirror lacks a commit (git.push it).
// Every child process gets an argv array; no user data reaches a shell string.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** A conservative subset of git's branch names; git check-ref-format runs too. */
export const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!.*\/$)(?!.*@\{)[A-Za-z0-9._/-]{1,200}$/;
/** A docker image reference that can never be read as an option. */
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const ABS_PATH = /^\/[A-Za-z0-9._/-]*$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*=[A-Za-z0-9._-]*$/;
/** An OCI Dev Container Feature reference, pinned to a tag or digest. */
const FEATURE_REF = /^[a-z0-9][a-z0-9._-]*(\.[a-z0-9-]+)+(\/[a-z0-9._-]+)+(:[A-Za-z0-9._-]+|@sha256:[0-9a-f]{64})$/;
const FEATURE_OPTION = /^[A-Za-z][A-Za-z0-9_]*$/;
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
    // Checked where it is used: a mirror that cannot be used never fails a session.
    registryMirror: typeof raw.registryMirror === 'string' ? raw.registryMirror : '',
    idLabel: raw.idLabel,
    defaultImage: raw.defaultImage,
    defaultDockerfile: raw.defaultDockerfile,
    repo: undefined,
  };
  if (typeof spec.idLabel !== 'string' || !LABEL.test(spec.idLabel)) throw bad('idLabel must be name=value');
  if (typeof spec.defaultImage !== 'string' || !IMAGE.test(spec.defaultImage)) throw bad('defaultImage is not a valid image reference');
  if (spec.defaultDockerfile !== undefined && typeof spec.defaultDockerfile !== 'string') throw bad('defaultDockerfile must be a string');
  spec.additionalFeatures = validateFeatures(raw.additionalFeatures);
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

/** additionalFeatures: { "<feature ref>": { <option>: string | boolean } }, the daemon's runtime table. */
function validateFeatures(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('additionalFeatures must be an object');
  for (const [ref, options] of Object.entries(raw)) {
    if (!FEATURE_REF.test(ref)) throw bad(`additionalFeatures: ${ref} is not a pinned feature reference`);
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw bad(`additionalFeatures: ${ref} options must be an object`);
    for (const [key, value] of Object.entries(options)) {
      if (!FEATURE_OPTION.test(key) || (typeof value !== 'string' && typeof value !== 'boolean')) throw bad(`additionalFeatures: ${ref} option ${key} is invalid`);
    }
  }
  return raw;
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
  const { head, output } = failureParts(stdout, stderr);
  return [head, output].filter(Boolean).join('\n\nOutput:\n') || 'no output';
}

/** devcontainerFailure's two parts: the outcome line, and the build and command output. */
function failureParts(stdout, stderr) {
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
  return { head, output };
}

/** Calls onLine with each complete line of the chunks it is given. */
function lineReader(onLine) {
  let rest = '';
  return (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) onLine(line);
  };
}

/**
 * The step a line of build output starts: an image build step ("step 2/5: RUN ..."), the
 * image export, or a lifecycle command. Null for any other line, so no command output
 * (which may hold secrets) is ever reported.
 */
export function progressStep(line) {
  const text = line.replace(ANSI, '').trim();
  const step = /^#\d+ \[(?:[^\]]*\s)?(\d+\/\d+)\] (.+)$/.exec(text);
  if (step) return `step ${step[1]}: ${step[2]}`.slice(0, 200);
  if (/^#\d+ exporting to image$/.test(text)) return 'saving the image';
  const command = /^Running the (\w+) from /.exec(text);
  return command ? `running ${command[1]}` : null;
}

/** Reads `docker build` output (plain progress) and reports each step it starts. */
const buildProgress = (report) => lineReader((line) => {
  const step = progressStep(line);
  if (step) report(step);
});

/** The same for the devcontainer CLI's `--log-format json` stderr, whose `raw` records hold that output. */
export function devcontainerProgress(report) {
  const output = buildProgress(report);
  return lineReader((line) => {
    if (!line.startsWith('{')) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    if (rec?.type === 'raw' && typeof rec.text === 'string') output(rec.text);
  });
}

/**
 * Runs a command with an argv array. Resolves with its exit code and output;
 * throws SetupError(1) on a non-zero exit unless `allowFail`. `onStderr` gets
 * stderr as it arrives.
 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 1 << 20) stderr = stderr.slice(-(1 << 19));
      opts.onStderr?.(d);
    });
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
/** The step the setup is at; the daemon passes these lines on (containers.ts SETUP_PROGRESS). */
const progress = (step) => log(`progress: ${step}`);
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
 * Where the session branch starts: its head in the mirror (`headRef`), or baseSha
 * for a new branch. The mirror can have a session's last commits without its
 * branch pointing at them. The checkpoint's parent is the branch head it was
 * made at, so a rebuild starts there when that is further along.
 */
async function startCommit(ws, { baseSha, checkpointSha }, headRef) {
  let start = baseSha;
  const head = await git(['rev-parse', '-q', '--verify', `${headRef}^{commit}`], { cwd: ws, allowFail: true });
  if (head.code === 0) start = head.stdout.trim();
  else if (!(await commitExists(ws, baseSha))) throw new SetupError(3, `the mirror lacks ${baseSha}; git.push it first`);
  if (checkpointSha && (await git(['merge-base', '--is-ancestor', start, `${checkpointSha}^1`], { cwd: ws, allowFail: true })).code === 0) start = `${checkpointSha}^1`;
  return start;
}

/**
 * A fresh workspace: a full local clone of the mirror (no alternates), the
 * session branch at its start commit, and the checkpoint's tree on a rebuild. A failure removes the half-made workspace.
 */
async function cloneWorkspace(spec) {
  const { repoId, branch, checkpointSha } = spec.repo;
  const ws = spec.workspaceDir;
  const mirror = `${spec.mirrorsDir}/${repoId}.git`;
  if (!isDir(mirror)) throw new SetupError(3, `the runner has no mirror for repo ${repoId}; git.push it first`);
  await checkBranchName(branch);
  try {
    // Copies the mirror's files, so it fails when a transfer to the mirror replaces one of them meanwhile.
    const clone = () => git(['clone', '-q', '--no-checkout', '--no-hardlinks', mirror, ws]);
    await clone().catch((err) => {
      log(`cloning again: ${err.message}`);
      return clone();
    });
    await git(['checkout', '-q', '-B', branch, await startCommit(ws, spec.repo, `refs/remotes/origin/${branch}`)], { cwd: ws });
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
 * ref namespace), then put the session branch where a fresh clone would, drop
 * tracked changes and untracked files (ignored ones such as node_modules stay),
 * and apply the checkpoint.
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
    await git(['checkout', '-q', '-f', '-B', branch, await startCommit(ws, spec.repo, `${MIRROR_NS}/heads/${branch}`)], { cwd: ws });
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

const hasFeatures = (spec) => Object.keys(spec.additionalFeatures).length > 0;

/**
 * `devcontainer up`'s arguments. `withFeatures` adds the runner's Features (the Node
 * runtime, docs/CLAUDE_CONFIG.md "Runtimes") on top of the repo's config. They are pinned by
 * digest, so they never share a key with a Feature the repo declares (the CLI skips an
 * additional Feature whose key the config already has): both install, the runner's last.
 */
export function devcontainerUpArgs(spec, withFeatures = true) {
  return [
    'up',
    '--workspace-folder', spec.workspaceDir,
    '--id-label', spec.idLabel,
    ...(withFeatures && hasFeatures(spec) ? ['--additional-features', JSON.stringify(spec.additionalFeatures)] : []),
    '--mount', `type=bind,source=${spec.claudeHome},target=${spec.claudeHomeMount}`,
    // No read-only option here; the binaries are root-owned 0755 and the CLI runs as a non-root user.
    ...binaryMounts(spec).flatMap(({ source, target }) => ['--mount', `type=bind,source=${source},target=${target}`]),
    '--update-remote-user-uid-default', 'never',
    // The lifecycle commands run afterwards, through run-user-commands, once the dev
    // container's own dockerd (if any) uses the registry mirror.
    '--skip-post-create',
    '--log-format', 'json',
  ];
}

/**
 * `devcontainer run-user-commands`' arguments: the lifecycle commands `up` skipped, in the
 * same container. The CLI keeps its markers in the container, so onCreate and postCreate
 * still run once per container and postStart once per start (checked against 0.92.0).
 */
export function devcontainerUserCommandsArgs(spec, devId) {
  return [
    'run-user-commands',
    '--workspace-folder', spec.workspaceDir,
    '--container-id', devId,
    '--id-label', spec.idLabel,
    // Seen by onCreate/updateContent/postCreate/postStart commands (the CLI adds remote env to
    // every lifecycle command), so a repo's scripts can skip host-only steps on a runner.
    '--remote-env', `${RUNNER_ENV}=1`,
    '--log-format', 'json',
  ];
}

/** The session host relays this port, on every address it has, to the runner's registry mirror. */
export const MIRROR_RELAY_PORT = 47500;

/** An http(s) registry mirror URL without path or trailing slash, or null when it is not one. */
export function mirrorUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
  return `${u.protocol}//${u.host}`;
}

/**
 * The mirror URL for a dev container's own dockerd. Under the runner's defaults the
 * mirror is on the runner's docker0 address (172.17.0.1), which a dockerd nested two
 * levels down also picks for its own bridge, so it cannot reach it there. It reaches an
 * http mirror through the session host's relay instead, at its default gateway (an
 * address of the session host). With the session host's network (or an https mirror,
 * whose certificate names the mirror) the URL is used as is.
 */
export function devMirrorUrl(mirror, { networkMode, gateway }) {
  if (networkMode === 'host' || !mirror.startsWith('http://') || !gateway) return mirror;
  return `http://${gateway.includes(':') ? `[${gateway}]` : gateway}:${MIRROR_RELAY_PORT}`;
}

/**
 * /etc/docker/daemon.json with `url` added to registry-mirrors (and, for http, its
 * host:port to insecure-registries), every other key and entry kept; entries an earlier
 * run added for another relay address are replaced. `text` null means no file.
 * Returns { text, changed } or { error } when the file must be left alone.
 */
export function mergeDaemonJson(text, url) {
  let config = {};
  if (text !== null && text.trim()) {
    try { config = JSON.parse(text); } catch (err) { return { error: `it is not valid JSON (${err.message})` }; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return { error: 'it is not a JSON object' };
  }
  const mirrors = config['registry-mirrors'] ?? [];
  const insecure = config['insecure-registries'] ?? [];
  if (!Array.isArray(mirrors) || !Array.isArray(insecure)) return { error: 'registry-mirrors or insecure-registries is not a list' };
  const bare = (s) => (typeof s === 'string' ? s.replace(/\/+$/, '') : s);
  const staleRelay = (s, current) => typeof s === 'string' && s.endsWith(`:${MIRROR_RELAY_PORT}`) && s !== current;
  const hostPort = url.startsWith('http://') ? url.slice('http://'.length) : null;
  const nextMirrors = mirrors.filter((m) => !staleRelay(bare(m), url));
  if (!nextMirrors.some((m) => bare(m) === url)) nextMirrors.push(url);
  const nextInsecure = insecure.filter((r) => !staleRelay(r, hostPort));
  if (hostPort && !nextInsecure.includes(hostPort)) nextInsecure.push(hostPort);
  const changed = JSON.stringify(nextMirrors) !== JSON.stringify(mirrors) || JSON.stringify(nextInsecure) !== JSON.stringify(insecure);
  const next = { ...config, 'registry-mirrors': nextMirrors };
  if (nextInsecure.length || 'insecure-registries' in config) next['insecure-registries'] = nextInsecure;
  return { text: `${JSON.stringify(next, null, 2)}\n`, changed };
}

/**
 * Root in the dev container: "absent" without a dockerd binary, "flags" when a running
 * dockerd sets registry options on its command line (the same keys in daemon.json would
 * stop it from starting), else "present" and the file, or "missing".
 */
export const DOCKERD_PROBE_SCRIPT = `command -v dockerd >/dev/null 2>&1 || { echo absent; exit 0; }
for p in /proc/[0-9]*; do
  [ "$(cat "$p/comm" 2>/dev/null)" = dockerd ] || continue
  if tr '\\000' '\\n' < "$p/cmdline" 2>/dev/null | grep -qE '^--(registry-mirror|insecure-registry)'; then echo flags; exit 0; fi
done
if [ -e /etc/docker/daemon.json ]; then echo present; cat /etc/docker/daemon.json || exit 1; else echo missing; fi
`;

/**
 * Root in the dev container: writes stdin to /etc/docker/daemon.json atomically, then makes
 * a running dockerd reload it (SIGHUP; registry-mirrors and insecure-registries are
 * reloadable) once it answers, since a dockerd still starting may not handle SIGHUP yet.
 * One that has not started reads the file when it does. Prints what it did.
 */
export const DOCKERD_MIRROR_SCRIPT = `set -e
mkdir -p /etc/docker
cat > /etc/docker/daemon.json.nim-tmp
mv -f /etc/docker/daemon.json.nim-tmp /etc/docker/daemon.json
set +e
pids=""
for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = dockerd ] && pids="$pids \${p#/proc/}"; done
[ -n "$pids" ] || { echo "written; dockerd reads it when it starts"; exit 0; }
i=0
until docker version >/dev/null 2>&1 || { ! command -v docker >/dev/null 2>&1 && [ -S /var/run/docker.sock ]; }; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || { echo "written; dockerd did not answer within 60 s, so it was not reloaded"; exit 0; }
  sleep 1
done
kill -HUP $pids && echo "written; dockerd reloaded"
`;

/**
 * Points the dev container's own dockerd, if it has one, at the runner's registry mirror
 * (devMirrorUrl) through /etc/docker/daemon.json. Idempotent, so reused containers go
 * through it too. Never fails the session: any problem is logged and the dev container
 * keeps pulling from Docker Hub.
 */
async function pointDockerdAtMirror(spec, devId) {
  if (!spec.registryMirror) return;
  const mirror = mirrorUrl(spec.registryMirror);
  if (!mirror) {
    log(`registry mirror ${spec.registryMirror} is not an http(s) URL; the dev container's dockerd is left as is`);
    return;
  }
  try {
    const probe = await run('docker', ['exec', '-u', 'root', devId, 'sh', '-c', DOCKERD_PROBE_SCRIPT], { what: 'dockerd probe', timeoutMs: 60_000 });
    const [status, ...file] = probe.stdout.split('\n');
    if (status === 'absent') return;
    if (status === 'flags') {
      log('the dev container\'s dockerd sets registry options on its command line; its daemon.json is left as is');
      return;
    }
    const inspected = await run('docker', ['inspect', '--format', '{{.HostConfig.NetworkMode}}|{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}', devId], { what: 'docker inspect (dev container network)' });
    const [networkMode = '', gateways = ''] = inspected.stdout.trim().split('|');
    const url = devMirrorUrl(mirror, { networkMode, gateway: gateways.trim().split(/\s+/).find(Boolean) ?? '' });
    const merged = mergeDaemonJson(status === 'present' ? file.join('\n') : null, url);
    if (merged.error) {
      log(`the dev container's /etc/docker/daemon.json is left as is: ${merged.error}`);
      return;
    }
    if (!merged.changed) {
      log(`the dev container's dockerd already uses the registry mirror ${url}`);
      return;
    }
    const w = await run('docker', ['exec', '-i', '-u', 'root', devId, 'sh', '-c', DOCKERD_MIRROR_SCRIPT], { input: merged.text, what: 'dockerd mirror config', timeoutMs: 120_000 });
    log(`the dev container's dockerd uses the registry mirror ${url}: ${w.stdout.trim().split('\n').pop() ?? ''}`);
  } catch (err) {
    log(`the dev container's dockerd keeps pulling from Docker Hub: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * How long the relay waits to reach the mirror before dropping the dev container's
 * connection. The mirror is on the same host, so a connect that takes longer means it is
 * unreachable (a firewall dropping the packets); dropping the connection makes the nested
 * dockerd fall back to Docker Hub at once instead of waiting out the kernel's SYN retries.
 */
export const MIRROR_CONNECT_TIMEOUT_MS = 3000;

/**
 * Relays `port` on every address of the session host to an http mirror. Dev containers
 * reach it at their default gateway (devMirrorUrl). Inside the session's VM only.
 */
export function startMirrorRelay(mirror, port = MIRROR_RELAY_PORT, connectTimeoutMs = MIRROR_CONNECT_TIMEOUT_MS) {
  const u = new URL(mirror);
  const target = { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80) };
  const server = net.createServer((client) => {
    const upstream = net.connect(target);
    const timer = setTimeout(() => {
      log(`the registry mirror ${mirror} did not accept a connection within ${connectTimeoutMs} ms; the dev container's dockerd falls back to Docker Hub`);
      close();
    }, connectTimeoutMs);
    upstream.once('connect', () => clearTimeout(timer));
    const close = () => { clearTimeout(timer); client.destroy(); upstream.destroy(); };
    for (const s of [client, upstream]) {
      s.on('error', close);
      s.on('close', close);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.listen(port);
  return server;
}

/**
 * Why a Feature's install script failed, or '' when the build failed some other way. The
 * CLI ends a failed install script with `ERROR: Feature "<name>" (<ref>) failed to install!`;
 * the summary is that line and the one before it (the script's own error), without
 * buildkit's step prefix.
 */
export function featureFailureSummary(stdout, stderr) {
  const lines = failureParts(stdout, stderr).output.split('\n').map((l) => l.replace(/^#\d+ [\d.]+ /, '').trim()).filter(Boolean);
  const at = lines.findIndex((l) => l.startsWith('ERROR: Feature '));
  return at < 0 ? '' : lines.slice(Math.max(0, at - 1), at + 1).join(' | ').slice(0, 600);
}

/**
 * `devcontainer up` with the runner's Features, and once more without them when a Feature's
 * install script failed (a distro it does not support, such as Alpine, which lacks bash).
 * Any other failure (the repo's own build, a Feature that could not be fetched) is not
 * retried. `runUp` runs the CLI with the given arguments. Returns the result that counts,
 * and, when the retry succeeded, the first failure's summary (`featuresFailed`) for the
 * one report. When the retry fails too, its failure is the one reported.
 */
export async function upWithFeatureFallback(spec, runUp) {
  const first = await runUp(devcontainerUpArgs(spec, true));
  if (first.code === 0 || !hasFeatures(spec)) return { up: first, featuresFailed: '' };
  const featuresFailed = featureFailureSummary(first.stdout, first.stderr);
  if (!featuresFailed) return { up: first, featuresFailed: '' };
  log(`devcontainer up failed with the runner's Features (exit ${first.code}); retrying without them: ${featuresFailed}`);
  const up = await runUp(devcontainerUpArgs(spec, false));
  return { up, featuresFailed: up.code === 0 ? featuresFailed : '' };
}

/**
 * The runner's Features the dev container lacks, from its `devcontainer.metadata` label
 * (the CLI lists every Feature it applied there by reference). The container keeps the
 * label, so a reused container (a clone of a base) answers the same as its first build.
 * An unreadable label lacks none: only a container known to be built without them is reported.
 */
export function missingFeatures(labelText, spec) {
  let entries;
  try {
    entries = JSON.parse(labelText);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const applied = new Set(entries.map((e) => (e && typeof e === 'object' ? e.id : undefined)).filter((id) => typeof id === 'string'));
  return Object.keys(spec.additionalFeatures).filter((ref) => !applied.has(ref));
}

/**
 * `devcontainer up` without the lifecycle commands, the registry mirror for the dev
 * container's own dockerd, then the lifecycle commands. With the stable id label an
 * existing container (a base's) is started, not rebuilt. Either CLI step's failure is
 * reported the same way.
 */
async function devcontainerUp(spec) {
  const started = Date.now();
  // Both attempts share up's 40 minutes.
  const { up, featuresFailed } = await upWithFeatureFallback(spec, (args) => run('devcontainer', args, {
    what: 'devcontainer up', timeoutMs: Math.max(60_000, 40 * 60_000 - (Date.now() - started)), allowFail: true,
    onStderr: devcontainerProgress(progress),
  }));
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
  const devId = outcome.containerId;
  await pointDockerdAtMirror(spec, devId);
  // Both CLI steps share up's 40 minutes, which stay inside the daemon's limit for the whole script.
  const left = Math.max(60_000, 40 * 60_000 - (Date.now() - started));
  const cmds = await run('devcontainer', devcontainerUserCommandsArgs(spec, devId), {
    what: 'devcontainer run-user-commands', timeoutMs: left, allowFail: true, onStderr: devcontainerProgress(progress),
  });
  if (cmds.code !== 0) throw new SetupError(1, `devcontainer up failed (exit ${cmds.code}): ${devcontainerFailure(cmds.stdout, cmds.stderr)}`);
  log(`devcontainer up in ${Math.round((Date.now() - started) / 1000)}s`);
  const label = hasFeatures(spec)
    ? (await run('docker', ['inspect', '--format', '{{index .Config.Labels "devcontainer.metadata"}}', devId], { allowFail: true })).stdout.trim()
    : '';
  const featuresMissing = hasFeatures(spec) ? missingFeatures(label, spec) : [];
  return { devId, userHint: typeof outcome.remoteUser === 'string' ? outcome.remoteUser : '', featuresFailed, featuresMissing };
}

/**
 * The default image's container: reused when one with the id label exists, else built (if
 * needed) and run. It gets no Features: the runner's own image carries Node and Corepack, and
 * an operator's image is used as is.
 */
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
      await run('docker', ['build', '-t', image, '-'], {
        input: spec.defaultDockerfile, what: 'docker build (default dev image)', timeoutMs: 15 * 60_000, onStderr: buildProgress(progress),
      });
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
  await pointDockerdAtMirror(spec, devId);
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
  const { devId, userHint, featuresFailed, featuresMissing } = devcontainerDefinition(ws)
    ? await timed(timings, 'devcontainer_up', () => devcontainerUp(spec))
    : await timed(timings, 'default_container', () => defaultContainer(spec));
  const user = await timed(timings, 'prepare', () => prepare(spec, devId, userHint));
  return {
    devId, user, workspaceDir: ws, timings,
    ...(featuresMissing?.length ? { featuresMissing } : {}),
    ...(featuresFailed ? { featuresFailed } : {}),
  };
}

async function main() {
  if (process.argv[2] === '--mirror-relay') {
    const mirror = mirrorUrl(process.argv[3]);
    if (!mirror?.startsWith('http://')) throw bad('usage: nim-session-setup --mirror-relay http://<host>:<port>');
    const server = startMirrorRelay(mirror);
    server.once('listening', () => log(`relaying port ${MIRROR_RELAY_PORT} to the registry mirror ${mirror}`));
    await new Promise((_, reject) => server.once('error', reject));
    return;
  }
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
