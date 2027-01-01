/**
 * The prompts of sessions that their runner drives. Until the runner runs one it is a row of
 * the prompt queue (PGLiteQueuedPromptsStore), whoever wrote it; this turns the row into
 * what the runner's host takes, and into the transcript row that shows it meanwhile.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { PromptAttachment, QueuedPrompt as HostPrompt } from '@nimbalyst/runner/protocol';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import { buildMessageWithDocumentContext } from '@nimbalyst/runtime/ai/server/providers/claudeCode/messagePreparation';
import type { ChatAttachment, DocumentContext, SessionData } from '@nimbalyst/runtime/ai/server/types';
import { sameWorkspaceIdentity } from '../../../utils/workspaceIdentity';
import type { QueuedPrompt, QueuedPromptsStore } from '../../PGLiteQueuedPromptsStore';
import type { Outbox } from './HostedSession';

export type HostedPromptRow = QueuedPrompt;

export interface HostedPromptsDeps {
  store(): Pick<QueuedPromptsStore, 'listForSession' | 'claim' | 'returnToPending' | 'complete' | 'fail'>;
  /** The prompt is on its way or running: it is no longer shown as waiting. */
  onTaken(sessionId: string, promptId: string): void;
  /** The waiting prompts changed; for the phone. */
  onQueue(sessionId: string): Promise<void>;
  session(sessionId: string): Promise<SessionData | null>;
  /** What the composer's context adds to the turn (DocumentContextService). Asked once per prompt: it remembers what it told Claude last. */
  documentContext(session: SessionData, context: Record<string, unknown> | undefined): DocumentContext;
  /** Files of a prompt from the phone. */
  decrypt(attachments: unknown[], session: SessionData): Promise<ChatAttachment[]>;
  /** Puts a file on the session's runner; its name there. */
  upload(sessionId: string, file: string): Promise<string>;
  tempDir(): string;
}

interface Prepared {
  context: DocumentContext;
  attachments: ChatAttachment[];
}

export class HostedPrompts implements Outbox<HostedPromptRow> {
  private readonly prepared = new Map<string, Promise<Prepared>>();

  constructor(private readonly deps: HostedPromptsDeps) {}

  // ---------- the queue ----------

  async waiting(sessionId: string): Promise<HostedPromptRow[]> {
    const rows = await this.deps.store().listForSession(sessionId);
    // A report that the session's inbox tool hands over is not a prompt.
    return rows.filter((row) => !(row.documentContext && 'inboxDelivery' in row.documentContext));
  }

  async take(sessionId: string, row: HostedPromptRow): Promise<void> {
    await this.deps.store().claim(row.id);
    this.deps.onTaken(sessionId, row.id);
    await this.deps.onQueue(sessionId);
  }

  async release(row: HostedPromptRow): Promise<void> {
    await this.deps.store().returnToPending([row.id]);
    await this.deps.onQueue(row.sessionId);
  }

  async started(sessionId: string, promptIds: string[]): Promise<void> {
    for (const id of promptIds) {
      await this.deps.store().complete(id);
      this.prepared.delete(id);
      this.deps.onTaken(sessionId, id);
    }
    await this.deps.onQueue(sessionId);
  }

  async failed(row: HostedPromptRow, message: string): Promise<void> {
    await this.deps.store().fail(row.id, message);
    this.prepared.delete(row.id);
    await this.deps.onQueue(row.sessionId);
  }

  // ---------- one prompt ----------

