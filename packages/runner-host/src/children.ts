// Sessions that a session starts on its own runner, without a desktop: makes them, tells
// the one that started them how they get on, and carries the commits between them.
import { randomUUID } from 'node:crypto';

import type { PutHeadResult } from '@nimbalyst/runner/host-ipc';
import type { Logger } from '@nimbalyst/runner/log';
import { runnerBranchName } from '@nimbalyst/runner/protocol';

import { isDue, isUpdateOf, updatePrompt } from './childReports.ts';
import { own } from './continuations.ts';
import { isVmAway, type DaemonLink } from './daemonLink.ts';
import type { SessionState } from './db.ts';
import { lastSaid, shortened } from './digest.ts';
import type { Journal } from './journal.ts';
import type { Turns } from './turns.ts';

const UPDATE_PREFIX = '[Child Session Update]';
const MAX_TITLE = 80;
/** Of a session's last messages in an update. */
const RECENT_MESSAGES = 3;
const RECENT_CHARS = 2000;

export interface SpawnWish {
  prompt: string;
  title?: string;
  model: string;
  effortLevel?: string;
  place: 'under' | 'beside' | 'top';
  reporting: 'none' | 'final' | 'messages';
}

export interface Spawned {
  child: SessionState;
  /** Files of the caller's checkout that are not in the commit the child starts at. */
  uncommitted: number;
}

export interface ChildrenOptions {
  journal: Journal;
  turns: Pick<Turns, 'prompt' | 'next' | 'report'>;
  link: Pick<DaemonLink, 'request' | 'vmReady'>;
  /** For the desktops that are connected. */
  made: (sessionId: string) => void;
  logger: Logger;
}

export class Children {
  private readonly journal: Journal;
  private readonly turns: ChildrenOptions['turns'];
  private readonly link: ChildrenOptions['link'];
  private readonly made: ChildrenOptions['made'];
  private readonly log: Logger;
  /** Per session that starts others: how many are being made. */
  private readonly making = new Map<string, number>();
  /** Sessions whose news is on its way. */
  private readonly delivering = new Set<string>();

  constructor({ journal, turns, link, made, logger }: ChildrenOptions) {
    this.journal = journal;
    this.turns = turns;
    this.link = link;
    this.made = made;
    this.log = logger;
  }

  private get db(): Journal['db'] {
    return this.journal.db;
  }

  of(sessionId: string): SessionState[] {
    return this.db.sessions().filter(({ origin }) => origin?.createdBy === sessionId);
  }

  // ---------- making one ----------

  /** The new session starts at the commit of the caller's checkout, with its settings and Claude's config. */
  async spawn(callerId: string, wish: SpawnWish): Promise<Spawned> {
    const { prompt, model, effortLevel, place, reporting } = wish;
    if ([prompt, wish.title ?? ''].some((text) => text.trimStart().startsWith(UPDATE_PREFIX))) {
      throw new Error(`Refusing to start a session with the update of another one (it begins with "${UPDATE_PREFIX}").`);
    }
    this.assertRoom(callerId);
    this.making.set(callerId, (this.making.get(callerId) ?? 0) + 1);
    try {
      const sessionId = randomUUID();
      const title = wish.title?.trim() || shortened(prompt.trim().split('\n')[0], MAX_TITLE);
      const branch = runnerBranchName(sessionId, title);
      const { commit, uncommitted } = await this.link.request('session.putHead', { sessionId: callerId, branch }) as PutHeadResult;
      await this.link.request('session.make', { sessionId, from: callerId, branch });
      const child = this.db.transaction(() => {
        const caller = this.db.session(callerId);
        if (!caller) throw new Error('This session is no longer on the runner.');
        const { projectPath, cwd, plugins, thinkingMode, toolGroups, metadata } = caller;
        const directive = reportingDirective(reporting, callerId, this.db.config().childSessions.reports);
        this.db.createSession({
          sessionId, projectPath, title, hasBeenNamed: !!wish.title?.trim(), model, mode: 'agent', cwd, plugins, providerSessionId: null,
          ...(effortLevel ? { effortLevel } : {}), ...(thinkingMode ? { thinkingMode } : {}),
          metadata: {
            ...(metadata.claudeInstructionPreferences ? { claudeInstructionPreferences: metadata.claudeInstructionPreferences } : {}),
            ...(directive ? { sessionDirective: directive } : {}),
          },
        }, { toolGroups, origin: { createdBy: callerId, place, reports: reporting !== 'none', branch, baseSha: commit } });
        this.turns.prompt(sessionId, agentPrompt(callerId, prompt));
        return this.db.session(sessionId)!;
      });
      this.made(sessionId);
      return { child, uncommitted };
    } finally {
      this.making.set(callerId, this.making.get(callerId)! - 1);
    }
  }

  private assertRoom(callerId: string): void {
    const { concurrent, lifetime } = this.db.config().childSessions;
    const making = this.making.get(callerId) ?? 0;
    const children = this.of(callerId);
    const active = children.filter(({ status, queue }) => status !== 'idle' || queue.length > 0).length + making;
    if (active >= concurrent) {
      throw new Error(
        `Too many child sessions running at once (${active}/${concurrent} in flight). Wait for a spawned session to finish before spawning more. `
        + 'The user can raise this limit in Settings > Agent Features.',
      );
    }
    if (children.length + making >= lifetime) {
      throw new Error(
        `This session has started ${lifetime} sessions, which is as many as it may; refusing to start more. `
        + 'Archiving finished ones frees capacity, and the user can raise this limit in Settings > Agent Features.',
      );
    }
  }

