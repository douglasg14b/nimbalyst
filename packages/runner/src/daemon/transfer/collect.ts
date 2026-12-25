// Reads a session's work out of its session host for a save file.
import { PassThrough } from 'node:stream';

import type { SaveManifest } from '../../protocol/messages.ts';
import type { CommandRunner } from '../command.ts';
import { conversationSaveArgs } from './conversation.ts';
import { pipeChild } from './helper.ts';
import type { SaveSource } from './saveFiles.ts';
import { workspaceSaveArgs } from './workspace.ts';

export interface CollectRequest {
  host: { hostId: string; workspaceDir: string };
  sessionId: string;
  turn: number;
  repoId?: string;
  /** Commits the desktop holds, newest first. */
  have: string[];
  /** Its reason is the error a collection it ends fails with. */
  signal: AbortSignal;
}

/** Runs both save scripts. The manifest is known once both have made their bundle; their bytes are read as the save is written. */
export async function collectSave(docker: string, run: CommandRunner, { host, sessionId, turn, repoId, have, signal }: CollectRequest): Promise<SaveSource> {
  const workspaceArgs = await workspaceSaveArgs(docker, run, host, { sessionId, repoId, have });
  const [workspace, conversation] = await Promise.all([
    startScript(docker, workspaceArgs, 'saving the workspace', signal),
    startScript(docker, conversationSaveArgs(host.hostId, have), 'saving the conversation', signal),
  ]);
  const [branch, branchSha, checkpointSha, workspaceBytes] = workspace.fields;
  const [conversationSha, conversationBytes] = conversation.fields;
  const manifest: SaveManifest = {
    version: 1,
    sessionId,
    turn,
    ...(repoId ? { repoId } : {}),
    ...(branch ? { branch, branchSha, checkpointSha } : {}),
    ...(conversationSha ? { conversationSha } : {}),
    workspaceBytes: Number(workspaceBytes),
    conversationBytes: Number(conversationBytes),
  };
  return { manifest, bundles: [workspace.rest, conversation.rest] };
}

/** A script that prints one tab-separated line, then bytes. Reading `rest` fails unless the script exits 0. */
async function startScript(docker: string, args: string[], what: string, signal: AbortSignal): Promise<{ fields: string[]; rest: AsyncIterable<Buffer> }> {
  const out = new PassThrough();
  const err = new PassThrough();
  let errText = '';
  err.on('data', (chunk: Buffer) => (errText = (errText + chunk.toString('utf8')).slice(-2000)));
  out.on('error', () => {}); // its reader gets it too
  // Not left to the docker client, which may never return once the VM is gone.
  const abort = (): void => void out.destroy(signal.reason as Error);
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  void pipeChild(docker, args, { stdout: out, stderr: err, signal }).then((code) => {
    signal.removeEventListener('abort', abort);
    if (code === 0) out.end();
    else out.destroy(new Error(`${what} failed (exit ${code}): ${errText.trim().split('\n').slice(-3).join('\n')}`));
  });
  const chunks = out[Symbol.asyncIterator]() as AsyncIterableIterator<Buffer>;
  let head: Buffer = Buffer.alloc(0);
  let end = -1;
  while (end < 0) {
    const next = await chunks.next();
    if (next.done) throw new Error(`${what} ended without a result`);
    head = Buffer.concat([head, next.value]);
    end = head.indexOf(0x0a);
  }
  const first = head.subarray(end + 1);
  return {
    fields: head.subarray(0, end).toString('utf8').split('\t'),
    rest: (async function* () {
      if (first.length > 0) yield first;
      yield* chunks;
    })(),
  };
}
