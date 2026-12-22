/**
 * The desktop's copy of each runner session's conversation folder ("kit"):
 * `<root>/<sessionId>/projects.tar`, as streamed by the runner's `kit.export`.
 *
 * A new kit is written to `projects.tar.partial` and only replaces the current
 * one once complete; the replaced kit stays as `projects.prev.tar`. A failed
 * export therefore never leaves the session without a usable kit.
 *
 * Runners that save conversations as commits use transfer/conversation.ts
 * instead, which keeps its repository in the same folder. Kits stay where they are.
 */

import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import type { Readable } from 'stream';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface KitReceipt {
  bytes: number;
  /** Make the received kit current; the replaced one stays as projects.prev.tar. */
  commit(): void;
  /** Drop the received kit; the current one is untouched. */
  discard(): void;
}

export class RunnerKitStore {
  constructor(private readonly root: () => string) {}

  /** The folder of everything kept of a session's conversation. */
  dir(sessionId: string): string {
    if (!SAFE_ID.test(sessionId)) throw new Error(`[runner] unsafe session id for a kit path: ${sessionId}`);
    return path.join(this.root(), sessionId);
  }

  kitPath(sessionId: string): string {
    return path.join(this.dir(sessionId), 'projects.tar');
  }

  has(sessionId: string): boolean {
    try {
      return fs.statSync(this.kitPath(sessionId)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Stream `source` into a partial file. `commit()` swaps it in once the caller
   * knows the export succeeded; `discard()` drops it. Returns the byte count.
   */
  async receive(sessionId: string, source: Readable): Promise<KitReceipt> {
    const dir = this.dir(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const partial = path.join(dir, 'projects.tar.partial');
    const out = fs.createWriteStream(partial);
    await pipeline(source, out);
    const bytes = out.bytesWritten;
    const current = this.kitPath(sessionId);
    const previous = path.join(dir, 'projects.prev.tar');
    return {
      bytes,
      commit: () => {
        if (fs.existsSync(current)) fs.copyFileSync(current, previous);
        fs.renameSync(partial, current);
      },
      discard: () => {
        try { fs.rmSync(partial, { force: true }); } catch { /* the next receive overwrites it */ }
      },
    };
  }

  openRead(sessionId: string): Readable {
    return fs.createReadStream(this.kitPath(sessionId));
  }
}
