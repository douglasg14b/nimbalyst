// @vitest-environment node
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Wakeup } from '@nimbalyst/runner/protocol';
import { SQLiteDatabase } from '../../../../database/sqlite/SQLiteDatabase';
import type { HostedSessions } from '../HostedSessions';
import type { HostedPromptRow } from '../hostedPrompts';
import { setHostedSessions } from '../hostedAccess';
import { changeHostedWakeup, listHostedWakeups } from '../hostedWakeups';

const current = vi.hoisted(() => ({ db: null as unknown as { query: (sql: string, params: unknown[]) => unknown } }));
vi.mock('../../../../database/PGLiteDatabaseWorker', () => ({ database: { query: (sql: string, params: unknown[]) => current.db.query(sql, params) } }));

let dir: string;
let db: SQLiteDatabase;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hosted-wakeups-'));
  db = new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '../../../../database/sqlite/schemas'), sampleRate: 0 });
  await db.initialize();
  current.db = db;
});
afterEach(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('lists the wakeups that sessions carry, and has the runner change the one that was meant', async () => {
  const wakeup: Wakeup = { wakeupId: 'w1', kind: 'agent', prompt: 'look again', reason: 'the build', fireAt: 5 };
  const add = (id: string, metadata: unknown, archived = false) =>
    db.query('INSERT INTO ai_sessions (id, provider, workspace_id, metadata, is_archived) VALUES ($1, $2, $3, $4, $5)', [id, 'claude-code', '/projects/one', JSON.stringify(metadata), archived]);
  await add('s1', { runnerWakeup: wakeup });
  await add('s2', { runnerWakeup: null });
  await add('s3', {});
  await add('s4', { runnerWakeup: { ...wakeup, wakeupId: 'w4' } }, true);
  expect(await listHostedWakeups()).toMatchObject([{ id: 'w1', sessionId: 's1', workspaceId: '/projects/one', prompt: 'look again', reason: 'the build', fireAt: 5, status: 'pending' }]);

  const changeWakeup = vi.fn(async () => {});
  setHostedSessions({ get: (id: string) => (id === 's1' ? { changeWakeup } : null) } as unknown as HostedSessions<HostedPromptRow>);
  expect(await changeHostedWakeup('of-this-app', 'cancel')).toBeNull();
  expect(changeWakeup).not.toHaveBeenCalled();
  expect(await changeHostedWakeup('w1', 'cancel')).toMatchObject({ id: 'w1', status: 'cancelled' });
  expect(changeWakeup).toHaveBeenCalledWith({ do: 'cancel', wakeupId: 'w1' });
});
