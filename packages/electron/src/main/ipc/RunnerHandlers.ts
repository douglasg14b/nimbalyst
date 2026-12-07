/**
 * IPC for Settings > Runners and the runner indicators.
 *
 * - `runner:get-settings` / `runner:save-settings`: control server URL and the
 *   two tokens. Tokens go in, never out: the renderer only sees `has*Token`.
 * - `runner:get-state`: runners and sessions from the control server.
 * - `runner:get-events`: the control server's recent events.
 * - `runner:prepare { workspacePath, runnerId }`: a runner was picked for a new
 *   session; prebuild the project's environment there. Answers a status, never
 *   an error, for a non-git project or an unreachable runner.
 * - `runner:state` (main -> renderer): pushed on every refresh; polled every
 *   30 s while a control server is configured.
 * - the agents' `list_runners` tool (nimbalyst-host), and the runner and
 *   GitHub token checks behind a runner child's spawn warnings.
 */

import { BrowserWindow } from 'electron';
import { safeHandle } from '../utils/ipcRegistry';
import { getRunnerService, getRunnerSettingsStore } from '../services/runner/runnerRegistration';
import type { RunnerSettingsUpdate } from '../services/runner/runnerSettings';
import { describeRunnersForAgent } from '../services/runner/runnerMetadata';
import { setListRunnersFn } from '../mcp/metaAgentServer';
import { setRunnerSpawnStatusProvider } from '../services/runner/runnerChildStart';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

const STATE_POLL_MS = 30_000;
const PURGE_RETRY_DELAY_MS = 10_000;

let registered = false;

function errorText(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

export function registerRunnerHandlers(): void {
  if (registered) return;
  registered = true;

  safeHandle('runner:get-settings', () => getRunnerSettingsStore().view());

  safeHandle('runner:save-settings', (_event, update: RunnerSettingsUpdate) => {
    if (!update || typeof update !== 'object') throw new Error('runner:save-settings requires an update object');
    try {
      return { success: true, settings: getRunnerSettingsStore().update(update) };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  safeHandle('runner:get-state', () => getRunnerService().refreshState());

  safeHandle('runner:get-events', async (_event, params?: { sessionId?: string; limit?: number }) => {
    try {
      const events = await getRunnerService().getEvents({
        ...(params?.sessionId ? { sessionId: params.sessionId } : {}),
        limit: Math.min(Math.max(params?.limit ?? 50, 1), 500),
      });
      return { success: true, events };
    } catch (error) {
      return { success: false, error: errorText(error), events: [] };
    }
  });

  safeHandle('runner:prepare', (_event, params: { workspacePath?: string; runnerId?: string }) => {
    if (!params?.workspacePath) throw new Error('runner:prepare requires workspacePath');
    if (!params.runnerId) throw new Error('runner:prepare requires runnerId');
    return getRunnerService().prepareEnvironment(params.workspacePath, params.runnerId);
  });

  const service = getRunnerService();
  setListRunnersFn(async (callerSessionId) => {
    const [state, caller] = await Promise.all([service.refreshState(), AISessionsRepository.get(callerSessionId)]);
    return JSON.stringify(describeRunnersForAgent(state, caller?.metadata ?? null), null, 2);
  });
  setRunnerSpawnStatusProvider(async () => {
    const githubTokenSaved = getRunnerSettingsStore().view().githubTokenSource !== null;
    const state = await service.refreshState();
    return {
      githubTokenSaved,
      runners: state.configured ? state.runners.map((r) => ({ runnerId: r.runnerId, online: r.online })) : null,
      ...(state.error ? { error: state.error } : {}),
    };
  });
  service.onState((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('runner:state', state);
    }
  });

  const poll = setInterval(() => {
    if (getRunnerSettingsStore().isConfigured()) void service.refreshState();
  }, STATE_POLL_MS);
  poll.unref?.();

  // Purges that failed last run (control server down while archiving).
  const retry = setTimeout(() => {
    if (getRunnerSettingsStore().isConfigured()) void service.retryPendingPurges();
  }, PURGE_RETRY_DELAY_MS);
  retry.unref?.();
}
