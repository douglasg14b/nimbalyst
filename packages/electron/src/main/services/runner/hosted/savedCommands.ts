/**
 * What the user asked of a session and its runner has not confirmed: a stop, answers,
 * changes of the session. Saved in the app's settings until then, so a runner that is away
 * or an app that closes loses none of it. Prompts are saved as rows of the prompt queue.
 */
import type { HostMethods } from '@nimbalyst/runner/protocol';

type SavedMethod = 'session.stop' | 'session.answer' | 'session.update';
export type SavedCommand = { [M in SavedMethod]: { method: M; params: HostMethods[M]['params'] } }[SavedMethod];

export interface CommandStore {
  /** Oldest first. */
  load(sessionId: string): SavedCommand[];
  save(sessionId: string, commands: SavedCommand[]): void;
}

/** All sessions' commands under one key of a settings store. */
export function commandStore(read: () => unknown, write: (value: Record<string, SavedCommand[]>) => void): CommandStore {
  const all = (): Record<string, SavedCommand[]> => {
    const value = read();
    return value && typeof value === 'object' ? { ...value as Record<string, SavedCommand[]> } : {};
  };
  return {
    load: (sessionId) => all()[sessionId] ?? [],
    save: (sessionId, commands) => {
      const { [sessionId]: before, ...others } = all();
      if (before || commands.length > 0) write(commands.length > 0 ? { ...others, [sessionId]: commands } : others);
    },
  };
}