  /** As a turn on this computer would write it (promptLogMetadata in claudeCode/turnPrologue.ts). */
  async transcriptRow(sessionId: string, row: HostedPromptRow): Promise<{ content: string; metadata: Record<string, unknown> }> {
    const { context, attachments } = await this.prepare(sessionId, row);
    const { documentContextPrompt, editingInstructions } = context as { documentContextPrompt?: string; editingInstructions?: string };
    const { messageWithContext } = buildMessageWithDocumentContext({
      message: row.prompt, isSlashCommand: row.prompt.trimStart().startsWith('/'), documentContextPrompt, editingInstructions,
    });
    const { promptOrigin, promptProvenance, mode } = context;
    return {
      content: JSON.stringify({ prompt: messageWithContext }),
      metadata: {
        ...(promptOrigin ? { promptOrigin } : {}),
        ...(promptProvenance ? { promptProvenance } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(mode ? { mode } : {}),
      },
    };
  }

  async compose(sessionId: string, row: HostedPromptRow): Promise<HostPrompt> {
    const { context, attachments } = await this.prepare(sessionId, row);
    const uploaded: PromptAttachment[] = [];
    for (const attachment of attachments) uploaded.push(await this.upload(sessionId, attachment));
    return {
      promptId: row.id,
      text: row.prompt,
      queuedAt: row.createdAt,
      ...(context.promptOrigin ? { origin: context.promptOrigin } : {}),
      ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
      context: { ...context },
    };
  }

  private prepare(sessionId: string, row: HostedPromptRow): Promise<Prepared> {
    let prepared = this.prepared.get(row.id);
    if (!prepared) {
      prepared = this.read(sessionId, row);
      prepared.catch(() => this.prepared.delete(row.id));
      this.prepared.set(row.id, prepared);
    }
    return prepared;
  }

  private async read(sessionId: string, row: HostedPromptRow): Promise<Prepared> {
    const session = await this.deps.session(sessionId);
    if (!session) throw new Error(`Session ${sessionId} is not on this computer.`);
    const { attachments: inContext, ...context } = (row.documentContext ?? {}) as Record<string, unknown> & { attachments?: unknown[] };
    const files = row.attachments ?? inContext ?? [];
    return {
      context: this.deps.documentContext(session, context),
      attachments: files[0]?.encryptedData ? await this.deps.decrypt(files, session) : files as ChatAttachment[],
    };
  }

  /** The runner has no image library, so an image is made to fit Claude's limits here. */
  private async upload(sessionId: string, attachment: ChatAttachment): Promise<PromptAttachment> {
    const { filepath, mimeType, type } = attachment;
    const compress = type === 'image' ? ClaudeCodeDeps.imageCompressor : null;
    if (compress) {
      const { buffer, mimeType: newType, wasCompressed } = await compress(await fs.promises.readFile(filepath), mimeType);
      if (wasCompressed) {
        const dir = this.deps.tempDir();
        await fs.promises.mkdir(dir, { recursive: true });
        const file = path.join(dir, `image-${createHash('sha256').update(buffer).digest('hex')}`);
        try {
          await fs.promises.writeFile(file, buffer, { mode: 0o600 });
          return { blobId: await this.deps.upload(sessionId, file), shown: { ...attachment, mimeType: newType } };
        } finally {
          await fs.promises.rm(file, { force: true });
        }
      }
    }
    return { blobId: await this.deps.upload(sessionId, filepath), shown: { ...attachment } };
  }
}

/** A prompt that a session on a runner gives one that is not there. May come twice, with the same id. */
export async function promptBetweenSessions(
  promptId: string, fromSessionId: string, { sessionId, text, messageKind }: { sessionId: string; text: string; messageKind: string },
  deps: {
    isQueued(promptId: string): Promise<boolean>;
    session(sessionId: string): Promise<SessionData | null>;
    queue(session: SessionData, promptId: string, text: string, context: Record<string, unknown>): Promise<void>;
  },
): Promise<void> {
  if (await deps.isQueued(promptId)) return;
  const session = await deps.session(sessionId);
  if (!session || !sameWorkspaceIdentity(session.workspacePath, (await deps.session(fromSessionId))?.workspacePath)) throw new Error(`its project has no session ${sessionId}`);
  await deps.queue(session, promptId, text, { promptProvenance: { actor: 'agent', origin: 'session-orchestration', messageKind, originSessionId: fromSessionId } });
}
