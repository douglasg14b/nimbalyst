// A session's log in the few words that other sessions are told of it.
import type { LogEntry } from '@nimbalyst/runner/protocol';

import type { HostDb } from './db.ts';

export interface Said {
  by: 'user' | 'agent';
  text: string;
}

/** Rows that are looked at: the end of a long conversation. */
const TAIL = 500;

/** What was said in it last, oldest first; tool calls and reminders are left out. */
export function lastSaid(db: HostDb, sessionId: string): Said[] {
  return db.lastMessages(sessionId, TAIL).flatMap(said);
}

export function firstPrompt(db: HostDb, sessionId: string): string | null {
  return db.messages(sessionId, 20).flatMap(said).find(({ by }) => by === 'user')?.text ?? null;
}

/** Everything the agent said since the last prompt. */
export function lastTurn(messages: Said[]): string | null {
  const from = messages.findLastIndex(({ by }) => by === 'user') + 1;
  return messages.slice(from).map(({ text }) => text).join('\n\n') || null;
}

export function shortened(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars)}...` : text;
}

function said({ body }: LogEntry): Said[] {
  if (body.kind !== 'message') return [];
  const { content, direction, metadata, hidden } = body.message;
  if (hidden || metadata?.promptType === 'system_reminder' || !content.startsWith('{')) return [];
  const row = JSON.parse(content) as { prompt?: unknown; type?: string; message?: { content?: Array<{ type: string; text?: string }> } };
  const text = direction === 'input'
    ? row.prompt
    : row.type === 'assistant' && Array.isArray(row.message?.content)
      ? row.message.content.flatMap((block) => (block.type === 'text' && block.text?.trim() ? [block.text.trim()] : [])).join('\n')
      : '';
  return typeof text === 'string' && text.trim() ? [{ by: direction === 'input' ? 'user' : 'agent', text: text.trim() }] : [];
}
