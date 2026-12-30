// Nimbalyst's Claude provider, wired for the host: what it asks its surroundings for comes
// from the host's database, and its Claude runs in the session's VM. The desktop wires the
// same provider in packages/electron/src/main/index.ts.
import { setSessionStore, type SessionStore, type UpdateSessionMetadataPayload } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { matchesAllowPattern } from '@nimbalyst/runtime/ai/server/permissions/toolPermissionHelpers';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import type { RunnerExecution } from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import type { AgentMessage, CreateAgentMessageInput, SessionData } from '@nimbalyst/runtime/ai/server/types';
import { setHostEnvironment } from '@nimbalyst/runtime/host/hostEnvironment';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import type { LogEntry, SessionPatch } from '@nimbalyst/runner/protocol';

import { STAGING, type Attachments } from './attachments.ts';
import type { HostDb, SessionState } from './db.ts';
import type { Journal } from './journal.ts';
import type { Turns } from './turns.ts';

export class HostedProvider extends ClaudeCodeProvider {
  /** Every message so far is in the log. */
  flush(): Promise<void> {
    return this.flushPendingWrites();
  }
}

export interface ProviderSetup {
  db: HostDb;
  journal: Journal;
  attachments: Attachments;
  turns: Pick<Turns, 'isUntrue' | 'schedule'>;
  /** The host's own folder; the provider reads nothing from it. */
  dir: string;
  execution: (sessionId: string) => RunnerExecution;
}

/** The provider's surroundings are static, so once per process. */
export function setUpProvider(setup: ProviderSetup): void {
  const { db, journal, attachments, turns, dir, execution } = setup;
  // Without `agentConfiguration: 'explicit-only'`: CLAUDE.md, hooks, skills and plugins of the project count.
  setHostEnvironment({ isPackaged: () => false, getAppPath: () => dir });
  AgentMessagesRepository.setStore({
    create: async (message) => writeMessages(setup, [message]),
    createMany: async (messages) => writeMessages(setup, messages),
    list: async (sessionId, options) => visible(db.messages(sessionId, options?.limit, options?.offset), sessionId, options?.includeHidden),
    listTail: async (sessionId, limit, options) => visible(db.lastMessages(sessionId, limit), sessionId, options?.includeHidden),
  });
  setSessionStore(sessionStore(db, journal));

  ClaudeCodeProvider.setAttachmentStagingLoader(() => STAGING);
  // The turn's attachments are prepared by now.
  ClaudeCodeProvider.setRunnerExecutionLoader(async ({ sessionId }) => {
    await attachments.sendStaged(sessionId);
    return execution(sessionId);
  });
  ClaudeCodeProvider.setMCPConfigLoader(async () => ({}));
  ClaudeCodeProvider.setClaudeSettingsEnvLoader(async () => db.config().settingsEnv);
  ClaudeCodeProvider.setClaudeCodeSettingsLoader(async () => db.config().claudeCode);
  ClaudeCodeProvider.setPromptSuggestionsEnabledLoader(() => db.config().claudeCode.promptSuggestions);
  ClaudeCodeProvider.setScheduleWakeupHandler(async ({ sessionId, ...wish }) => turns.schedule(sessionId, wish));

  // The paths below are the desktop's path of the project, as the key of its settings.
  ClaudeCodeProvider.setTrustChecker((projectPath) => db.project(projectPath).trust);
  ClaudeCodeProvider.setClaudeSettingsPatternChecker(async (projectPath, pattern) =>
    db.project(projectPath).allowRules.some((rule) => matchesAllowPattern(pattern, rule)));
  ClaudeCodeProvider.setClaudeLocalAllowRuleChecker(async (projectPath, pattern) =>
    db.project(projectPath).localAllowRules.some((rule) => matchesAllowPattern(pattern, rule)));
  // The desktop that gave the answer saves the rule in the user's settings.
  ClaudeCodeProvider.setClaudeSettingsPatternSaver(async (projectPath, pattern) => {
    const project = db.project(projectPath);
    const add = (rules: string[]): string[] => [...new Set([...rules, pattern])];
    db.setProject({ ...project, allowRules: add(project.allowRules), localAllowRules: add(project.localAllowRules) });
  });
}

function writeMessages({ db, journal, attachments, turns }: ProviderSetup, messages: CreateAgentMessageInput[]): void {
  db.transaction(() => {
    for (const { sessionId, createdAt, ...input } of messages) {
      if (turns.isUntrue(sessionId, input.content)) continue;
      const turn = input.direction === 'input' ? db.session(sessionId)?.turn : undefined;
      // The first is the prompt itself; its id tells the desktop which row it may have shown already.
      const message = turn
        ? { ...attachments.shown(sessionId, input, turn.prompt.attachments), ...(turn.promptLogged ? {} : { providerMessageId: turn.prompt.promptId }) }
        : input;
      journal.write(sessionId, [{ kind: 'message', message }], (state) => {
        if (turn && state.turn) state.turn.promptLogged = true;
      }, createdAt ? new Date(createdAt).getTime() : undefined);
    }
  });
}

function visible(entries: LogEntry[], sessionId: string, includeHidden = true): AgentMessage[] {
  return entries.flatMap(({ seq, at, body }) => {
    if (body.kind !== 'message' || (body.message.hidden && !includeHidden)) return [];
    return [{ ...body.message, id: String(seq), sessionId, createdAt: new Date(at) } as unknown as AgentMessage];
  });
}

function sessionStore(db: HostDb, journal: Journal): SessionStore {
  const data = (state: SessionState): SessionData => ({
    id: state.sessionId,
    provider: 'claude-code',
    sessionType: 'session',
    model: state.model,
    mode: state.mode as SessionData['mode'],
    title: state.title,
    hasBeenNamed: state.hasBeenNamed,
    workspacePath: state.projectPath,
    metadata: state.metadata,
    providerSessionId: state.providerSessionId ?? undefined,
    messages: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionData);
  return {
    ensureReady: async () => {},
    create: async () => { throw new Error('the host makes its sessions itself'); },
    get: async (sessionId) => {
      const state = db.session(sessionId);
      return state ? data(state) : null;
    },
    updateMetadata: async (sessionId, update) => journal.write(sessionId, [{ kind: 'session', patch: patchOf(update) }]),
    list: async () => [],
    search: async () => [],
    delete: async () => {},
  };
}

function patchOf({ title, hasBeenNamed, model, mode, providerSessionId, metadata }: UpdateSessionMetadataPayload): SessionPatch {
  const patch: SessionPatch = { title, hasBeenNamed, model, mode, providerSessionId, metadata };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}
