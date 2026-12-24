// How the daemon starts and signals a CLI process inside a container. The
// process manager only sees the ExecBackend interface, so tests substitute a
// fake that spawns local processes or in-memory streams.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';

/**
 * Where a process runs: the session's dev container, which lives inside its
 * session host (a container, a microVM under Kata, with its own dockerd).
 */
export interface ExecTarget {
  /** The session host, a container on the runner's engine. */
  hostId: string;
  /** The dev container, on the session host's engine. */
  containerId: string;
  user: string;
  workspaceDir: string;
}

/** `docker` argv that runs `docker <innerArgs>` inside the session host, against its engine. */
export function inHost(hostId: string, innerArgs: string[], outerFlags: string[] = []): string[] {
  return ['exec', ...outerFlags, hostId, 'docker', ...innerArgs];
}

/** `docker` argv that runs a command as root in the dev container (two levels of exec). */
export function inDevAsRoot(target: ExecTarget, command: string[]): string[] {
  return inHost(target.hostId, ['exec', '-u', 'root', target.containerId, ...command]);
}

export interface ExecSpec {
  target: ExecTarget;
  /** Daemon-generated id (a UUID); also names the PID file inside the container. */
  processId: string;
  args: string[];
  /** The process's entire client-supplied environment. */
  env: Record<string, string>;
  cwd: string;
}

export interface ExitStatus {
  code: number | null;
  signal: string | null;
}

export interface ExecHandle {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Resolves once the process exited and its stdout and stderr are closed. */
  readonly closed: Promise<ExitStatus>;
  /** Kills the local exec client. This does not reach a process inside a container. */
  killLocal(): void;
}

export type KillSignal = 'SIGTERM' | 'SIGKILL';

export interface ExecBackend {
  /** Starts the process. Throws a DaemonError for an invalid spec. */
  spawn(spec: ExecSpec): ExecHandle;
  /** Signals the real process (inside the container). Rejects if it could not be signalled. */
  signal(target: ExecTarget, processId: string, signal: KillSignal): Promise<void>;
  /** Best-effort removal of per-process state after exit. */
  cleanup(target: ExecTarget, processId: string): void;
}

/** Wraps a child process; `closed` settles on `close`, or on `error` if it never started. */
export function handleFromChild(child: ChildProcessWithoutNullStreams): ExecHandle {
  const closed = new Promise<ExitStatus>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', () => {
      // A spawn failure (e.g. ENOENT) never produces output; a later close is harmless.
      if (child.pid === undefined) resolve({ code: null, signal: null });
    });
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    closed,
    killLocal: () => {
      child.kill('SIGKILL');
    },
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Client variables travel through the docker CLI's own environment under this prefix. */
const ENV_PREFIX = 'NIMENV_';

/**
 * Tools the runner mounts into every dev container (the GitHub CLI). The prelude
 * appends this to the end of PATH, so a tool the dev container image already
 * has always wins over the runner's copy.
 */
export const TOOLS_BIN_IN_CONTAINER = '/opt/nimbalyst/bin';

/**
 * The sh line that gives the CLI, and so its hooks, their PATH in the dev
 * container. The config.import hook check runs under the same line, so a hook
 * is checked against exactly the PATH it will run with.
 */
export const CLI_PATH_PRELUDE = `export PATH="$PATH:${TOOLS_BIN_IN_CONTAINER}"; `;

/**
 * With NIM_GIT_ORIGIN (the desktop's GitHub remote as an https URL): a workspace
 * that is a git work tree without an `origin` gets it, so the agent can fetch and
 * push. Never fails the CLI start and prints nothing; the URL comes from the
 * environment, never from argv.
 */
const ORIGIN_STEP = 'if [ -n "$NIM_GIT_ORIGIN" ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1 '
  + '&& ! git remote get-url origin >/dev/null 2>&1; then git remote add origin "$NIM_GIT_ORIGIN" >/dev/null 2>&1 || true; fi; ';

/**
 * With CLAUDE_CODE_OAUTH_TOKEN: Claude Code removes that variable from the environment of
 * everything it starts, so a `claude` or Agent SDK script run by the agent would have no login.
 * It reads the CLI's own credentials file instead. The token itself is only in the container's
 * memory (/dev/shm), readable by the session user; ~/.claude, a volume, holds a link to it. A
 * real file there is left alone: the CLI replaced the link to save a login or an MCP server's
 * credentials. Never fails the CLI start and prints nothing; the token is never on argv
 * (printf is a shell builtin). The security tradeoff is in README, "Claude access in sessions".
 */
export const CREDENTIALS_STEP = '(umask 077; c="$HOME/.claude/.credentials.json"; f=/dev/shm/nim-claude-credentials.json; '
  + 'if [ -L "$c" ] || [ ! -e "$c" ]; then '
  + `printf '{"claudeAiOauth":{"accessToken":"%s","refreshToken":null,"expiresAt":null,"scopes":["user:inference"]}}' "$CLAUDE_CODE_OAUTH_TOKEN" > "$f.$$" `
  + '&& mv -f "$f.$$" "$f" && ln -sfn "$f" "$c"; fi) >/dev/null 2>&1 || true; ';

