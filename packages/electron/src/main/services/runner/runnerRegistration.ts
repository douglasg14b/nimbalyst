import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, BrowserWindow, safeStorage } from 'electron';
import { ControlClient } from '@nimbalyst/runner/client';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type {
  RunnerExecution,
  RunnerExecutionContext,
} from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import { logger } from '../../utils/logger';
import { getAppSetting, setAppSetting } from '../../utils/store';
import { ClaudeSettingsManager } from '../ClaudeSettingsManager';
import { resolveClaudeConfigDir } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import { claudeProjectKey } from './claudeConfig';
import { deleteSecretFile, readSecretFile, writeSecretFile } from '../../utils/fileUtils';
import { RunnerService, type PendingPurge } from './RunnerService';
import { RunnerSettingsStore } from './runnerSettings';
import { RunnerGit } from './runnerGit';
import { RunnerKitStore } from './runnerKitStore';

const PENDING_PURGES_SETTING = 'runnerPendingPurges';

let settingsStore: RunnerSettingsStore | null = null;
let service: RunnerService | null = null;

function secretsDir(): string {
  const dir = path.join(app.getPath('userData'), 'runner-secrets');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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
    const created = new RunnerService({
      settings,
      createClient: () => new ControlClient(),
      sessions: {
        get: async (sessionId) => {
          const session = await AISessionsRepository.get(sessionId);
          if (!session) return null;
          return {
            id: session.id,
            title: session.title,
            metadata: (session.metadata ?? null) as Record<string, unknown> | null,
            providerSessionId: session.providerSessionId ?? null,
            workspacePath: session.workspacePath ?? '',
            worktreePath: session.worktreePath ?? null,
          };
        },
        mergeMetadata: async (sessionId, patch) => {
          await AISessionsRepository.updateMetadata(sessionId, { metadata: patch });
          // The runner chip reads runnerSync from the loaded session (sessionListListeners).
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.webContents.send('sessions:session-updated', sessionId, patch);
          }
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
      tempDir: () => path.join(app.getPath('temp'), 'nimbalyst-runner'),
      claudeSettingsEnv: async () => ClaudeSettingsManager.getInstance().getUserLevelEnv(),
      claudeConfig: async (session) => {
        const configDir = resolveClaudeConfigDir(process.env);
        // The CLI keys a project's auto-memory by the project path, worktree sessions included.
        const memoryDir = path.join(configDir, 'projects', claudeProjectKey(session.workspacePath), 'memory');
        const plugins = (await ClaudeCodeDeps.extensionPluginsLoader?.(session.workspacePath)) ?? [];
        return { configDir, memoryDir, pluginDirs: plugins.map((plugin) => plugin.path) };
      },
      log: {
        info: (message) => logger.aiClaudeCode.info(message),
        warn: (message) => logger.aiClaudeCode.warn(message),
        error: (message) => logger.aiClaudeCode.error(message),
      },
    });
    // New URL or token: reconnect on next use.
    settings.onChange(() => { void created.resetConnection().then(() => created.refreshState()); });
    service = created;
  }
  return service;
}

/** For `ClaudeCodeProvider.setRunnerExecutionLoader`. Null (local) unless the session's metadata names a runner. */
export function runnerExecutionLoader(ctx: RunnerExecutionContext): Promise<RunnerExecution | null> {
  return getRunnerService().resolve(ctx);
}
