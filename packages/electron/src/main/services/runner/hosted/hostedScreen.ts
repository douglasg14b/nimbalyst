/**
 * What a session that its runner drives does in this app: the transcript, the session's
 * state, questions, notifications, token usage and the phone. MessageStreamingHandler
 * does the same for a turn whose provider runs here.
 */
import { BrowserWindow } from 'electron';
import type { Ask, AskAnswer, DesktopTask, HostedStatus, LiveUpdate, SessionPatch, TurnEnd, TurnUsage, Wakeup } from '@nimbalyst/runner/protocol';
import { resolveClaudeCodeParentContextWindow } from '@nimbalyst/runtime/ai/modelConstants';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import type { SessionManager } from '@nimbalyst/runtime/ai/server/SessionManager';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { composeNotificationTitle } from '../../../../shared/notificationTitle';
import { logger } from '../../../utils/logger';
import { broadcastMessageLogged } from '../../ai/claudeCliUserPromptLog';
import { requestMobilePush } from '../../ai/mobilePushRequest';
import { openPrompt, resolvePrompt } from '../../ai/openPromptRegistry';
import { publishContextUsage } from '../../ai/publishContextUsage';
import { accumulateClaudeCodeTurnUsage } from '../../ai/tokenUsageAccumulation';
import { publishTurnNotExecuting } from '../../ai/turnExecutingSync';
import { startTurnLivenessTicker } from '../../ai/turnLivenessTicker';
import { notificationService } from '../../NotificationService';
import { sessionFileTracker } from '../../SessionFileTracker';
import { SoundNotificationService } from '../../SoundNotificationService';
import { publishStoredMessages } from '../../SyncedAgentMessagesStore';
import { getSyncProvider, isDesktopTrulyAway } from '../../SyncManager';
import { toolCallMatcher } from '../../ToolCallMatcher';
import type { HostedScreen } from './HostedSession';
import type { StampedMessage } from './hostedLogStore';
import type { HostedPromptRow } from './hostedPrompts';
import { HOSTED_WAKEUP_METADATA_KEY, wakeupRow } from './hostedWakeups';

/** Edits are matched to their tool calls once messages stop coming in for this long. */
const MATCH_AFTER_MS = 2_000;
const NOTIFICATION_CHARS = 100;

export interface HostedScreenDeps {
  sessionManager: Pick<SessionManager, 'updateProviderSessionData' | 'updateSessionTokenUsage'>;
  /** The prompt's row as a turn that runs here would write it. */
  promptRow(sessionId: string, row: HostedPromptRow): Promise<{ content: string; metadata: Record<string, unknown> }>;
  /** The runner has work of this session, or waits for an answer: calls to its provider go there. */
  active(sessionId: string): void;
  /** Puts what a slow start waits for into the transcript, until the returned function is called. */
  followStart(sessionId: string): () => void;
  /** Makes a port of the session's dev container reachable on this computer. */
  forwardPort(sessionId: string, port: number): Promise<unknown>;
  /** Calls one of the tools for the app's settings. Fails when that refuses. */
  changeSetting(sessionId: string, tool: string, args: Record<string, unknown>): Promise<void>;
  /** Queues a prompt of the session for another one. Nothing the second time for the same id. */
  promptSession(promptId: string, fromSessionId: string, prompt: { sessionId: string; text: string; messageKind: string }): Promise<void>;
  /** The last turn is over. */
  turnEnded(sessionId: string, workspacePath: string, end: TurnEnd): void;
}

type Payload = Record<string, unknown>;

function broadcast(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(channel, ...args);
}

