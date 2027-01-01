/**
 * Files that move by offset: the receiver keeps what arrived when the link drops,
 * so the next attempt sends only the rest.
 */
import * as fs from 'fs';
import { createHash } from 'crypto';
import { pipeline } from 'stream/promises';
import { BAD_BLOB_EXIT } from '@nimbalyst/runner/protocol';
import type { RunnerLog } from '../RunnerService';
import { formatBytes, isChannelLost, type TransferChannel, type TransferRequest } from './channel';

/** An upload above this is worth telling the user about. */
export const LARGE_UPLOAD_BYTES = 5 * 1024 * 1024;

/** The waits after attempts in a row that moved nothing; after the last one it gives up. */
const PAUSES_MS = [1000, 2000, 5000, 10_000];

export interface ResumeDeps {
  log: RunnerLog;
  /** Tests shorten it. */
  pausesMs?: readonly number[];
}

/**
 * Repeats `attempt` while it only loses its channel. As long as `reached` grows
 * it goes on; a link that carries nothing at all ends it with the last error.
 */
export async function untilComplete(attempt: () => Promise<void>, reached: () => number, { log, pausesMs = PAUSES_MS }: ResumeDeps): Promise<void> {
  let best = reached();
  let idle = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!isChannelLost(error) && (error as { exitCode?: unknown }).exitCode !== BAD_BLOB_EXIT) throw error;
      const now = reached();
      idle = now > best ? 0 : idle + 1;
      best = Math.max(best, now);
      if (idle > pausesMs.length) throw error;
      log.warn(`[runner] ${(error as Error).message}; continuing where it stopped`);
      if (idle > 0) await new Promise((resolve) => setTimeout(resolve, pausesMs[idle - 1]));
    }
  }
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

export class FileUpload {
  constructor(private readonly deps: ResumeDeps & { channel: TransferChannel }) {}

  /** Puts `file` on the runner, then runs an op that reads it (opArgs.blobId). */
  async run(request: TransferRequest & { report?: (text: string) => void }, file: string): Promise<void> {
    const { report, ...op } = request;
    await this.put({ ...op, report }, file, (blobId) => this.deps.channel.attempt({ ...op, opArgs: { ...op.opArgs, blobId } }));
  }

  /** Puts `file` on the runner; its SHA-256, which names it there. `use` is part of an attempt. */
  async put(
    { client, runnerId, sessionId, report }: Pick<TransferRequest, 'client' | 'runnerId' | 'sessionId'> & { report?: (text: string) => void },
    file: string,
    use?: (blobId: string) => Promise<void>,
  ): Promise<string> {
    const { channel } = this.deps;
    const { size } = fs.statSync(file);
    const blobId = await sha256(file);
    let held = 0;
    try {
      await untilComplete(async () => {
        held = (await client.rpc(runnerId, 'blob.have', { blobId })).bytes;
        if (held > 0 && held < size && size > LARGE_UPLOAD_BYTES) report?.(`The upload was cut off and continues at ${formatBytes(held)} of ${formatBytes(size)}.`);
        // Also when the runner holds all of it: only this op's success says that the file is right.
        await channel.attempt({
          client, runnerId, sessionId, op: 'blob.put', opArgs: { blobId, offset: held, size },
          input: () => fs.createReadStream(file, { start: held }),
        });
        await use?.(blobId);
      }, () => held, this.deps);
      return blobId;
    } catch (error) {
      if (!isChannelLost(error)) throw error;
      throw Object.assign(
        new Error(`The connection to runner ${runnerId} dropped during an upload of ${formatBytes(size)}, and it could not be continued (${(error as Error).message}). The runner keeps what arrived, so the next try continues there.`),
        { code: (error as { code?: unknown }).code },
      );
    }
  }
}
