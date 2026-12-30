import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, BrowserWindow, safeStorage } from 'electron';
import { ControlClient } from '@nimbalyst/runner/client';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import type {
  RunnerExecution,
  RunnerExecutionContext,
} from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import { database } from '../../database/PGLiteDatabaseWorker';
import { logger } from '../../utils/logger';
import { getAppSetting, getRecentItems, setAppSetting } from '../../utils/store';
import { getRawGitRemote } from '../../utils/gitUtils';
import { parseGitRemoteUrl } from '../GitStatusService';
import { ClaudeSettingsManager } from '../ClaudeSettingsManager';
import { resolveClaudeConfigDir } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import { claudeProjectKey } from './claudeConfig';
import { deleteSecretFile, readSecretFile, writeSecretFile } from '../../utils/fileUtils';
import { RunnerService, type PendingPurge, type RunnerSessionRecord } from './RunnerService';
import { tellRunnerQueueNews } from './runnerQueue';
import { RunnerSettingsStore } from './runnerSettings';
import { RunnerGit, execGit } from './runnerGit';
import { RunnerRepoNames } from './runnerRepoNames';
import { RunnerKitStore } from './runnerKitStore';
import { RunnerPorts } from './runnerPorts';
import { RunnerUsageGate, type RememberedUsageLimits } from './runnerUsageGate';
import { claudeUsageService } from '../ClaudeUsageService';
import { broadcastMessageLogged } from '../ai/claudeCliUserPromptLog';
import { countRunnerLogs } from '../ai/claudeUsageRecords';
import { connectDockerEngine, dockerEndpoints, type DockerEnginePort } from './local/dockerEngine';
import { LocalRunnerManager } from './local/localRunner';
import { LOCAL_RUNNER_SETTING, localRunnerOptions, type LocalRunnerSettingsStorePort } from './local/localRunnerSettings';

/** A project on a dead network mount must not hold up the names of the others. */
const REPO_ID_TIMEOUT_MS = 10_000;

const PENDING_PURGES_SETTING = 'runnerPendingPurges';
/** Usage limits runner turns hit, by token hash, until they reset (runnerUsageGate.ts). */
const USAGE_LIMITS_SETTING = 'runnerUsageLimits';

let settingsStore: RunnerSettingsStore | null = null;
let service: RunnerService | null = null;
let ports: RunnerPorts | null = null;
let repoNames: RunnerRepoNames | null = null;
let localRunner: LocalRunnerManager | null = null;
let engine: { connected: Promise<DockerEnginePort>; at: number } | null = null;

/** How long a found Docker engine is reused before it is looked up again (Docker restarted, context switched). */
const ENGINE_REUSE_MS = 30_000;

export const localRunnerSettingsStore: LocalRunnerSettingsStorePort = {
  get: () => getAppSetting<unknown>(LOCAL_RUNNER_SETTING),
  set: (value) => setAppSetting(LOCAL_RUNNER_SETTING, value),
};

function dockerEngine(): Promise<DockerEnginePort> {
  if (!engine || Date.now() - engine.at > ENGINE_REUSE_MS) {
    const connected = connectDockerEngine(dockerEndpoints({
      env: process.env,
      homedir: os.homedir(),
      platform: process.platform,
      readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
    }));
    engine = { connected, at: Date.now() };
    connected.catch(() => {
      if (engine?.connected === connected) engine = null;
    });
  }
  return engine.connected;
}

/** The local runner: containers on this machine's Docker engine (local/localRunner.ts). */
export function getLocalRunner(): LocalRunnerManager {
  if (!localRunner) {
    localRunner = new LocalRunnerManager({
      engine: dockerEngine,
      options: () => localRunnerOptions(localRunnerSettingsStore),
      log: runnerLog,
    });
  }
  return localRunner;
}

export const runnerLog = {
  info: (message: string) => logger.aiClaudeCode.info(message),
  warn: (message: string) => logger.aiClaudeCode.warn(message),
  error: (message: string) => logger.aiClaudeCode.error(message),
};

