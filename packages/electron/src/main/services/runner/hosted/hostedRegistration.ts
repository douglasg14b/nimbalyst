/**
 * Runner sessions that their runner's turn host drives, put together from the parts of
 * this app. AIService sets it up, sends it the prompts of these sessions, and gives it what
 * belongs to AIService itself.
 */
import * as path from 'path';
import { app } from 'electron';
import type { ControlClient } from '@nimbalyst/runner/client';
import type { AppTool, Ask, AskAnswer, HostConfig, HostMethods, ProjectConfig, SessionPatch } from '@nimbalyst/runner/protocol';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import type { SessionManager } from '@nimbalyst/runtime/ai/server/SessionManager';
import { RUNNER_START_REMINDER_KIND } from '@nimbalyst/runtime/ai/server/transcript/types';
import type { DocumentContext, SessionData } from '@nimbalyst/runtime/ai/server/types';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type { UpdateSessionMetadataPayload } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { database } from '../../../database/PGLiteDatabaseWorker';
import { logger } from '../../../utils/logger';
import { dispatchSettingsTool, settingsToolSchemas } from '../../../mcp/settingsServer';
import { getAppSetting, getClaudeCodeSettings, isSettingsAgentToolsDisabled, setAppSetting } from '../../../utils/store';
import { broadcastMessageLogged } from '../../ai/claudeCliUserPromptLog';
import { ClaudeSettingsManager } from '../../ClaudeSettingsManager';
import { getPermissionService } from '../../PermissionService';
import { onSessionMetadataWritten } from '../../PGLiteSessionStore';
import { getQueuedPromptsStore } from '../../RepositoryManager';
import { SettingsControlService } from '../../SettingsControlService';
import { getSettingsService } from '../../SettingsService';
import { decryptMobileAttachments } from '../../SyncManager';
import { forwardsSettingsEnv } from '../claudeConfig/settings';
import { RUNNER_HOSTED_METADATA_KEY, RUNNER_METADATA_KEY, becomesHosted, readHostingRunner, readRunnerIdFromMetadata } from '../runnerMetadata';
import { getRunnerPorts, getRunnerService, getRunnerSettingsStore, runnerLog } from '../runnerRegistration';
import { hostedSessions, setHostedSessions } from './hostedAccess';
import { HostedLogStore } from './hostedLogStore';
import { HostedPrompts, promptBetweenSessions, type HostedPromptRow } from './hostedPrompts';
import { HostedScreenOutput } from './hostedScreen';
import type { SessionChange } from './HostedSession';
import { HostedSessions } from './HostedSessions';
import { hostedStandIns } from './HostedTurnProvider';
import { createMadeSession } from './madeSessions';
import { ruleOf } from './permissionRules';
import { remoteMcpServers } from './remoteMcpServers';
import { commandStore } from './savedCommands';

/** Session metadata that the runner has a use for. */
const SHARED_METADATA = ['phase', 'tags', 'claudeInstructionPreferences'];
/** Settings tools whose use is their answer. */
const READING_SETTINGS_TOOLS = ['settings_get_overview', 'extensions_list'];
/** The session's own fields that the runner has too. */
const SHARED_FIELDS = ['title', 'hasBeenNamed', 'model', 'mode'];
const COMMANDS_SETTING = 'runnerUnconfirmedCommands';

export interface HostedApp {
  sessionManager: SessionManager;
  /** Model, effort and thinking of the session's next turn, as they are now. */
  turnSettings(session: SessionData): Promise<{ model: string } & Pick<SessionPatch, 'effortLevel' | 'thinkingMode'>>;
  documentContext(session: SessionData, context: Record<string, unknown> | undefined): DocumentContext;
  /** The prompt left the list of waiting ones. */
  onPromptTaken(sessionId: string, promptId: string): void;
  publishQueue(sessionId: string): Promise<void>;
  /** Queues a prompt for any session, which starts with it when it is free. */
  queuePrompt(session: SessionData, promptId: string, text: string, context: Record<string, unknown>): Promise<void>;
  /** The session rests, with nothing waiting. */
  onSettled(sessionId: string, failed: boolean): void;
}

