// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentContextService } from '@nimbalyst/runtime/ai/services/DocumentContextService';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import type { QueuedPrompt } from '../../../PGLiteQueuedPromptsStore';
import { HostedPrompts, promptBetweenSessions } from '../hostedPrompts';
import { prepareTurnContext } from '../turnContext';

const session = { id: 's1', provider: 'claude-code', workspacePath: '/projects/one', mode: 'agent', metadata: {} } as unknown as SessionData;

let dir: string;
let uploads: string[];
let prompts: HostedPrompts;

function row(fields: Partial<QueuedPrompt>): QueuedPrompt {
  return { id: 'p1', sessionId: 's1', prompt: 'hello', status: 'pending', createdAt: 1, ...fields } as QueuedPrompt;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'hosted-prompts-'));
  uploads = [];
  const documents = new DocumentContextService();
  prompts = new HostedPrompts({
    store: () => { throw new Error('not used'); },
    onTaken: () => {},
    onQueue: async () => {},
    session: async () => session,
    documentContext: (of, context) => prepareTurnContext(documents, of, context),
    decrypt: async (files) => files.map((_, n) => ({ id: `f${n}`, filename: 'phone.txt', filepath: path.join(dir, 'phone.txt'), mimeType: 'text/plain', size: 5, type: 'document', addedAt: 1 })) as never,
    upload: async (_sessionId, file) => `blob-${uploads.push(readFileSync(file, 'utf8'))}`,
    tempDir: () => path.join(dir, 'temp'),
  });
});
afterEach(() => {
  ClaudeCodeDeps.setImageCompressor(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('HostedPrompts', () => {
  it('tells Claude about the open document once per prompt, without its text or paths of this computer', async () => {
    const documentContext = {
      filePath: '/projects/one/plan.md', fileType: 'markdown', content: 'the whole text',
      worktreePath: '/projects/one_worktrees/x', promptProvenance: { actor: 'human', origin: 'composer' },
    } as never;
    const first = row({ documentContext });

    const shown = await prompts.transcriptRow('s1', first);
    const sent = await prompts.compose('s1', first);

    expect(sent).toMatchObject({ promptId: 'p1', text: 'hello', context: { filePath: '/projects/one/plan.md', documentTransition: 'opened', mode: 'agent' } });
    expect(JSON.stringify(sent)).not.toContain('the whole text');
    expect(JSON.stringify(sent)).not.toContain('worktree');
    expect(JSON.parse(shown.content).prompt).toContain('plan.md');
    expect(shown.metadata).toEqual({ promptProvenance: { actor: 'human', origin: 'composer' }, mode: 'agent' });

    // The next prompt is about a document that Claude knows by then.
    expect((await prompts.compose('s1', row({ id: 'p2', documentContext }))).context).toMatchObject({ documentTransition: 'none' });
  });

  it('uploads the files of a prompt, whether it came from here or from the phone', async () => {
    writeFileSync(path.join(dir, 'note.txt'), 'local');
    writeFileSync(path.join(dir, 'phone.txt'), 'phone');
    const local = { id: 'a', filename: 'note.txt', filepath: path.join(dir, 'note.txt'), mimeType: 'text/plain', size: 5, type: 'document', addedAt: 1 };

    const here = await prompts.compose('s1', row({ attachments: [local] }));
    const phone = await prompts.compose('s1', row({ id: 'p2', documentContext: { attachments: [{ encryptedData: 'x', iv: 'y' }] } as never }));

    expect(here.attachments).toEqual([{ blobId: 'blob-1', shown: local }]);
    expect(phone.attachments).toMatchObject([{ blobId: 'blob-2', shown: { filename: 'phone.txt' } }]);
    expect(uploads).toEqual(['local', 'phone']);
    expect(JSON.stringify(phone)).not.toContain('encryptedData');
  });

  it('makes an image fit before it is uploaded, and leaves no copy behind', async () => {
    writeFileSync(path.join(dir, 'big.png'), 'big');
    ClaudeCodeDeps.setImageCompressor(vi.fn(async () => ({ buffer: Buffer.from('small'), mimeType: 'image/jpeg', wasCompressed: true })));
    const image = { id: 'a', filename: 'big.png', filepath: path.join(dir, 'big.png'), mimeType: 'image/png', size: 3, type: 'image', addedAt: 1 };

    const sent = await prompts.compose('s1', row({ attachments: [image] }));

    expect(sent.attachments).toMatchObject([{ blobId: 'blob-1', shown: { mimeType: 'image/jpeg' } }]);
    expect(uploads).toEqual(['small']);
    expect(readdirSync(path.join(dir, 'temp'))).toEqual([]);
  });
});

it('a prompt from a session on a runner is queued once, and only in the same project', async () => {
  const queued: string[] = [];
  const projects: Record<string, string> = { s1: '/projects/one', here: '/projects/one', other: '/projects/two' };
  const give = (id: string, sessionId: string) => promptBetweenSessions(id, 's1', { sessionId, text: 'look', messageKind: 'question' }, {
    isQueued: async (promptId) => queued.some((line) => line.startsWith(promptId)),
    session: async (of) => (projects[of] ? { ...session, id: of, workspacePath: projects[of] } : null),
    queue: async (to, promptId, text, context) => void queued.push(`${promptId} ${to.id} ${text} ${JSON.stringify(context)}`),
  });
  await give('log:4', 'here');
  await give('log:4', 'here');
  await expect(give('log:5', 'other')).rejects.toThrow('has no session other');
  await expect(give('log:6', 'none')).rejects.toThrow('has no session none');
  expect(queued).toEqual(['log:4 here look {"promptProvenance":{"actor":"agent","origin":"session-orchestration","messageKind":"question","originSessionId":"s1"}}']);
});