  // ---------- telling the one that started it ----------

  /** Something was written about the session: if that is news for the one that started it, that is told. */
  heard(sessionId: string): void {
    const state = this.db.session(sessionId);
    if (!state?.origin) return;
    this.turns.report(state.origin.createdBy); // it has work ahead for as long as this one has
    if (!isDue(state) || this.delivering.has(sessionId)) return;
    this.delivering.add(sessionId);
    void this.deliver(sessionId)
      .catch((err: Error) => this.log.error(`session ${sessionId}: its news could not be told: ${err.message}`, { sessionId, stack: err.stack }))
      .finally(() => this.delivering.delete(sessionId));
  }

  /** What the last host did not get to. */
  start(): void {
    for (const { sessionId } of this.db.sessions()) this.heard(sessionId);
  }

  private async deliver(sessionId: string): Promise<void> {
    for (;;) {
      const state = this.db.session(sessionId);
      if (!state || !isDue(state)) return;
      const { origin, report } = state;
      const told = !!this.db.session(origin!.createdBy) && this.db.config().childSessions.reports;
      const work = told && report!.event !== 'session:waiting' ? await this.handOver(state) : undefined;
      this.db.transaction(() => {
        const now = this.db.session(sessionId);
        const parent = this.db.session(origin!.createdBy);
        if (now?.report?.reportId !== report!.reportId) return; // newer news: once more
        this.journal.write(sessionId, [], (s) => delete s.report);
        if (!told || !parent) return;
        const recent = lastSaid(this.db, sessionId).slice(-RECENT_MESSAGES).map(({ by, text }) => ({ by, text: shortened(text, RECENT_CHARS) }));
        // Only the last update of a session is true by the time it is read.
        const queue = [...parent.queue.filter((prompt) => !isUpdateOf(sessionId, prompt)), updatePrompt(now, report!, recent, work?.line ?? '')];
        this.journal.write(parent.sessionId, [{ kind: 'queue', prompts: queue }], (s) => {
          if (work?.stored) s.incoming = [...new Set([...(s.incoming ?? []), origin!.branch])];
        });
        this.db.afterCommit(() => this.turns.next(parent.sessionId));
      });
    }
  }

  /** The runner has the session's commits as its branch; the line says so to the one that started it. */
  private async handOver({ sessionId, origin }: SessionState): Promise<{ line: string; stored: boolean }> {
    const { branch } = origin!;
    const put = () => this.link.request('session.putHead', { sessionId, branch }) as Promise<PutHeadResult>;
    try {
      const { commit, uncommitted } = await put().catch(async (err: Error) => {
        if (!isVmAway(err)) throw err;
        await this.link.vmReady(sessionId, new AbortController().signal);
        return put();
      });
      return { stored: true, line: `Branch: nimbalyst/${branch} at ${commit.slice(0, 12)}${uncommitted > 0 ? ` (${uncommitted} uncommitted files are not in it)` : ''}` };
    } catch (err) {
      this.log.warn(`session ${sessionId}: its commits were not handed over: ${(err as Error).message}`, { sessionId });
      return { stored: false, line: `Branch: its commits could not be handed over (${(err as Error).message})` };
    }
  }

  /** Brings the branches of sessions it started into its checkout, whose VM is up. What does not work is said in one line each. */
  async collect(sessionId: string): Promise<string[]> {
    const problems: string[] = [];
    for (const branch of this.db.session(sessionId)?.incoming ?? []) {
      await this.link.request('session.fetchBranch', { sessionId, branch }).catch((err: Error) =>
        problems.push(`The branch nimbalyst/${branch} could not be brought into your checkout: ${err.message}`));
      this.db.update(sessionId, (s) => (s.incoming = s.incoming?.filter((name) => name !== branch)));
    }
    return problems;
  }
}

/** A prompt that one session gives another. */
export function agentPrompt(fromSessionId: string, text: string, messageKind?: string): ReturnType<typeof own> {
  return {
    ...own(text.trim()),
    context: { promptProvenance: { actor: 'agent', origin: 'session-orchestration', ...(messageKind ? { messageKind } : {}), originSessionId: fromSessionId } },
  };
}

/** What the session is told for good of the one that started it; the desktop's is in childReporting.ts. */
function reportingDirective(reporting: SpawnWish['reporting'], callerId: string, reports: boolean): string {
  if (reporting === 'none') return '';
  return [
    reporting === 'messages'
      ? `The session that started you (${callerId}) asked for reports. Send each material change once with send_prompt messageKind=report, unless your brief says otherwise. Limit reports to blockers, decisions or changes that affect other work. Put routine progress in the final response.`
      : `The session that started you (${callerId}) requested final reporting. Avoid status and acknowledgement messages.`,
    reports
      ? 'Your final response and your commits are delivered to it automatically when your turn ends: commit what it is to have.'
      : 'Nothing is forwarded to it automatically. Send a final report with send_prompt when it is warranted or requested.',
  ].join(' ');
}