export class HostedScreenOutput implements HostedScreen<HostedPromptRow> {
  /** Sessions with a turn -> stops its sign of life. */
  private readonly running = new Map<string, () => void>();
  /** Sessions whose turn has said nothing yet -> stops following their start. */
  private readonly starts = new Map<string, () => void>();
  /** Answers as far as they were written. */
  private readonly partial = new Map<string, string>();
  private readonly matching = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: HostedScreenDeps) {}

  async promptShown(sessionId: string, row: HostedPromptRow): Promise<void> {
    this.deps.active(sessionId);
    const { content, metadata } = await this.deps.promptRow(sessionId, row);
    await this.addRow(sessionId, { direction: 'input', content, metadata, providerMessageId: row.id, searchable: true });
  }

  async promptFailed(sessionId: string, message: string): Promise<void> {
    await this.addRow(sessionId, {
      direction: 'output',
      content: JSON.stringify({ type: 'error', error: message, source: 'runner', is_error: true, is_auth_error: false }),
      metadata: { isError: true, isAuthError: false, errorType: 'api_error' },
    });
  }

  async unreachable(sessionId: string, problem: string | null): Promise<void> {
    await this.addNotice(sessionId, `The runner of this session cannot be reached now${problem ? ` (${problem})` : ''}. Your message waits here and is sent as soon as the runner is back.`);
    broadcast('ai:queuedPromptsReceived', { sessionId, promptCount: 1 });
    broadcast('ai:streamResponse', { sessionId, content: '', isComplete: true });
  }

  /** The agent was told that it is done later, so the user hears of it when that fails. */
  async task(sessionId: string, task: DesktopTask, taskId: string): Promise<void> {
    try {
      if (task.do === 'port') await this.deps.forwardPort(sessionId, task.port);
      else if (task.do === 'setting') await this.deps.changeSetting(sessionId, task.tool, task.args);
      else if (task.do === 'prompt') await this.deps.promptSession(taskId, sessionId, task);
      else await this.notify(sessionId, task.title, task.body);
    } catch (error) {
      const what = {
        port: 'open a port of its dev container here', setting: 'change a setting of Nimbalyst', prompt: 'send a prompt to another session', notify: 'send you a notification',
      }[task.do];
      await this.addNotice(sessionId, `The agent wanted to ${what}, which failed: ${(error as Error).message}`);
    }
  }

  private async notify(sessionId: string, title: string, body: string): Promise<void> {
    const { workspacePath, title: sourceLabel } = await this.session(sessionId);
    await notificationService.showNotification({
      title: composeNotificationTitle(sourceLabel, title), body, kind: 'agent-complete', sessionId, workspacePath, sourceLabel, provider: 'agent',
    });
  }

  starting(sessionId: string): void {
    this.started(sessionId);
    this.starts.set(sessionId, this.deps.followStart(sessionId));
  }

  private started(sessionId: string): void {
    this.starts.get(sessionId)?.();
    this.starts.delete(sessionId);
  }

  async wakeup(sessionId: string, wakeup: Wakeup | null): Promise<void> {
    const { workspacePath, metadata } = await this.session(sessionId);
    const before = (metadata as Record<string, unknown> | undefined)?.[HOSTED_WAKEUP_METADATA_KEY] as Wakeup | null | undefined;
    await AISessionsRepository.updateMetadata(sessionId, { metadata: { [HOSTED_WAKEUP_METADATA_KEY]: wakeup } });
    if (wakeup) broadcast('wakeup:changed', wakeupRow(sessionId, workspacePath, wakeup));
    else if (before) broadcast('wakeup:changed', wakeupRow(sessionId, workspacePath, before, 'fired'));
  }

  async messages(sessionId: string, added: StampedMessage[]): Promise<void> {
    this.started(sessionId);
    publishStoredMessages(added.map(({ at, ...message }) => ({ ...message, sessionId, createdAt: new Date(at) })));
    await this.showRows(sessionId);
    this.partial.delete(sessionId);
    getSessionStateManager().markTurnAlive(sessionId);
    const { workspacePath } = await this.session(sessionId);
    const calls = added.flatMap(toolCalls);
    for (const { id, name, input } of calls) await sessionFileTracker.trackToolExecution(sessionId, workspacePath, name, input, undefined, id, null);
    if (calls.length > 0) this.matchEdits(sessionId);
  }

  async patched(sessionId: string, patch: SessionPatch): Promise<void> {
    const { providerSessionId, effortLevel, thinkingMode, ...fields } = patch;
    if (providerSessionId !== undefined) await this.deps.sessionManager.updateProviderSessionData(sessionId, providerSessionId ?? undefined);
    const metadata = { ...fields.metadata, ...(effortLevel ? { effortLevel } : {}), ...(thinkingMode ? { thinkingMode } : {}) };
    const update = { ...fields, ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
    if (Object.keys(update).length === 0) return;
    await AISessionsRepository.updateMetadata(sessionId, update as Parameters<typeof AISessionsRepository.updateMetadata>[1]);
    broadcast('sessions:session-updated', sessionId, { ...fields, ...metadata });
  }

  async used(sessionId: string, { usage, modelUsage, contextFillTokens, contextCompacted }: TurnUsage): Promise<void> {
    if (!modelUsage) return; // stopped or cut off: the save's logs say what it used
    const session = await this.session(sessionId);
    type Turn = Parameters<typeof accumulateClaudeCodeTurnUsage>[1];
    const contextWindow = resolveClaudeCodeParentContextWindow(session.model, modelUsage as Turn['modelUsage']) || session.tokenUsage?.contextWindow;
    const tokenUsage = accumulateClaudeCodeTurnUsage(session.tokenUsage, {
      usage: usage as Turn['usage'],
      modelUsage: modelUsage as Turn['modelUsage'],
      isFork: !!session.branchedFromSessionId,
      contextFillTokens,
      contextCompacted: contextCompacted === true,
      contextWindow,
    });
    await this.showUsage(sessionId, tokenUsage);
  }

  async status(sessionId: string, status: HostedStatus, end: TurnEnd | null): Promise<void> {
    const state = getSessionStateManager();
    if (status === 'idle') return this.rest(sessionId, end);
    this.deps.active(sessionId);
    if (!this.running.has(sessionId)) {
      const { workspacePath } = await this.session(sessionId);
      await state.startSession({ sessionId, workspacePath });
      this.running.set(sessionId, startTurnLivenessTicker({ sessionId, markAlive: (id) => state.markTurnAlive(id) }));
      void this.tellPhone(sessionId, { isExecuting: true });
    } else if (status === 'running') {
      await state.updateActivity({ sessionId, status: 'running', isStreaming: true });
    }
  }

  async asked(sessionId: string, { askId, kind, data }: Ask): Promise<void> {
    const { workspacePath, title } = await this.session(sessionId);
    const payload: Payload = { ...data, sessionId, workspacePath };
    if (kind === 'question') broadcast('ai:askUserQuestion', payload);
    else if (kind === 'plan') broadcast('ai:exitPlanModeConfirm', payload);
    else if (kind === 'permission') broadcast('ai:toolPermission', payload);
    else broadcast('ai:requestUserInput', { sessionId, promptId: askId, args: data });
    openPrompt(sessionId, askId, kind === 'permission' ? 'approval' : 'decision');
    await getSessionStateManager().updateActivity({ sessionId, status: 'waiting_for_input' });
    if (kind === 'permission') SoundNotificationService.getInstance().playPermissionSound(workspacePath);
    const blocking = kind === 'permission' ? 'permission' : kind === 'plan' ? 'plan_approval' : 'question';
    void notificationService.showBlockedNotification(sessionId, title, blocking, workspacePath);
  }

  async answered(sessionId: string, { askId, kind, data }: Ask, answer: AskAnswer | null): Promise<void> {
    const { workspacePath } = await this.session(sessionId);
    const payload: Payload = { ...data, sessionId, workspacePath };
    if (kind === 'question') {
      if (answer?.kind === 'question') broadcast('ai:askUserQuestionAnswered', { ...payload, answers: answer.answers });
      else broadcast('ai:askUserQuestionCancelled', payload);
    } else if (kind === 'permission') {
      const response = answer?.kind === 'permission' ? { decision: answer.decision, scope: answer.scope } : { decision: 'deny', scope: 'once' };
      broadcast('ai:toolPermissionResolved', { requestId: askId, sessionId, workspacePath, response, timestamp: Date.now() });
    } else if (kind === 'form') broadcast('ai:requestUserInputResolved', { sessionId, promptId: askId });
    resolvePrompt(sessionId, askId);
  }

  live(sessionId: string, update: LiveUpdate): void {
    switch (update.type) {
      case 'text': {
        const text = (this.partial.get(sessionId) ?? '').slice(0, update.from) + update.text;
        this.partial.set(sessionId, text);
        broadcast('ai:streamResponse', { sessionId, partial: text, isComplete: false });
        return;
      }
      case 'suggestion':
        broadcast('ai:promptSuggestion', { sessionId, suggestion: update.text });
        return;
      case 'retry':
        broadcast('ai:apiRetry', { sessionId, retry: update.retry });
        return;
      case 'context':
        void this.showContextFill(sessionId, update.contextFillTokens).catch((error: Error) => logger.main.warn(`[runner] session ${sessionId}: ${error.message}`));
    }
  }

  // ---------- the end of a turn ----------

  private async rest(sessionId: string, end: TurnEnd | null): Promise<void> {
    const state = getSessionStateManager();
    this.started(sessionId);
    this.running.get(sessionId)?.();
    this.running.delete(sessionId);
    this.partial.delete(sessionId);
    const { workspacePath, title } = await this.session(sessionId);
    const failed = end?.outcome === 'failed' || end?.outcome === 'usage_limit';
    if (failed) {
      broadcast('ai:error', { sessionId, message: end.error ?? 'Unknown error', isAuthError: end.isAuthError ?? false, isUsageLimit: end.outcome === 'usage_limit' });
    }
    broadcast('ai:streamResponse', { sessionId, content: '', isComplete: true, ...(failed ? { error: end.error } : {}) });

    if (end?.outcome === 'stopped') await state.interruptSession(sessionId);
    else {
      if (failed) await state.updateActivity({ sessionId, status: 'error' });
      await state.endSession(sessionId);
    }
    const sync = getSyncProvider();
    if (sync) void publishTurnNotExecuting(sync, sessionId);
    this.matchEdits(sessionId);
    if (!end) return;
    this.deps.turnEnded(sessionId, workspacePath, end);
    if (failed) {
      if (sync) void requestMobilePush(sessionId, title, 'Error occurred', { force: true, reason: 'agent_error' });
    } else if (end.outcome === 'completed') await this.announce(sessionId, workspacePath, title, end.summary ?? '');
  }

  private async announce(sessionId: string, workspacePath: string, title: string, summary: string): Promise<void> {
    SoundNotificationService.getInstance().playCompletionSound(workspacePath);
    const body = summary ? summary.slice(0, NOTIFICATION_CHARS) + (summary.length > NOTIFICATION_CHARS ? '...' : '') : 'Response complete';
    await notificationService.showNotification({
      title: composeNotificationTitle(title, 'Response Ready'), body, kind: 'agent-complete', sessionId, workspacePath, sourceLabel: title, provider: 'claude-code',
    });
    if (getSyncProvider() && isDesktopTrulyAway()) void requestMobilePush(sessionId, title, body, { reason: 'session_complete' });
  }

  // ---------- helpers ----------

  private async session(sessionId: string): Promise<SessionData & { workspacePath: string; title: string }> {
    const session = await AISessionsRepository.get(sessionId);
    if (!session?.workspacePath) throw new Error('the session is not on this computer any more');
    const metadata = session.metadata as { tokenUsage?: SessionData['tokenUsage'] } | undefined;
    return { ...session, workspacePath: session.workspacePath, title: session.title || 'AI Session', tokenUsage: session.tokenUsage ?? metadata?.tokenUsage };
  }

  private addNotice(sessionId: string, text: string): Promise<void> {
    return this.addRow(sessionId, { direction: 'output', content: JSON.stringify({ type: 'system', subtype: 'informational', level: 'notice', content: text }) });
  }

  private async addRow(
    sessionId: string,
    row: { direction: 'input' | 'output'; content: string; metadata?: Record<string, unknown>; providerMessageId?: string; searchable?: boolean },
  ): Promise<void> {
    await AgentMessagesRepository.create({ sessionId, source: 'claude-code', hidden: false, createdAt: new Date(), ...row });
    await this.showRows(sessionId);
  }

  private async showRows(sessionId: string): Promise<void> {
    await TranscriptMigrationRepository.getService().processNewMessages(sessionId, 'claude-code');
    broadcastMessageLogged(sessionId, (await this.session(sessionId)).workspacePath);
  }

  private async showUsage(sessionId: string, tokenUsage: NonNullable<SessionData['tokenUsage']>): Promise<void> {
    await this.deps.sessionManager.updateSessionTokenUsage(sessionId, tokenUsage);
    broadcast('ai:tokenUsageUpdated', { sessionId, tokenUsage });
    const sync = getSyncProvider();
    if (sync && tokenUsage.currentContext) void publishContextUsage(sync, sessionId, tokenUsage.currentContext);
  }

  private async showContextFill(sessionId: string, tokens: number): Promise<void> {
    const { tokenUsage } = await this.session(sessionId);
    const contextWindow = tokenUsage?.contextWindow;
    if (tokenUsage && contextWindow) await this.showUsage(sessionId, { ...tokenUsage, currentContext: { tokens, contextWindow } });
  }

  private matchEdits(sessionId: string): void {
    clearTimeout(this.matching.get(sessionId));
    this.matching.set(sessionId, setTimeout(() => {
      this.matching.delete(sessionId);
      toolCallMatcher.matchSession(sessionId)
        .then((count) => { if (count > 0) broadcast('session-files:updated', sessionId); })
        .catch((error: Error) => logger.main.error(`[runner] session ${sessionId}: its edits could not be matched: ${error.message}`));
    }, MATCH_AFTER_MS));
  }

  private async tellPhone(sessionId: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await getSyncProvider()?.pushChange(sessionId, { type: 'metadata_updated', metadata });
    } catch (error) {
      logger.main.warn(`[runner] session ${sessionId}: the phone was not told: ${(error as Error).message}`);
    }
  }
}

function toolCalls({ direction, content }: StampedMessage): Array<{ id: string; name: string; input: unknown }> {
  if (direction !== 'output' || !content.includes('"tool_use"')) return [];
  try {
    const { type, message } = JSON.parse(content) as { type?: string; message?: { content?: unknown } };
    if (type !== 'assistant' || !Array.isArray(message?.content)) return [];
    return message.content.filter((block) => block?.type === 'tool_use');
  } catch {
    return [];
  }
}
