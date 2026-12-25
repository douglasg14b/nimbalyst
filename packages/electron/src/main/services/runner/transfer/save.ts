/**
 * Fetches a session's save: the one file in which the runner keeps the work of
 * the last turn until this computer has it.
 *
 * What arrived is kept in the session's folder under the save's id, also across
 * an app restart, and the next fetch continues at its end. The caller drops the
 * file once the control server knows this computer has the work.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import type { SaveInfo, SaveManifest } from '@nimbalyst/runner/protocol';
import type { RunnerKitStore } from '../runnerKitStore';
import type { TransferChannel } from './channel';
import type { TransferTarget } from './index';
import { sha256, untilComplete, type ResumeDeps } from './resume';

const SAVE_FILE = /^[0-9a-f]{64}\.save$/;
/** The manifest is a few hundred bytes. */
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface SaveFetcherDeps extends ResumeDeps {
  channel: TransferChannel;
  kits: RunnerKitStore;
  tempFile: (sessionId: string, name: string) => string;
}

export class SaveFetcher {
  constructor(private readonly deps: SaveFetcherDeps) {}

  /** The path of the complete save. A save the runner no longer has rejects with `exitCode` MISSING_SAVE_EXIT. */
  async fetch(target: TransferTarget, { saveId, bytes }: SaveInfo): Promise<string> {
    const { client, runnerId, sessionId } = target;
    const name = `${saveId}.save`;
    if (!SAVE_FILE.test(name)) throw new Error(`unusable save id ${saveId}`);
    this.drop(sessionId, name); // a newer save replaces what was fetched of the one before
    const file = path.join(this.deps.kits.dir(sessionId), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const held = () => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    await untilComplete(async () => {
      const offset = held();
      if (offset >= bytes) return;
      await this.deps.channel.attempt({
        client, runnerId, sessionId, op: 'save.fetch', opArgs: { saveId, offset },
        consume: (stdout) => pipeline(stdout, fs.createWriteStream(file, { flags: 'a' })),
      });
    }, held, this.deps);
    if (await sha256(file) !== saveId) {
      fs.rmSync(file, { force: true });
      throw new Error(`the save of session ${sessionId} arrived damaged; it is fetched again from the start`);
    }
    return file;
  }

  /** Runs `use` with the save's manifest and its two bundles as files; null for one that is empty. */
  async open<T>(sessionId: string, file: string, use: (manifest: SaveManifest, bundles: { workspace: string | null; conversation: string | null }) => Promise<T>): Promise<T> {
    const { manifest, bytes } = readManifest(file);
    const { workspaceBytes, conversationBytes } = manifest;
    if (manifest.version !== 1 || manifest.sessionId !== sessionId || bytes + workspaceBytes + conversationBytes !== fs.statSync(file).size) {
      throw new Error(`the save of session ${sessionId} has a manifest that does not fit it`);
    }
    const parts: string[] = [];
    const part = async (name: string, start: number, size: number) => {
      if (size === 0) return null;
      const out = this.deps.tempFile(sessionId, name);
      parts.push(out);
      await pipeline(fs.createReadStream(file, { start, end: start + size - 1 }), fs.createWriteStream(out));
      return out;
    };
    try {
      return await use(manifest, {
        workspace: await part('workspace.bundle', bytes, workspaceBytes),
        conversation: await part('conversation.bundle', bytes + workspaceBytes, conversationBytes),
      });
    } finally {
      for (const out of parts) fs.rmSync(out, { force: true });
    }
  }

  /** Removes what is held of the session's saves, except `keep`. */
  drop(sessionId: string, keep?: string): void {
    const dir = this.deps.kits.dir(sessionId);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (SAVE_FILE.test(name) && name !== keep) fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}

/** The save's first line, and its length with the newline. */
function readManifest(file: string): { manifest: SaveManifest; bytes: number } {
  const start = Buffer.alloc(MAX_MANIFEST_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    const read = fs.readSync(fd, start, 0, start.length, 0);
    const end = start.subarray(0, read).indexOf(0x0a);
    if (end < 0) throw new Error('the save has no manifest');
    return { manifest: JSON.parse(start.toString('utf8', 0, end)) as SaveManifest, bytes: end + 1 };
  } finally {
    fs.closeSync(fd);
  }
}
