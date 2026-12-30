// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLiteDatabase } from '../../../../database/sqlite/SQLiteDatabase';
import { runTransactionStatements } from '../../../../database/transactionStatements';
import { copyPGliteTemplate } from '../../../testSupport/pgliteTemplate';
import { HostedLogStore, type StampedMessage } from '../hostedLogStore';

const DATABASE_DIR = path.resolve(__dirname, '../../../../database');
const START = Date.parse('2026-12-29T12:00:00Z');

function answer(n: number): StampedMessage {
  return { source: 'claude-code', direction: 'output', content: `{"n":${n}}`, at: START + n * 1000, searchable: true, searchableText: `n ${n}`, messageKind: 'assistant' };
}

function prompt(promptId: string): StampedMessage {
  return { source: 'claude-code', direction: 'input', content: `{"prompt":"${promptId}"}`, at: START, providerMessageId: promptId, metadata: { mode: 'agent' } };
}

describe.each(['pglite', 'sqlite'] as const)('HostedLogStore (%s)', (backend) => {
  let dir: string;
  let db: Pick<SQLiteDatabase, 'query' | 'runTransaction' | 'close'>;
  let store: HostedLogStore;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'hosted-log-store-'));
    if (backend === 'sqlite') {
      const sqlite = new SQLiteDatabase({ dbDir: dir, schemaDir: path.join(DATABASE_DIR, 'sqlite/schemas'), sampleRate: 0 });
      await sqlite.initialize();
      db = sqlite;
    } else {
      await copyPGliteTemplate(path.join(dir, 'pg'));
      const pg = new PGlite(path.join(dir, 'pg'));
      await pg.waitReady;
      await pg.exec(`
        CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_session_id TEXT, workspace_id TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW());
        CREATE TABLE ai_agent_messages (id BIGSERIAL PRIMARY KEY, session_id TEXT REFERENCES ai_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL, direction TEXT NOT NULL, content TEXT NOT NULL, metadata JSONB, hidden BOOLEAN, created_at TIMESTAMPTZ, provider_message_id TEXT, searchable BOOLEAN, searchable_text TEXT, message_kind TEXT);
      `);
      const worker = readFileSync(path.join(DATABASE_DIR, 'worker.js'), 'utf8');
      await pg.exec(worker.match(/\/\/ External session persistence migration\.[\s\S]*?this\.db\.exec\(`([\s\S]*?)`\)/)![1]);
      db = { query: (sql, params) => pg.query(sql, params), runTransaction: async (statements) => { await pg.transaction((tx) => runTransactionStatements(tx, statements)); }, close: () => pg.close() };
    }
    await db.query('INSERT INTO ai_sessions (id, provider, workspace_id, updated_at) VALUES ($1, $2, $3, $4)', ['s1', 'claude-code', '/project', new Date(START)]);
    store = new HostedLogStore(db as ConstructorParameters<typeof HostedLogStore>[0]);
  });
  afterEach(async () => {
    await db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const contents = async (): Promise<string[]> =>
    (await db.query<{ content: string }>('SELECT content FROM ai_agent_messages ORDER BY id')).rows.map((row) => row.content);

  it('adds the rows and moves the position together, or does neither', async () => {
    expect(await store.position('s1', 'log')).toBe(0);
    await store.append('s1', 'log', 0, 3, [answer(1), answer(2)]);
    expect(await store.position('s1', 'log')).toBe(3);

    // Another import was faster, or the same one runs again after its answer got lost.
    await expect(store.append('s1', 'log', 0, 3, [answer(1), answer(2)])).rejects.toThrow();
    await expect(store.append('s1', 'log', 3, 4, [{ ...answer(3), content: null as unknown as string }])).rejects.toThrow();
    expect(await store.position('s1', 'log')).toBe(3);
    expect(await contents()).toEqual(['{"n":1}', '{"n":2}']);

    // Entries without a message count too, and the next log of the session starts from its beginning.
    await store.append('s1', 'log', 3, 9, []);
    expect(await store.position('s1', 'log')).toBe(9);
    expect(await store.position('s1', 'another')).toBe(0);
  });

  it('keeps every field of a message, and leaves a prompt alone that is shown already', async () => {
    expect(await store.isPromptShown('s1', 'p1')).toBe(false);
    expect(await store.append('s1', 'log', 0, 1, [prompt('p1')])).toHaveLength(1);
    expect(await store.isPromptShown('s1', 'p1')).toBe(true);

    const added = await store.append('s1', 'another', 0, 3, [prompt('p1'), prompt('p2'), answer(1)]);
    expect(added.map((message) => message.content)).toEqual(['{"prompt":"p2"}', '{"n":1}']);
    expect(await contents()).toEqual(['{"prompt":"p1"}', '{"prompt":"p2"}', '{"n":1}']);

    const { rows } = await db.query<Record<string, unknown>>('SELECT * FROM ai_agent_messages ORDER BY id');
    expect({ ...rows[0], metadata: typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata })
      .toMatchObject({ session_id: 's1', direction: 'input', provider_message_id: 'p1', metadata: { mode: 'agent' } });
    expect(rows[2]).toMatchObject({ searchable_text: 'n 1', message_kind: 'assistant' });
    expect([Boolean(rows[2].hidden), Boolean(rows[2].searchable)]).toEqual([false, true]);
    expect(new Date(rows[2].created_at as string).getTime()).toBe(START + 1000);
    const session = await db.query<{ updated_at: string }>('SELECT updated_at FROM ai_sessions');
    expect(new Date(session.rows[0].updated_at).getTime()).toBe(START + 1000);
  });
});