export function pidFilePath(processId: string): string {
  return `/tmp/nim-claude-${processId}.pid`;
}

function assertProcessId(processId: string): void {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(processId)) throw new DaemonError('bad_request', `invalid processId: ${processId}`);
}

/**
 * Builds the two-level `docker exec` argv (runner -> session host -> dev
 * container) and the runner docker CLI's environment for a spec.
 *
 * Values never appear on argv. Each client variable is handed to the runner's
 * docker CLI as NIMENV_<NAME> and passed with `-e NIMENV_<NAME>` at both levels
 * (each level takes the value from its own environment); the wrapper re-exports
 * it under its real name and unsets the prefixed copy. This keeps a client
 * variable such as DOCKER_HOST or PATH from changing what either docker CLI
 * does, and the CLI sees exactly the client's names. `exec` keeps `$$` as the
 * CLI's PID inside the dev container. Before it, the wrapper runs
 * CLI_PATH_PRELUDE, the ORIGIN_STEP when the client sent NIM_GIT_ORIGIN, and
 * the CREDENTIALS_STEP when it sent CLAUDE_CODE_OAUTH_TOKEN.
 */
export function buildDockerExec(spec: ExecSpec, baseEnv: NodeJS.ProcessEnv): { args: string[]; env: NodeJS.ProcessEnv } {
  assertProcessId(spec.processId);
  const names = Object.keys(spec.env);
  for (const name of names) {
    if (!ENV_NAME.test(name)) throw new DaemonError('bad_request', `invalid environment variable name: ${name}`);
    if (typeof spec.env[name] !== 'string') throw new DaemonError('bad_request', `environment value for ${name} must be a string`);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith(ENV_PREFIX)) env[key] = value;
  }
  for (const name of names) env[ENV_PREFIX + name] = spec.env[name];

  const prelude = names.map(n => `export ${n}="$${ENV_PREFIX}${n}"; unset ${ENV_PREFIX}${n}; `).join('');
  const origin = names.includes('NIM_GIT_ORIGIN') ? ORIGIN_STEP : '';
  const credentials = names.includes('CLAUDE_CODE_OAUTH_TOKEN') ? CREDENTIALS_STEP : '';
  // The CLI is a read-only mount the daemon owns; an update would download a full copy into the container.
  // NIMBALYST_RUNNER=1 tells the agent's tools and scripts they run on a runner (the dev container's
  // lifecycle commands get it from nim-session-setup).
  const script = `${prelude}${CLI_PATH_PRELUDE}${origin}${credentials}export DISABLE_AUTOUPDATER=1; export NIMBALYST_RUNNER=1; echo $$ > ${pidFilePath(spec.processId)}; exec claude "$@"`;
  const envFlags = names.flatMap(n => ['-e', ENV_PREFIX + n]);
  const args = inHost(spec.target.hostId, [
    'exec', '-i',
    '-u', spec.target.user,
    '-w', spec.cwd,
    ...envFlags,
    spec.target.containerId,
    'sh', '-c', script, 'sh',
    ...spec.args,
  ], ['-i', ...envFlags]);
  return { args, env };
}

/** One row of /proc/<pid>/stat. */
export interface ProcEntry {
  pid: number;
  ppid: number;
  sid: number;
  state: string;
  /** Start time in clock ticks since boot (stat field 22); tells a reused pid apart. */
  startTime: number;
}

/** Parses concatenated /proc/<pid>/stat lines. `comm` may contain spaces and parentheses. */
export function parseProcStats(text: string): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const line of text.split('\n')) {
    const close = line.lastIndexOf(')');
    if (close === -1) continue;
    const pid = Number.parseInt(line, 10);
    // Fields after the command name start at field 3 (state); starttime is field 22.
    const fields = line.slice(close + 1).trim().split(/\s+/);
    const [state, ppid, , sid] = fields;
    const startTime = Number(fields[19]);
    if (!Number.isInteger(pid) || state === undefined || sid === undefined || !Number.isFinite(startTime)) continue;
    out.push({ pid, ppid: Number(ppid), sid: Number(sid), state, startTime });
  }
  return out;
}

