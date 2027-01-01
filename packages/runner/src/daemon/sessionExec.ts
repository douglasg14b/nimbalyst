// A command of the turn host's own in a session's dev container: puts a file there, starts a
// helper. Short, with its input and output in memory; Claude itself runs in processManager.
import { PassThrough, type Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import type { SessionExecResult } from '../protocol/hostIpc.ts';
import { inHost, type ExecTarget } from './exec.ts';
import { pipeChild } from './transfer/helper.ts';

const TIMEOUT_MS = 60_000;

export async function runInSession(docker: string, target: ExecTarget, { command, input }: { command: string[]; input?: Uint8Array }): Promise<SessionExecResult> {
  const args = inHost(target.hostId, ['exec', '-i', '-u', target.user, '-w', target.workspaceDir, target.containerId, ...command], ['-i']);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const output = Promise.all([buffer(stdout as Readable), buffer(stderr as Readable)]);
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await pipeChild(docker, args, { stdin, stdout, stderr, signal: AbortSignal.timeout(TIMEOUT_MS) });
  stdout.end();
  stderr.end();
  const [out, err] = await output;
  return { code, stdout: out, stderr: err.toString('utf8') };
}