/** At the app's start, once what the last run left behind is put right. The runners may be far away: nothing waits for them. */
export function startHostedSessions(): void {
  hostedSessions()?.start().catch((error: Error) => runnerLog.error(`[runner] the sessions that runners drive could not be followed: ${error.message}`));
}

/** The project whose settings and rules count for the session. */
function projectPathOf(session: SessionData): string {
  return session.worktreeProjectPath || session.worktreePath || session.workspacePath || '';
}

async function sessionOf(sessionId: string): Promise<SessionData> {
  const session = await AISessionsRepository.get(sessionId);
  if (!session) throw new Error(`Session ${sessionId} is not on this computer.`);
  return session;
}

async function hostConfig(): Promise<HostConfig> {
  const { claudeToken, githubToken } = getRunnerSettingsStore().get();
  const env = await ClaudeSettingsManager.getInstance().getUserLevelEnv();
  const { projectCommandsEnabled, userCommandsEnabled } = getClaudeCodeSettings();
  return {
    claudeToken: claudeToken || null,
    githubToken,
    settingsEnv: Object.fromEntries(Object.entries(env).filter(([name]) => forwardsSettingsEnv(name))),
    claudeCode: { projectCommandsEnabled, userCommandsEnabled, promptSuggestions: ClaudeCodeDeps.promptSuggestionsEnabledLoader?.() ?? false },
    resumeAfterUsageLimit: resumesAfterUsageLimit(),
    toolGroups: getRunnerSettingsStore().toolGroups(),
    childSessions: {
      concurrent: getSettingsService().get('agent.maxConcurrentChildSessions'),
      lifetime: getSettingsService().get('agent.maxLifetimeChildSessions'),
      reports: getSettingsService().get('ai.childReportingMode') === 'automatic',
    },
    app: appSettings(),
  };
}

/** What agents may see of the app's settings, and the tools that change them. */
function appSettings(): HostConfig['app'] {
  // Who is signed in is nothing an agent on a runner needs.
  const { stytch: _, ...overview } = SettingsControlService.getInstance().getOverview(undefined);
  if (isSettingsAgentToolsDisabled()) return { overview, tools: [] };
  const tools = (settingsToolSchemas as unknown as AppTool[]).filter(({ name, inputSchema }) =>
    // The projects on this computer are not the session's to open or to change.
    !READING_SETTINGS_TOOLS.includes(name) && !['workspacePath', 'targetPath'].some((key) => key in (inputSchema.properties as object)));
  return { overview, tools };
}

function resumesAfterUsageLimit(): boolean {
  return getSettingsService().get('ai.usageLimitAutoResumeEnabled');
}

async function projectConfig(projectPath: string, cliEnv?: Record<string, string>): Promise<ProjectConfig> {
  const settings = ClaudeSettingsManager.getInstance();
  const { permissions } = await settings.getEffectiveSettings(projectPath);
  const trust = getPermissionService();
  const mode = trust.getPermissionMode(projectPath);
  return {
    projectPath,
    trust: { trusted: mode !== null, mode, allowAllUsesClassifier: trust.getAllowAllUsesClassifier(projectPath) },
    allowRules: permissions.allow,
    localAllowRules: (await settings.getLocalPatterns(projectPath))?.allow ?? [],
    cliEnv: cliEnv ?? await getRunnerService().cliEnv(projectPath),
    mcpServers: await mcpServersOf(projectPath),
  };
}

/** A failure leaves them out: what the user decided about permissions must reach the runner all the same. */
async function mcpServersOf(projectPath: string): Promise<ProjectConfig['mcpServers']> {
  try {
    return remoteMcpServers(await ClaudeCodeDeps.mcpConfigLoader?.(projectPath) ?? {});
  } catch (error) {
    runnerLog.warn(`[runner] the MCP servers of ${projectPath} could not be read for its runner: ${(error as Error).message}`);
    return {};
  }
}

/** The runner keeps an "always" for its session's turns; it is a rule of the project here too. */
function saveRule(sessionId: string, ask: Ask, answer: AskAnswer): void {
  const saved = ruleOf(ask, answer);
  if (saved) ClaudeCodeDeps.claudeSettingsPatternSaver?.(saved.projectPath, saved.rule).catch((error: Error) =>
    runnerLog.error(`[runner] session ${sessionId}: the rule ${saved.rule} was not saved: ${error.message}`));
}