function secretsDir(): string {
  const dir = path.join(app.getPath('userData'), 'runner-secrets');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function runnerSessionRecord(sessionId: string): Promise<RunnerSessionRecord | null> {
  const session = await AISessionsRepository.get(sessionId);
  if (!session) return null;
  return {
    id: session.id,
    title: session.title,
    metadata: (session.metadata ?? null) as Record<string, unknown> | null,
    providerSessionId: session.providerSessionId ?? null,
    workspacePath: session.workspacePath ?? '',
    worktreePath: session.worktreePath ?? null,
    isArchived: session.isArchived ?? false,
  };
}

let sendPromptFn: ((sessionId: string, prompt: string) => Promise<void>) | null = null;

/** How this service queues a prompt for a session; AIService owns the queue and sets it. */
export function setRunnerSendPromptFn(fn: typeof sendPromptFn): void {
  sendPromptFn = fn;
}

// Lazy: app.getPath('userData') must not be read at import (MAIN_PROCESS_INIT.md).
export function getRunnerSettingsStore(): RunnerSettingsStore {
  if (!settingsStore) {
    settingsStore = new RunnerSettingsStore({
      getSetting: (key) => getAppSetting(key),
      setSetting: (key, value) => setAppSetting(key, value),
      readSecret: (key) => readSecretFile(secretsDir(), key, (data) =>
        safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(data) : data.toString('utf8')),
      writeSecret: (key, value) => {
        if (safeStorage.isEncryptionAvailable()) {
          writeSecretFile(secretsDir(), key, safeStorage.encryptString(value));
        } else {
          logger.main.warn('[runner] safeStorage not available - saving runner secret without encryption');
          writeSecretFile(secretsDir(), key, value);
        }
      },
      deleteSecret: (key) => deleteSecretFile(secretsDir(), key),
      readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
      homeDir: () => os.homedir(),
    });
  }
  return settingsStore;
}

export function getRunnerService(): RunnerService {
  if (!service) {
    const settings = getRunnerSettingsStore();
    let quitting = false;
    app.once('before-quit', () => { quitting = true; });
    const created = new RunnerService({
      settings,
      createClient: () => new ControlClient(),
      sessions: {
        get: runnerSessionRecord,
        mergeMetadata: async (sessionId, patch) => {
          await AISessionsRepository.updateMetadata(sessionId, { metadata: patch });
          // The runner chip reads runnerSync from the loaded session (sessionListListeners).
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.webContents.send('sessions:session-updated', sessionId, patch);
          }
        },
        storedMessageIds: async (sessionId) => {
          const { rows } = await database.query<{ provider_message_id: string }>(
            'SELECT provider_message_id FROM ai_agent_messages WHERE session_id = $1 AND provider_message_id IS NOT NULL',
            [sessionId],
          );
          return new Set(rows.map((row) => row.provider_message_id));
        },
        // Read every state poll: only the phase, never the whole metadata blob.
        phases: async (sessionIds) => {
          const { rows } = await database.query<{ id: string; phase: string | null }>(
            `SELECT id, metadata->>'phase' AS phase FROM ai_sessions WHERE id = ANY($1::text[])`,
            [sessionIds],
          );
          return new Map(rows.map((row) => [row.id, row.phase]));
        },
        countLogs: countRunnerLogs,
        // The shape of the CLI's own notices, which the transcript shows as a plain line.
        addNotice: async (sessionId, text) => {
          await AgentMessagesRepository.create({
            sessionId,
            source: 'claude-code',
            direction: 'output',
            content: JSON.stringify({ type: 'system', subtype: 'informational', level: 'notice', content: text }),
            hidden: false,
            createdAt: new Date(),
          });
          broadcastMessageLogged(sessionId, (await runnerSessionRecord(sessionId))?.workspacePath ?? '');
        },
        isRunning: (sessionId) => {
          const state = getSessionStateManager().getSessionState(sessionId);
          return !!state && (state.status === 'running' || state.isStreaming);
        },
        sendPrompt: async (sessionId, prompt) => {
          if (!sendPromptFn) throw new Error('the prompt queue is not ready yet');
          await sendPromptFn(sessionId, prompt);
        },
      },
      git: new RunnerGit(),
      kits: new RunnerKitStore(() => path.join(app.getPath('userData'), 'runner-kits')),
      pendingPurges: {
        load: () => {
          const value = getAppSetting<unknown>(PENDING_PURGES_SETTING);
          return Array.isArray(value)
            ? value.filter((v): v is PendingPurge => typeof v?.sessionId === 'string' && typeof v?.reason === 'string')
            : [];
        },
        save: (list) => setAppSetting(PENDING_PURGES_SETTING, list),
      },
      configDir: () => path.join(app.getPath('userData'), 'runner-config'),
      tempDir: () => path.join(app.getPath('temp'), 'nimbalyst-runner'),
      logsDir: () => path.join(resolveClaudeConfigDir(process.env), 'projects'),
      claudeSettingsEnv: async () => ClaudeSettingsManager.getInstance().getUserLevelEnv(),
      claudeConfig: async (session) => {
        const configDir = resolveClaudeConfigDir(process.env);
        // The CLI keys a project's auto-memory by the project path, worktree sessions included.
        const memoryDir = path.join(configDir, 'projects', claudeProjectKey(session.workspacePath), 'memory');
        const plugins = (await ClaudeCodeDeps.extensionPluginsLoader?.(session.workspacePath)) ?? [];
        return { configDir, memoryDir, pluginDirs: plugins.map((plugin) => plugin.path) };
      },
      log: runnerLog,
      usageGate: new RunnerUsageGate({
        fetchUsage: (token) => claudeUsageService.fetchUsageForToken(token),
        log: runnerLog,
        store: {
          load: () => getAppSetting<RememberedUsageLimits>(USAGE_LIMITS_SETTING) ?? {},
          save: (limits) => setAppSetting(USAGE_LIMITS_SETTING, limits),
        },
      }),
      local: getLocalRunner(),
      onQueueNews: tellRunnerQueueNews,
      isQuitting: () => quitting,
    });
    // New URL or token: reconnect on next use.
    settings.onChange(() => { void created.resetConnection('remote').then(() => created.refreshState()); });
    service = created;
  }
  return service;
}

