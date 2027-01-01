/**
 * Turns that a restart of the runner's daemon (an update) cut off. The control
 * server's session record names them until a new turn starts. The desktop that
 * has the session continues each one, once: `resume` is called with every state
 * read, so it also works when the app was closed during the restart.
 */

import type { ControlRunnerRecord, ControlSessionRecord } from '@nimbalyst/runner/protocol';
import { readHostingRunner, readRunnerIdFromMetadata } from './runnerMetadata';
import { missedMessages } from './missedMessages';
import type { RunnerLog, RunnerSessionPort } from './RunnerService';

/** Session metadata: the last cut-off turn that is dealt with, so that another app start does not continue it again. */
export const CONTINUED_TURN_METADATA_KEY = 'runnerContinuedTurn';

export const RESTARTED_NOTICE = 'The runner restarted to update. This session continues by itself once it is back.';

const CONTINUE_PROMPT =
  'Continue.\n\n<NIMBALYST_SYSTEM_MESSAGE>The runner this session runs on was restarted to update, which cut your previous turn off. '
  + 'Your files and this conversation are intact. Shell commands and servers you had running in the background have ended: '
  + 'start them again if you still need them. Pick up where you left off.</NIMBALYST_SYSTEM_MESSAGE>';

export function isCutOff(record: ControlSessionRecord | null | undefined): record is ControlSessionRecord {
  return record?.interruptedTurn !== undefined && record.interruptedTurn === record.turn;
}

export interface InterruptedTurnsDeps {
  sessions: Pick<RunnerSessionPort, 'get' | 'mergeMetadata' | 'isRunning' | 'sendPrompt'>;
  readConversation: (sessionId: string, conversationId: string) => Promise<string | null>;
  log: RunnerLog;
}

export class InterruptedTurns {
  /** Session -> the turn that was cut off while this app had it running. */
  private readonly activeHere = new Map<string, number>();
  /** Sessions whose last turn the user stopped. */
  private readonly stopped = new Set<string>();
  /** Session -> the cut-off turn that is dealt with, or being dealt with. */
  private readonly handled = new Map<string, number>();

  constructor(private readonly deps: InterruptedTurnsDeps) {}

  noteActive(sessionId: string, turn: number): void {
    this.activeHere.set(sessionId, turn);
  }

  noteStopped(sessionId: string): void {
    this.stopped.add(sessionId);
  }

  /** A new CLI: the stop was about the turn before. */
  noteStarted(sessionId: string): void {
    this.stopped.delete(sessionId);
  }

  /** Continues what can go on now: the turn's work is on this computer, and its runner takes starts. Never throws. */
  async resume(runners: ControlRunnerRecord[], records: ControlSessionRecord[]): Promise<void> {
    const ready = new Set(runners.filter((runner) => runner.online && !runner.outdated && !runner.restarting).map((runner) => runner.runnerId));
    await Promise.all(records.map(async (record) => {
      const { sessionId, turn } = record;
      if (!isCutOff(record) || record.work !== 'copied' || !ready.has(record.runnerId) || this.handled.get(sessionId) === turn) return;
      this.handled.set(sessionId, turn); // before anything is awaited: state reads overlap
      try {
        if (!await this.settle(record)) this.handled.delete(sessionId);
      } catch (error) {
        this.handled.delete(sessionId);
        this.deps.log.warn(`[runner] session ${sessionId}: its turn ${turn} was cut off and could not be continued yet: ${(error as Error).message}`);
      }
    }));
  }

  /** False when a later state read has to decide. */
  private async settle({ sessionId, runnerId, turn }: ControlSessionRecord): Promise<boolean> {
    const { sessions, log } = this.deps;
    const session = await sessions.get(sessionId);
    // A session missing here belongs to another computer that uses the same control server.
    if (!session || session.isArchived || readRunnerIdFromMetadata(session.metadata) !== runnerId) return true;
    if (readHostingRunner(session.metadata)) return true; // the runner continues it by itself
    if (session.metadata?.[CONTINUED_TURN_METADATA_KEY] === turn) return true;
    // The turn is still ending, or the user's next message waits for the runner and takes its place.
    if (sessions.isRunning(sessionId)) return false;

    if (!this.stopped.has(sessionId) && await this.isUnfinished(sessionId, turn, session.providerSessionId)) {
      await sessions.sendPrompt(sessionId, CONTINUE_PROMPT);
      log.info(`[runner] session ${sessionId}: continuing turn ${turn}, which a restart of runner ${runnerId} cut off`);
    }
    await sessions.mergeMetadata(sessionId, { [CONTINUED_TURN_METADATA_KEY]: turn }).catch((error: unknown) => {
      log.warn(`[runner] session ${sessionId}: cannot remember that turn ${turn} is dealt with: ${(error as Error).message}`);
    });
    return true;
  }

  /** A turn that ran here until it was cut off was still waiting for something, even with its answer complete. */
  private async isUnfinished(sessionId: string, turn: number, conversationId: string | null | undefined): Promise<boolean> {
    if (this.activeHere.get(sessionId) === turn) return true;
    const conversation = conversationId ? await this.deps.readConversation(sessionId, conversationId) : null;
    return conversation !== null && !missedMessages(conversation, new Set()).finished;
  }
}