async function configuration(sessionIds: string[]): Promise<HostMethods['configure']['params']> {
  const paths = new Set<string>();
  for (const id of sessionIds) {
    const session = await AISessionsRepository.get(id);
    if (session) paths.add(projectPathOf(session));
  }
  const projects = await Promise.all([...paths].map((projectPath) => projectConfig(projectPath).catch((error: Error) => {
    runnerLog.warn(`[runner] the settings of ${projectPath} could not be read for its runner, which goes on with the ones it has: ${error.message}`);
    return null;
  })));
  return { config: await hostConfig(), projects: projects.filter((project) => project !== null) };
}

export function setUpHostedSessions(host: HostedApp): void {
  const prompts = new HostedPrompts({
    store: getQueuedPromptsStore,
    onTaken: host.onPromptTaken,
    onQueue: host.publishQueue,
    session: (sessionId) => AISessionsRepository.get(sessionId),
    documentContext: host.documentContext,
    decrypt: (attachments, session) => decryptMobileAttachments(attachments as Parameters<typeof decryptMobileAttachments>[0], session.workspacePath ?? '', session.id),
    upload: async (sessionId, file) => {
      const runnerId = readHostingRunner((await sessionOf(sessionId)).metadata)!;
      return getRunnerService().uploadFile({ client: await getRunnerService().connectedClient(runnerId), runnerId, sessionId }, file);
    },
    tempDir: () => path.join(app.getPath('temp'), 'nimbalyst-runner'),
  });

  const screen = new HostedScreenOutput({
    sessionManager: host.sessionManager,
    promptRow: (sessionId, row) => prompts.transcriptRow(sessionId, row),
    followStart: (sessionId) => {
      const runnerId = sessions.get(sessionId)?.runnerId;
      return runnerId ? getRunnerService().followStart(sessionId, runnerId, (text) => void addProgress(sessionId, text)) : () => {};
    },
    forwardPort: (sessionId, port) => getRunnerPorts().forward(sessionId, port),
    changeSetting: async (sessionId, tool, args) => {
      if (!appSettings().tools.some(({ name }) => name === tool)) throw new Error(`agents cannot use ${tool}`);
      const { content, isError } = await dispatchSettingsTool(tool, args, sessionId, undefined);
      if (isError) throw new Error(content.map(({ text }) => text).join('\n'));
    },
    promptSession: (promptId, fromSessionId, prompt) => promptBetweenSessions(promptId, fromSessionId, prompt, {
      isQueued: async (id) => await getQueuedPromptsStore().get(id) !== null,
      session: (id) => AISessionsRepository.get(id),
      queue: host.queuePrompt,
    }),
    turnEnded: (sessionId, _workspacePath, end) => {
      const runnerId = sessions.get(sessionId)?.runnerId;
      if (runnerId) {
        const limit = end.limitType ? { limitType: end.limitType, resetsAtMs: end.resetsAtMs ?? null } : undefined;
        getRunnerService().hostedTurnEnded(sessionId, runnerId, limit).catch((error: Error) =>
          runnerLog.warn(`[runner] session ${sessionId}: its save is fetched later: ${error.message}`));
      }
      host.onSettled(sessionId, end.outcome === 'failed' || end.outcome === 'usage_limit');
    },
  });

  const sessions = new HostedSessions<HostedPromptRow>({
    connect: async (runnerId) => await getRunnerService().connectedClient(runnerId) as ControlClient,
    adopt: async (sessionId) => {
      const session = await AISessionsRepository.get(sessionId);
      if (!session || session.isArchived) return null;
      if (becomesHosted(session)) {
        const metadata = { [RUNNER_HOSTED_METADATA_KEY]: true };
        await AISessionsRepository.updateMetadata(sessionId, { metadata });
        return readHostingRunner({ ...session.metadata, ...metadata }) ?? null;
      }
      return readHostingRunner(session.metadata) ?? null;
    },
    create: async (sessionId, runnerId, made) => !getRunnerService().isPurgePending(sessionId) && createMadeSession(sessionId, runnerId, made),
    all: async () => {
      const { rows } = await database.query<{ id: string; metadata: unknown }>(
        `SELECT id, metadata FROM ai_sessions WHERE metadata->>'${RUNNER_HOSTED_METADATA_KEY}' IS NOT NULL AND is_archived = $1`, [false],
      );
      return rows.flatMap(({ id, metadata }) => {
        const runnerId = readHostingRunner(typeof metadata === 'string' ? JSON.parse(metadata) : metadata);
        return runnerId ? [{ sessionId: id, runnerId }] : [];
      });
    },
    configuration,
    prepare: async (sessionId, signal, configure) => {
      const session = await sessionOf(sessionId);
      const { cwd, plugins, notices, cliEnv } = await getRunnerService().prepareHosted({
        sessionId,
        workspacePath: session.workspacePath ?? '',
        resumesConversation: !!(session.providerSessionId || session.branchedFromProviderSessionId),
        signal,
        onProgress: (text) => {
          if (!signal.aborted) void addProgress(sessionId, text);
        },
      }, { waitsForLimit: resumesAfterUsageLimit() });
      signal.throwIfAborted();
      await configure({ config: await hostConfig(), projects: [await projectConfig(projectPathOf(session), cliEnv)] });
      return { cwd, plugins, notices };
    },
    describe: async (sessionId) => {
      const session = await sessionOf(sessionId);
      const metadata = (session.metadata ?? {}) as Record<string, unknown>;
      return {
        sessionId,
        projectPath: projectPathOf(session),
        title: session.title ?? '',
        hasBeenNamed: session.hasBeenNamed ?? false,
        mode: session.mode ?? 'agent',
        ...await host.turnSettings(session),
        providerSessionId: session.providerSessionId ?? null,
        metadata: Object.fromEntries(SHARED_METADATA.filter((key) => metadata[key] !== undefined).map((key) => [key, metadata[key]])),
      };
    },
    compose: (sessionId, row) => prompts.compose(sessionId, row),
    outbox: prompts,
    commands: commandStore(() => getAppSetting<unknown>(COMMANDS_SETTING), (value) => setAppSetting(COMMANDS_SETTING, value)),
    onAnswer: saveRule,
    screen,
    onLive: (sessionId, live) => screen.live(sessionId, live),
    store: new HostedLogStore(database),
    log: runnerLog,
  });

  setHostedSessions(sessions);
  ProviderFactory.standIn = hostedStandIns((sessionId) => sessions.get(sessionId));

  onSessionMetadataWritten((sessionId, update) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    // The user can still move a session whose first turn never began.
    if (update.metadata && RUNNER_METADATA_KEY in update.metadata && readRunnerIdFromMetadata(update.metadata) !== session.runnerId) sessions.forget(sessionId);
    else if (concernsRunner(update)) sessions.changed(sessionId, update as SessionChange);
  });
  getRunnerService().onPurge((sessionId, deleted) => deleted ? sessions.forget(sessionId) : sessions.finish(sessionId));
  app.once('will-quit', () => sessions.close()); // not before-quit: the user can still cancel then
}

function concernsRunner(update: UpdateSessionMetadataPayload): boolean {
  return SHARED_FIELDS.some((field) => field in update)
    || [...SHARED_METADATA, 'effortLevel', 'thinkingMode'].some((key) => key in (update.metadata ?? {}));
}

/** A line about a slow start, of the kind the transcript replaces with the next one. */
async function addProgress(sessionId: string, text: string): Promise<void> {
  try {
    const { workspacePath = '' } = await sessionOf(sessionId);
    await AgentMessagesRepository.create({
      sessionId, source: 'claude-code', direction: 'output', hidden: false, createdAt: new Date(),
      content: JSON.stringify({ type: 'system', subtype: 'informational', level: 'notice', content: text }),
      metadata: { reminderKind: RUNNER_START_REMINDER_KIND },
    });
    broadcastMessageLogged(sessionId, workspacePath);
  } catch (error) {
    logger.main.warn(`[runner] session ${sessionId}: a line about its start was not written: ${(error as Error).message}`);
  }
}