/** Names for the repo ids runners report, from the projects opened on this computer. */
export function getRunnerRepoNames(): RunnerRepoNames {
  if (!repoNames) {
    const git = new RunnerGit((cwd, args) => execGit(cwd, args, { timeoutMs: REPO_ID_TIMEOUT_MS }));
    repoNames = new RunnerRepoNames({
      projects: () => getRecentItems('workspaces').map((item) => item.path),
      repoId: (projectPath) => git.repoId(projectPath),
      remoteName: async (projectPath) => parseGitRemoteUrl((await getRawGitRemote(projectPath)) ?? '')?.remote ?? null,
    });
  }
  return repoNames;
}

/** Titles of these sessions, archived ones too; a session that is not on this computer is left out. */
export async function getRunnerSessionTitles(sessionIds: string[]): Promise<Record<string, string>> {
  const { rows } = await database.query<{ id: string; title: string | null }>(
    'SELECT id, title FROM ai_sessions WHERE id = ANY($1::text[])',
    [sessionIds],
  );
  return Object.fromEntries(rows.map((row) => [row.id, row.title ?? '']));
}

/** Port forwards for runner sessions. They end when a session is archived or deleted, and when the runner settings change. */
export function getRunnerPorts(): RunnerPorts {
  if (!ports) {
    const runnerService = getRunnerService();
    const created = new RunnerPorts({
      client: (runnerId) => runnerService.connectedClient(runnerId),
      sessions: { get: runnerSessionRecord },
      log: runnerLog,
    });
    runnerService.onPurge((sessionId) => created.closeSession(sessionId));
    getRunnerSettingsStore().onChange(() => created.closeAll());
    ports = created;
  }
  return ports;
}

/** For `ClaudeCodeProvider.setRunnerExecutionLoader`. Null (local) unless the session's metadata names a runner. */
export function runnerExecutionLoader(ctx: RunnerExecutionContext): Promise<RunnerExecution | null> {
  return getRunnerService().resolve(ctx);
}