/** Every process whose ppid chain reaches `rootPid` (the root itself excluded). */
export function descendantsOf(procs: ProcEntry[], rootPid: number): ProcEntry[] {
  const children = new Map<number, ProcEntry[]>();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const out: ProcEntry[] = [];
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Processes from a snapshot (pid -> start time) that are still alive. After the
 * CLI dies its children are re-parented to PID 1, so only a snapshot taken
 * while the ppid chain existed can find them; the start time keeps a reused
 * pid from being killed.
 */
export function survivorsOf(procs: ProcEntry[], snapshot: ReadonlyMap<number, number>): number[] {
  return procs.filter(p => p.pid !== 1 && p.state !== 'Z' && p.state !== 'X' && snapshot.get(p.pid) === p.startTime).map(p => p.pid);
}

/** Prints the PID file's pid on the first line, then every /proc/<pid>/stat. */
const SNAPSHOT_SCRIPT = 'cat "$1" 2>/dev/null; echo; for f in /proc/[0-9]*/stat; do cat "$f" 2>/dev/null; echo; done';
/** Signals the first pid (must succeed), then the rest best-effort. */
const KILL_SCRIPT = 'sig=$1; shift; kill -s "$sig" "$1" || exit 1; shift; for p; do kill -s "$sig" "$p" 2>/dev/null; done; exit 0';

export class DockerExecBackend implements ExecBackend {
  private readonly docker: string;
  private readonly run: CommandRunner;
  private readonly log: Logger;
  /** Each signalled CLI's process tree (pid -> start time), for the sweep after it exits. */
  private readonly trees = new Map<string, Map<number, number>>();

  constructor(opts: { run: CommandRunner; docker?: string; logger?: Logger }) {
    this.run = opts.run;
    this.docker = opts.docker ?? 'docker';
    this.log = opts.logger ?? noopLogger;
  }

  spawn(spec: ExecSpec): ExecHandle {
    const { args, env } = buildDockerExec(spec, process.env);
    const child = spawn(this.docker, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return handleFromChild(child);
  }

  /**
   * Snapshots the CLI's process tree (walking ppid chains in the container),
   * then signals it. SIGTERM goes to the CLI alone, which stops its own tools
   * (measured: tool child gone in under 0.3 s, CLI exits in about 2 s). SIGKILL
   * gives it no chance to, so it goes to the whole tree; the SDK on a Windows
   * desktop sends only SIGKILL. Bash tool commands run in their own session, so
   * a process-group kill would miss them. `cleanup` kills snapshot survivors.
   */
  async signal(target: ExecTarget, processId: string, signal: KillSignal): Promise<void> {
    assertProcessId(processId);
    const name = signal === 'SIGKILL' ? 'KILL' : 'TERM';
    const started = Date.now();
    const snap = await this.run(this.docker, inDevAsRoot(target, ['sh', '-c', SNAPSHOT_SCRIPT, 'sh', pidFilePath(processId)]), { timeoutMs: 30_000 });
    const snapMs = Date.now() - started;
    const [first = '', ...rest] = snap.stdout.split('\n');
    const cli = Number.parseInt(first, 10);
    if (snap.code !== 0 || !Number.isInteger(cli) || cli <= 1) throw new Error(`no pid for ${processId} after ${snapMs}ms: ${snap.stderr.trim()}`);
    const procs = parseProcStats(rest.join('\n'));
    const tree = [cli, ...descendantsOf(procs, cli).map(p => p.pid)];
    const snapshot = this.trees.get(processId) ?? new Map<number, number>();
    for (const p of procs) if (tree.includes(p.pid)) snapshot.set(p.pid, p.startTime);
    this.trees.set(processId, snapshot);
    const targets = signal === 'SIGKILL' ? tree : [cli];
    const result = await this.run(this.docker, inDevAsRoot(target, ['sh', '-c', KILL_SCRIPT, 'sh', name, ...targets.map(String)]), { timeoutMs: 30_000 });
    const timing = `snapshot ${snapMs}ms, total ${Date.now() - started}ms`;
    if (result.code !== 0) throw new Error(`kill -${name} [${targets.join(' ')}] failed (${timing}): ${result.stderr.trim()}`);
    this.log.info(`sent ${signal} to ${processId} [${targets.join(' ')}] of tree [${tree.join(' ')}] (${timing})`, {
      processId,
      signal,
      pids: targets.join(' '),
      tree: tree.join(' '),
      snapshotMs: snapMs,
      durationMs: Date.now() - started,
    });
  }

  /** Removes the PID file and, for a signalled CLI, kills whatever survived from its snapshotted tree. */
  cleanup(target: ExecTarget, processId: string): void {
    assertProcessId(processId);
    void this.sweep(target, processId).catch(err => this.log.warn(`cleanup for ${processId} failed: ${errorMessage(err)}`, { processId, err: errorMessage(err) }));
  }

  private async sweep(target: ExecTarget, processId: string): Promise<void> {
    const snapshot = this.trees.get(processId);
    this.trees.delete(processId);
    const snap = await this.run(this.docker, inDevAsRoot(target, ['sh', '-c', `rm -f "$1"; ${SNAPSHOT_SCRIPT}`, 'sh', pidFilePath(processId)]), { timeoutMs: 30_000 });
    if (snap.code !== 0) throw new Error(`exit ${snap.code}: ${snap.stderr.trim()}`);
    if (!snapshot) return;
    const leftovers = survivorsOf(parseProcStats(snap.stdout), snapshot);
    if (leftovers.length === 0) return;
    await this.run(this.docker, inDevAsRoot(target, ['sh', '-c', 'for p; do kill -s KILL "$p" 2>/dev/null; done', 'sh', ...leftovers.map(String)]), { timeoutMs: 30_000 });
    this.log.info(`killed ${leftovers.length} leftover process(es) of ${processId}: [${leftovers.join(' ')}]`, { processId, pids: leftovers.join(' ') });
  }
}
