// The files of prompts. A desktop uploads them to the runner's upload folder, which is
// emptied after a day; a prompt may wait longer, so the host keeps its own copy until the
// session is gone. The provider reads images and PDFs here. A long text it puts in a
// staging folder and tells Claude the path, so that file has to be in the VM too.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { LogMessage, PromptAttachment } from '@nimbalyst/runner/protocol';

import { RequestError } from './clients.ts';

/** For the provider: with a folder for each session. The path is good on the runner and in a dev container. */
export const STAGING = { root: '/tmp/nimbalyst-attachments', mode: 'workspace' } as const;

const SHA256 = /^[0-9a-f]{64}$/;

export interface AttachmentsOptions {
  /** The host's folder. */
  dir: string;
  /** The runner's upload folder (BlobStore). */
  uploads: string;
  /** Writes a file in the session's dev container. */
  writeInSession: (sessionId: string, path: string, data: Buffer) => Promise<void>;
}

export class Attachments {
  private readonly options: AttachmentsOptions;

  constructor(options: AttachmentsOptions) {
    this.options = options;
  }

  /** Keeps the files of a prompt. Fails when one was not uploaded, or is gone again: the desktop then sends it again. */
  keep(sessionId: string, attachments: PromptAttachment[] = []): void {
    for (const { blobId, shown } of attachments) {
      const kept = this.path(sessionId, blobId);
      if (existsSync(kept)) continue;
      mkdirSync(join(this.options.dir, sessionId), { recursive: true });
      try {
        copyFileSync(join(this.options.uploads, blobId), `${kept}.part`);
      } catch {
        throw new RequestError(`${shown.filename} is not on the runner; send it again`, 'not_found');
      }
      renameSync(`${kept}.part`, kept);
    }
  }

  /** As the provider takes them: with a path it can read. */
  forProvider(sessionId: string, attachments: PromptAttachment[] = []): Array<Record<string, unknown>> {
    return attachments.map(({ blobId, shown }) => ({ ...shown, filepath: this.path(sessionId, blobId) }));
  }

  /** The prompt's transcript row names the desktop's own files again. */
  shown(sessionId: string, message: LogMessage, attachments: PromptAttachment[] = []): LogMessage {
    const written = message.metadata?.attachments as Array<{ filepath?: string }> | undefined;
    if (!Array.isArray(written)) return message;
    const original = new Map(attachments.map(({ blobId, shown }) => [this.path(sessionId, blobId), shown]));
    return { ...message, metadata: { ...message.metadata, attachments: written.map((a) => original.get(a.filepath ?? '') ?? a) } };
  }

  /** Where stageLargeTextAttachment writes a session's files, given STAGING. */
  private staging(sessionId: string): string {
    return join(STAGING.root, 'large', sessionId);
  }

  /** Before Claude starts: puts what the provider staged for this turn in the VM, under the same path. */
  async sendStaged(sessionId: string): Promise<void> {
    const dir = this.staging(sessionId);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) await this.options.writeInSession(sessionId, join(dir, name), readFileSync(join(dir, name)));
    rmSync(dir, { recursive: true, force: true });
  }

  remove(sessionId: string): void {
    for (const dir of [join(this.options.dir, sessionId), this.staging(sessionId)]) rmSync(dir, { recursive: true, force: true });
  }

  private path(sessionId: string, blobId: string): string {
    if (!SHA256.test(blobId)) throw new RequestError('blobId must be a SHA-256 in hex');
    return join(this.options.dir, sessionId, blobId);
  }
}
