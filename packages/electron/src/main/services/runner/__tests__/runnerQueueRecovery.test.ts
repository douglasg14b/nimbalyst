// @vitest-environment node
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SQLiteDatabase } from '../../../database/sqlite/SQLiteDatabase';
import { createPGLiteQueuedPromptsStore, type QueuedPromptsStore } from '../../PGLiteQueuedPromptsStore';
import { sweepExceptQueuedOnRunner } from '../runnerQueueRecovery';

let dir: string;
let sqlite: SQLiteDatabase;
let store: QueuedPromptsStore;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-runner-queue-'));
  sqlite = new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '../../../database/sqlite/schemas') });
  await sqlite.initialize();
  store = createPGLiteQueuedPromptsStore(sqlite as never);
});

afterEach(async () => {
  await sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const session = (id: string, metadata: unknown) => sqlite.getRawHandle()!
  .prepare('INSERT INTO ai_sessions(id, provider, title, metadata) VALUES (?, ?, ?, ?)').run(id, 'claude-code', id, JSON.stringify(metadata));
/** A prompt the app was starting when it ended: the transcript has it, and a line about the wait. */
async function starting(sessionId: string, prompt: string): Promise<void> {
  await store.create({ id: `${sessionId}-1`, sessionId, prompt, documentContext: { attachments: ['a'] } as never });
  await store.claim(`${sessionId}-1`);
  const row = sqlite.getRawHandle()!.prepare("INSERT INTO ai_agent_messages(session_id, source, direction, content, created_at) VALUES (?, 'claude-code', ?, ?, ?)");
  const later = new Date(Date.now() + 1000).toISOString();
  row.run(sessionId, 'input', JSON.stringify({ prompt }), later);
  row.run(sessionId, 'output', JSON.stringify({ type: 'system', content: 'Queued.' }), later);
}
const statuses = async (sessionId: string) => (await store.listForSession(sessionId, { includeCompleted: true })).map((p) => [p.id, p.status]);
const queue = { runnerId: 'r1', since: '2026-12-27T10:00:00.000Z', reason: 'low on memory', prompt: 'build it' };

it('puts the prompt of a session queued on a runner back, and those behind it, and leaves an answered one completed', async () => {
  session('queued', { runner: { runnerId: 'r1' }, runnerQueue: queue });
  session('answered', { runner: null, runnerQueue: queue });
  await starting('queued', 'build it');
  await store.create({ id: 'queued-2', sessionId: 'queued', prompt: 'and test it' });
  await starting('answered', 'build it');

  expect(await sweepExceptQueuedOnRunner(store)).toMatchObject({ requeued: 2 });
  expect(await statuses('queued')).toEqual([['queued-1', 'pending'], ['queued-2', 'pending']]);
  expect(await statuses('answered')).toEqual([['answered-1', 'completed']]);
  // Its attachments travel with the row.
  expect((await store.claim('queued-1'))?.documentContext).toMatchObject({ attachments: ['a'] });
});

it('queues the prompt again when it came from the composer, once', async () => {
  session('queued', { runner: { runnerId: 'r1' }, runnerQueue: queue });
  await sweepExceptQueuedOnRunner(store);
  await sweepExceptQueuedOnRunner(store);
  expect((await store.listPending('queued')).map((p) => p.prompt)).toEqual(['build it']);
});
