// How a channel op runs on this runner: an ExecHandle around local docker
// commands, and the short-lived helper containers that work on the daemon's own
// volumes. Also used by the ports and the registry cache.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PassThrough, type Readable, type Writable } from 'node:stream';

import type { CommandRunner } from '../command.ts';
import { LABEL_MANAGED } from '../containers.ts';
import type { ExecHandle, ExitStatus } from '../exec.ts';

export interface OpIO {
  stdin: PassThrough;
  stdout: Writable;
  stderr: Writable;
  signal: AbortSignal;
}

/** An op's io with an uploaded file, if it was given one, in place of the channel's input. */
export type BlobIO = Omit<OpIO, 'stdin'> & { stdin?: Readable };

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

export interface ChildIO {
  stdin?: Readable;
  stdout?: Writable;
  stderr: Writable;
  signal: AbortSignal;
}

/** Wires a started child to `io` without ending its outputs. Resolves with the exit code once it closed. */
function pipe(cmd: string, child: ChildProcess, io: ChildIO): Promise<number> {
  return new Promise((resolve) => {
    child.stdin!.on('error', () => {}); // the child may exit before reading everything
    if (io.stdin) io.stdin.pipe(child.stdin!);
    else child.stdin!.end();
    if (io.stdout) child.stdout!.pipe(io.stdout, { end: false });
    else child.stdout!.resume();
    child.stderr!.pipe(io.stderr, { end: false });
    child.once('error', (err) => {
      if (child.pid === undefined) {
        io.stderr.write(`${cmd}: ${err.message}\n`);
        resolve(127);
      }
    });
    child.once('close', (code) => {
      if (io.stdin) io.stdin.unpipe(child.stdin!);
      resolve(code ?? 1);
    });
  });
}

/**
 * Runs `cmd args` with stdin piped in (or closed) and stdout/stderr piped out.
 * An abort sends it SIGTERM, which ends a `docker exec` client but not a
 * `docker run`: use runHelper for that.
 */
export function pipeChild(cmd: string, args: string[], io: ChildIO): Promise<number> {
  return pipe(cmd, spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: io.signal }), io);
}

export interface HelperSpec {
  /** The session host image: it carries git, node and tar. */
  image: string;
  volume: string;
  /** Where the volume is mounted. */
  target: string;
  readOnly: boolean;
  entrypoint: string;
  args: string[];
  /** Docker's default network instead of none. */
  network?: boolean;
  /** Set in the container. The values go through the docker client's environment, never its argv. */
  env?: Record<string, string>;
}

/** `docker run` argv for a short-lived helper container with one daemon-owned named volume. */
export function helperRunArgs(spec: HelperSpec, name?: string): string[] {
  return [
    'run', '--rm', '-i', ...(name ? ['--name', name] : []), ...(spec.network ? [] : ['--network', 'none']), '--entrypoint', spec.entrypoint,
    ...Object.keys(spec.env ?? {}).flatMap((key) => ['-e', key]),
    '--label', `${LABEL_MANAGED}=helper`,
    '--mount', `type=volume,src=${spec.volume},dst=${spec.target}${spec.readOnly ? ',readonly' : ''}`,
    spec.image, ...spec.args,
  ];
}

/** Between attempts to remove a stopped helper: its container may not exist yet. */
const REMOVE_RETRY_MS = 500;
const REMOVE_ATTEMPTS = 10;

/**
 * Runs a helper container with `io`. An abort removes the container by name.
 * Signalling the `docker run` client is not enough: it passes SIGTERM on to the
 * container's PID 1, a shell, which ignores it, and the client then waits forever.
 */
export async function runHelper(docker: string, run: CommandRunner, spec: HelperSpec, io: ChildIO): Promise<number> {
  if (io.signal.aborted) return 1;
  const name = `nim-helper-${randomUUID()}`;
  const env = spec.env ? { ...process.env, ...spec.env } : process.env;
  const child = spawn(docker, helperRunArgs(spec, name), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  let closed = false;
  const done = pipe(docker, child, io).finally(() => (closed = true));
  const stop = async (): Promise<void> => {
    for (let attempt = 0; attempt < REMOVE_ATTEMPTS && !closed; attempt++) {
      await run(docker, ['rm', '-f', name], { timeoutMs: 30_000 });
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_MS))]);
    }
    if (!closed) child.kill('SIGKILL');
  };
  const onAbort = (): void => void stop();
  io.signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await done;
  } finally {
    io.signal.removeEventListener('abort', onAbort);
  }
}
