// The one way anything that a desktop sees of a session changes: its state and the log
// entries that say so are written together, and the desktops are told afterwards. What only
// the host needs to remember is written with HostDb.update.
import type { LogBody, LogEntry } from '@nimbalyst/runner/protocol';

import { noteReport } from './childReports.ts';
import type { HostDb, SessionState } from './db.ts';

export type EntryListener = (sessionId: string, logId: string, entries: LogEntry[]) => void;

export class Journal {
  readonly db: HostDb;
  onEntries: EntryListener = () => {};

  constructor(db: HostDb) {
    this.db = db;
  }

  /** `change` is made to the session's state before it is stored. A session the host does not have is left alone. */
  write(sessionId: string, bodies: LogBody[], change: (state: SessionState) => void = () => {}, at?: number): void {
    this.db.transaction(() => {
      const state = this.db.session(sessionId);
      if (!state) return;
      this.db.update(sessionId, (s) => {
        for (const body of bodies) {
          apply(s, body);
          noteReport(s, body);
        }
        change(s);
      });
      const { logId } = state;
      const entries = this.db.append(sessionId, bodies, at);
      this.db.afterCommit(() => this.onEntries(sessionId, logId, entries));
    });
  }
}

/** What an entry means for the session's state. */
function apply(state: SessionState, body: LogBody): void {
  switch (body.kind) {
    case 'session': {
      const { metadata, ...fields } = body.patch;
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) Object.assign(state, { [key]: value });
      if (metadata) state.metadata = { ...state.metadata, ...metadata };
      return;
    }
    case 'status':
      state.status = body.status;
      return;
    case 'ask':
      state.asks.push(body.ask);
      state.waitingSince ??= Date.now();
      return;
    case 'answered':
      state.asks = state.asks.filter((ask) => ask.askId !== body.askId);
      if (state.asks.length === 0) delete state.waitingSince;
      return;
    case 'wakeup':
      state.wakeup = body.wakeup;
      return;
    case 'queue':
      state.queue = body.prompts;
      return;
    case 'message':
    case 'desktop':
      return;
    default:
      body satisfies never;
  }
}
