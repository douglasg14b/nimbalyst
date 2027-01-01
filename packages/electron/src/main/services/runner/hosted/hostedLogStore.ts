/**
 * What this computer has of the logs that turn hosts keep: the transcript rows,
 * and how far each log was copied. Both change in one transaction, so a message
 * is never missing or there twice, whenever the app ends.
 */
import type { LogMessage } from '@nimbalyst/runner/protocol';
import type { AppDatabase } from '../../../database/PGLiteDatabaseWorker';
import type { TransactionStatement } from '../../../database/transactionStatements';

/** `provider` of the rows in external_session_cursors: external_id is the session, file_path the log's id, cursor the last entry's number. */
const CURSOR_PROVIDER = 'runner-host';

export interface StampedMessage extends LogMessage {
  /** Epoch ms. */
  at: number;
}

export class HostedLogStore {
  constructor(private readonly db: Pick<AppDatabase, 'query' | 'runTransaction'>) {}

  /** The last entry of this log that is here; 0 for none. */
  async position(sessionId: string, logId: string): Promise<number> {
    const { rows } = await this.db.query<{ cursor: string | null }>(
      'SELECT cursor FROM external_session_cursors WHERE provider = $1 AND external_id = $2 AND file_path = $3',
      [CURSOR_PROVIDER, sessionId, logId],
    );
    return Number(rows[0]?.cursor ?? 0);
  }

  /**
   * Adds the messages of the entries after `from` up to `to`, and returns those that were not
   * here: a prompt's own row may be, since it is shown before the runner has it.
   */
  async append(sessionId: string, logId: string, from: number, to: number, messages: StampedMessage[]): Promise<StampedMessage[]> {
    const shown = await this.shownPrompts(sessionId, messages);
    const added = messages.filter((message) => !isShown(message, shown));
    const statements: TransactionStatement[] = [
      {
        sql: `INSERT INTO external_session_cursors (provider, external_id, file_path, workspace_path, session_id, cursor)
              VALUES ($1, $2, $3, '', $2, '0') ON CONFLICT (provider, external_id, file_path) DO NOTHING`,
        params: [CURSOR_PROVIDER, sessionId, logId],
      },
      {
        sql: `UPDATE external_session_cursors SET cursor = $4
              WHERE provider = $1 AND external_id = $2 AND file_path = $3 AND cursor = $5 RETURNING session_id`,
        params: [CURSOR_PROVIDER, sessionId, logId, String(to), String(from)],
        expectedRows: 1,
      },
      ...added.map((message): TransactionStatement => ({
        sql: `INSERT INTO ai_agent_messages
              (session_id, source, direction, content, metadata, hidden, created_at, provider_message_id, searchable, searchable_text, message_kind)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        params: [sessionId, message.source, message.direction, message.content, message.metadata ? JSON.stringify(message.metadata) : null,
          message.hidden ?? false, new Date(message.at), message.providerMessageId ?? null, message.searchable ?? false,
          message.searchableText ?? null, message.messageKind ?? null],
      })),
    ];
    const last = added.at(-1);
    if (last) {
      statements.push({
        sql: 'UPDATE ai_sessions SET updated_at = $2 WHERE id = $1 AND (updated_at IS NULL OR updated_at < $2)',
        params: [sessionId, new Date(last.at)],
      });
    }
    await this.db.runTransaction(statements);
    return added;
  }

  /** Whether the prompt's row is in the transcript. */
  async isPromptShown(sessionId: string, promptId: string): Promise<boolean> {
    return (await this.shownPrompts(sessionId, [{ direction: 'input', providerMessageId: promptId }])).has(promptId);
  }

  private async shownPrompts(sessionId: string, messages: Array<Pick<LogMessage, 'direction' | 'providerMessageId'>>): Promise<Set<string>> {
    const ids = messages.flatMap(({ direction, providerMessageId }) => (direction === 'input' && providerMessageId ? [providerMessageId] : []));
    if (ids.length === 0) return new Set();
    const { rows } = await this.db.query<{ provider_message_id: string }>(
      `SELECT provider_message_id FROM ai_agent_messages
       WHERE session_id = $1 AND direction = 'input' AND provider_message_id IN (${ids.map((_, i) => `$${i + 2}`).join(', ')})`,
      [sessionId, ...ids],
    );
    return new Set(rows.map((row) => row.provider_message_id));
  }
}

function isShown({ direction, providerMessageId }: LogMessage, shown: Set<string>): boolean {
  return direction === 'input' && providerMessageId !== undefined && shown.has(providerMessageId);
}
