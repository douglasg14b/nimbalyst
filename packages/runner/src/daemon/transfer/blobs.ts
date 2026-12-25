// Files a desktop uploads for a transfer to read (blob.put, opArgs.blobId), on the
// runner's system disk:
//
//   <dir>/<sha-256>        complete, its hash checked
//   <dir>/<sha-256>.part   what arrived so far
//
// A part only ever grows at its end, so its size is the offset to go on from, also
// after a dropped channel or a daemon restart. If a crash of the runner left it
// with bytes that were never written, its hash does not match and it is sent again.
import { closeSync, createReadStream, fsyncSync, openSync, statSync, type ReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { errorMessage, noopLogger, type Logger } from '../../log/logger.ts';
import { BAD_BLOB_EXIT } from '../../protocol/transfer.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle } from '../exec.ts';
import { Mutex } from '../inventory.ts';
import { opHandle } from './helper.ts';

const SHA256 = /^[0-9a-f]{64}$/;
const PART = '.part';
const SWEEP_INTERVAL_MS = 60 * 60_000;

/** The id of a blob or save file. It names a file, so nothing but a hash passes. */
export function validateFileId(id: unknown, what: string): string {
  if (typeof id !== 'string' || !SHA256.test(id)) throw new DaemonError('bad_request', `${what} must be a SHA-256 in hex`);
  return id;
}

export function validateOffset(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new DaemonError('bad_request', `${what} must be a non-negative integer`);
  return value as number;
}

/** Makes a rename in `dir` survive a power cut. */
export function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** An upload in progress, shared by every channel that sends this blob. */
interface Upload {
  file: Promise<FileHandle>;
  /** Bytes in the part, once `file` is open. */
  held: number;
  /** The part became the blob. Nothing writes to it any more. */
  done: boolean;
  channels: number;
  /** One write, or the check at the end, at a time. */
  lock: Mutex;
}

export interface BlobStoreOptions {
  dir: string;
  /** Unfinished and unused files are removed after this long. Default 24 h. */
  keepMs?: number;
  logger?: Logger;
}

export class BlobStore {
  private readonly dir: string;
  private readonly keepMs: number;
  private readonly log: Logger;
  private readonly uploads = new Map<string, Upload>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: BlobStoreOptions) {
    this.dir = opts.dir;
    this.keepMs = opts.keepMs ?? 24 * 60 * 60_000;
    this.log = opts.logger ?? noopLogger;
  }

  /** Creates the folder, checks parts whose last byte arrived just before a restart, and starts the hourly cleanup. */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const name of await readdir(this.dir)) {
      if (!name.endsWith(PART)) continue;
      const id = name.slice(0, -PART.length);
      if ((await this.hash(name)) === id) await this.publish(id);
    }
    await this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** How many bytes of the blob are here. A complete one counts only once its hash was checked. */
  async have(blobId: unknown): Promise<number> {
    const id = validateFileId(blobId, 'blobId');
    // Behind a check in progress: the part then is the file, or is empty.
    await this.uploads.get(id)?.lock.run(async () => {});
    return this.size(id) ?? this.size(id + PART) ?? 0;
  }

  /** blob.put: takes the blob's bytes from `offset` on stdin. */
  put(blobId: unknown, rawOffset: unknown, rawSize: unknown): ExecHandle {
    const id = validateFileId(blobId, 'opArgs.blobId');
    const offset = validateOffset(rawOffset ?? 0, 'opArgs.offset');
    const size = validateOffset(rawSize, 'opArgs.size');
    if (offset > size) throw new DaemonError('bad_request', 'opArgs.offset is past the end of the file');
    return opHandle(async (io) => {
      // The channel is gone, but what arrived is worth keeping: end the input instead of the loop.
      io.signal.addEventListener('abort', () => io.stdin.end(), { once: true });
      if (this.size(id) !== null) return 0;
      const upload = this.join(id);
      try {
        const file = await upload.file;
        await upload.lock.run(async () => {}); // behind another channel's write
        if (offset > upload.held) throw new Error(`blob.put: the runner has ${upload.held} bytes of this file, not ${offset}`);
        let at = offset;
        if (at < size) {
          for await (const chunk of io.stdin as AsyncIterable<Buffer>) {
            await upload.lock.run(() => this.append(upload, file, at, chunk));
            at += chunk.length;
            if (at >= size) break;
          }
        }
        return await upload.lock.run(() => this.finish(id, upload, file, size));
      } finally {
        await this.leave(id, upload);
      }
    });
  }

  /** Opens a complete blob for a transfer. The file may be removed while it is read. */
  open(blobId: unknown): { stream: ReadStream; remove: () => Promise<void> } {
    const id = validateFileId(blobId, 'opArgs.blobId');
    let fd: number;
    try {
      fd = openSync(join(this.dir, id), 'r');
    } catch {
      throw new DaemonError('not_found', 'the uploaded file is not on the runner; send it again');
    }
    return { stream: createReadStream('', { fd }), remove: () => rm(join(this.dir, id), { force: true }) };
  }

  /** Bytes on disk, unfinished uploads included. */
  async bytes(): Promise<number> {
    let total = 0;
    for (const name of await readdir(this.dir).catch(() => [])) total += this.size(name) ?? 0;
    return total;
  }

  /** Removes what nothing has written to for `keepMs`. */
  async sweep(): Promise<void> {
    for (const name of await readdir(this.dir).catch(() => [])) {
      if (this.uploads.has(name.replace(PART, ''))) continue;
      const file = join(this.dir, name);
      try {
        const age = Date.now() - (await stat(file)).mtimeMs;
        if (age < this.keepMs) continue;
        await rm(file, { force: true });
        this.log.info(`removed uploaded file ${name.slice(0, 12)}: unused for ${Math.round(age / 3_600_000)} h`, { file: name });
      } catch (err) {
        this.log.warn(`cleaning up uploaded file ${name.slice(0, 12)}: ${errorMessage(err)}`, { file: name, err: errorMessage(err) });
      }
    }
  }

  /** Two channels may send the same blob, e.g. a retry while the first has not noticed its end. */
  private join(id: string): Upload {
    let upload = this.uploads.get(id);
    if (!upload) {
      const opened: Upload = { file: open(join(this.dir, id + PART), 'a'), held: 0, done: false, channels: 0, lock: new Mutex() };
      opened.file = opened.file.then(async (file) => {
        opened.held = (await file.stat()).size;
        return file;
      });
      this.uploads.set(id, (upload = opened));
    }
    upload.channels++;
    return upload;
  }

  private async leave(id: string, upload: Upload): Promise<void> {
    if (--upload.channels > 0) return;
    this.uploads.delete(id);
    await upload.file.then((file) => file.close(), () => undefined);
  }

  /** Writes the part of `chunk`, which starts at `at`, that is not there yet. */
  private async append(upload: Upload, file: FileHandle, at: number, chunk: Buffer): Promise<void> {
    if (upload.done) return;
    if (at > upload.held) throw new Error('blob.put: the file did not have its hash; send it again from 0'); // found by another channel
    const fresh = chunk.subarray(upload.held - at);
    if (fresh.length === 0) return;
    try {
      await file.appendFile(fresh);
    } finally {
      upload.held = (await file.stat()).size; // a full disk may have taken some of it
    }
  }

  private async finish(id: string, upload: Upload, file: FileHandle, size: number): Promise<number> {
    if (upload.done) return 0;
    if (upload.held < size) throw new Error(`blob.put: the input ended at ${upload.held} of ${size} bytes`);
    await file.sync();
    if ((await this.hash(id + PART)) !== id) {
      await file.truncate(0);
      upload.held = 0;
      return BAD_BLOB_EXIT;
    }
    await this.publish(id);
    upload.done = true;
    return 0;
  }

  private async publish(id: string): Promise<void> {
    await rename(join(this.dir, id + PART), join(this.dir, id));
    syncDir(this.dir);
  }

  private async hash(name: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(this.dir, name))) hash.update(chunk as Buffer);
    return hash.digest('hex');
  }

  private size(name: string): number | null {
    try {
      return statSync(join(this.dir, name)).size;
    } catch {
      return null;
    }
  }
}
