/**
 * IPC for Settings > Runners and the runner indicators.
 *
 * - `runner:get-settings` / `runner:save-settings`: control server URL and the
 *   two tokens. Tokens go in, never out: the renderer only sees `has*Token`.
 * - `runner:set-tool-group { id, enabled }`: a group of Nimbalyst's tools for
 *   new runner sessions. Answers the settings.
 * - `runner:get-state`: runners and sessions from every control server set up
 *   (the remote one and the local runner's).
 * - `runner:repo-names { repoIds }`: names for the repo ids in that state, from
 *   the projects opened on this computer; ids it does not know are left out.
 * - `runner:session-titles { sessionIds }`: titles of the sessions in that state;
 *   one that is not on this computer is left out.
 * - `runner:session:save`, `:free`, `:delete`, `:usage`, each `{ runnerId,
 *   sessionId }`: the actions of Settings > Runners on one session, and its
 *   largest folders (`usage` null: never read).
 * - `runner:update { runnerId, force? }`: start the runner's updater. How it
 *   went is in the state (`update` of the runner).
 * - `runner:get-events`: the control servers' recent events.
 * - `runner:get-memory { runnerId, sessionId? }`: what the session VMs did with
 *   memory, per repo and per VM run (`memory` null: not recorded there).
 * - the local runner (local/localRunner.ts): `runner:local:get-status`,
 *   `runner:local:get-settings` / `runner:local:save-settings`,
 *   `runner:local:setup`, `:start`, `:stop`, `:remove { deleteData, force? }`,
 *   `runner:local:logs { which, tail? }`, and `runner:local-status` (main ->
 *   renderer) on every change, progress included.
 * - `runner:prepare { workspacePath, runnerId }`: a runner was picked for a new
 *   session; prebuild the project's environment there. Answers a status, never
 *   an error, for a non-git project or an unreachable runner.
 * - `runner:state` (main -> renderer): pushed on every refresh; polled every 30 s.
 * - the agents' `list_runners` tool (nimbalyst-host), the runner check behind
 *   a runner child's spawn warnings, and the GitHub token check that refuses
 *   a runner child.
 * - port forwards (runnerPorts.ts): `runner:ports:list { sessionId }` (ports
 *   listening in the session's dev container), `runner:ports:forward
 *   { sessionId, port, open? }`, `runner:ports:stop { sessionId, port }`,
 *   `runner:ports:get-forwards`, and `runner:ports` (main -> renderer) on every
 *   change; plus the agents' `forward_port` tool (nimbalyst-host).
 */

import { BrowserWindow } from 'electron';
import { safeHandle } from '../utils/ipcRegistry';
import { getLocalRunner, getRunnerPorts, getRunnerRepoNames, getRunnerService, getRunnerSessionTitles, getRunnerSettingsStore, localRunnerSettingsStore } from '../services/runner/runnerRegistration';
import { localRunnerSettingsView, updateLocalRunnerSettings, type LocalRunnerSettingsUpdate } from '../services/runner/local/localRunnerSettings';
import { logger } from '../utils/logger';
import type { RunnerSettingsUpdate } from '../services/runner/runnerSettings';
import { LOCAL_RUNNER_ID, describeRunnersForAgent } from '../services/runner/runnerMetadata';
import { setForwardPortFn, setListRunnersFn } from '../mcp/metaAgentServer';
import { systemShell } from '../utils/systemShell';
import { setRunnerGithubTokenCheck, setRunnerLastTurnCheck, setRunnerSpawnStatusProvider } from '../services/runner/runnerChildStart';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

const STATE_POLL_MS = 30_000;
/** After the app's start, which this must not slow down. */
const CATCH_UP_DELAY_MS = 10_000;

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

  safeHandle('runner:set-tool-group', (_event, params: { id?: string; enabled?: boolean }) => {
    if (!params?.id) throw new Error('runner:set-tool-group requires id');
    if (typeof params.enabled !== 'boolean') throw new Error('runner:set-tool-group requires enabled');
    return getRunnerSettingsStore().setToolGroup(params.id, params.enabled);
  });

  safeHandle('runner:get-state',() => getRunnerService().refreshState());

  safeHandle('runner:repo-names', (_event, params: { repoIds?: string[] }) => {
    if (!Array.isArray(params?.repoIds)) throw new Error('runner:repo-names requires repoIds');
    return getRunnerRepoNames().resolve(params.repoIds);
  });

  safeHandle('runner:session-titles', (_event, params: { sessionIds?: string[] }) => {
    if (!Array.isArray(params?.sessionIds)) throw new Error('runner:session-titles requires sessionIds');
    return getRunnerSessionTitles(params.sessionIds);
  });

  // ---- One session on a runner, from Settings > Runners

  const onSession = (channel: string, action: (runnerId: string, sessionId: string) => Promise<object | void>) => {
    safeHandle(channel, async (_event, params: { runnerId?: string; sessionId?: string }) => {
      if (!params?.runnerId) throw new Error(`${channel} requires runnerId`);
      if (!params.sessionId) throw new Error(`${channel} requires sessionId`);
      try {
        return { success: true, ...(await action(params.runnerId, params.sessionId)) };
      } catch (error) {
        logger.aiClaudeCode.warn(`[runner] ${channel} for session ${params.sessionId} on runner ${params.runnerId} failed: ${errorText(error)}`);
        return { success: false, error: errorText(error) };
      }
    });
  };
  onSession('runner:session:save', (runnerId, sessionId) => getRunnerService().saveOnRunner(runnerId, sessionId));
  onSession('runner:session:free', (runnerId, sessionId) => getRunnerService().freeOnRunner(runnerId, sessionId));
  onSession('runner:session:delete', (runnerId, sessionId) => getRunnerService().deleteFromRunner(runnerId, sessionId));
  onSession('runner:session:usage', async (runnerId, sessionId) => ({ usage: await getRunnerService().sessionUsage(runnerId, sessionId) }));

  safeHandle('runner:update', async (_event, params: { runnerId?: string; force?: boolean }) => {
    if (!params?.runnerId) throw new Error('runner:update requires runnerId');
    try {
      await getRunnerService().updateRunner(params.runnerId, params.force === true);
      return { success: true };
    } catch (error) {
      logger.aiClaudeCode.warn(`[runner] update of runner ${params.runnerId} failed: ${errorText(error)}`);
      return { success: false, error: errorText(error) };
    }
  });

  // ---- The local runner (containers on this machine's Docker engine)

  // Status pushes: on every change of the manager (progress included), at most every 500 ms.
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  const pushLocalStatus = () => getLocalRunner().status().then((status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('runner:local-status', status);
    }
  }).catch((error) => logger.aiClaudeCode.warn(`[local-runner] status push failed: ${errorText(error)}`));
  const pushLocalStatusSoon = () => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void pushLocalStatus();
    }, 500);
  };
  getLocalRunner().onChange(pushLocalStatusSoon);

  safeHandle('runner:local:get-status', () => getLocalRunner().status());

  safeHandle('runner:local:get-settings', () => localRunnerSettingsView(localRunnerSettingsStore));

  safeHandle('runner:local:save-settings', (_event, update: LocalRunnerSettingsUpdate) => {
    if (!update || typeof update !== 'object') throw new Error('runner:local:save-settings requires an update object');
    try {
      const settings = updateLocalRunnerSettings(localRunnerSettingsStore, update);
      pushLocalStatusSoon();
      return { success: true, settings };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  /** A lifecycle action as an IPC answer; the manager logs failures itself. */
  const localAction = async (action: () => Promise<unknown>) => {
    try {
      const result = await action();
      return { success: true, ...(result && typeof result === 'object' ? result : {}) };
    } catch (error) {
      return { success: false, error: errorText(error) };
    } finally {
      void getRunnerService().refreshState();
    }
  };
  safeHandle('runner:local:setup', () => localAction(() => getLocalRunner().setUp()));
  safeHandle('runner:local:start', () => localAction(() => getLocalRunner().start()));
  safeHandle('runner:local:stop', () => localAction(() => getLocalRunner().stop()));
  safeHandle('runner:local:remove', (_event, params: { deleteData?: boolean; force?: boolean }) => {
    if (!params || typeof params.deleteData !== 'boolean') throw new Error('runner:local:remove requires deleteData');
    const deleteData = params.deleteData;
    return localAction(async () => {
      const result = await getLocalRunner().remove({ deleteData, force: params.force === true });
      if (result.removed && deleteData) getRunnerService().dropPendingPurges(LOCAL_RUNNER_ID);
      return result;
    });
  });
  safeHandle('runner:local:logs', async (_event, params: { which?: 'control' | 'runner'; tail?: number }) => {
    if (params?.which !== 'control' && params?.which !== 'runner') throw new Error('runner:local:logs requires which: control or runner');
    try {
      return { success: true, text: await getLocalRunner().logs(params.which, Math.min(Math.max(params.tail ?? 300, 1), 5000)) };
    } catch (error) {
      return { success: false, error: errorText(error), text: '' };
    }
  });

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

  safeHandle('runner:get-memory', async (_event, params: { runnerId?: string; sessionId?: string }) => {
    if (!params?.runnerId) throw new Error('runner:get-memory requires runnerId');
    try {
      return { success: true, memory: await getRunnerService().getMemory(params.runnerId, params.sessionId) };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  safeHandle('runner:prepare',(_event, params: { workspacePath?: string; runnerId?: string }) => {
    if (!params?.workspacePath) throw new Error('runner:prepare requires workspacePath');
    if (!params.runnerId) throw new Error('runner:prepare requires runnerId');
    return getRunnerService().prepareEnvironment(params.workspacePath, params.runnerId);
  });

  // ---- Port forwards (a dev server in a runner session, on this machine's localhost)

  safeHandle('runner:ports:list', async (_event, params: { sessionId?: string }) => {
    if (!params?.sessionId) throw new Error('runner:ports:list requires sessionId');
    try {
      return { success: true, ...(await getRunnerPorts().listPorts(params.sessionId)) };
    } catch (error) {
      return { success: false, error: errorText(error), running: false, ports: [] };
    }
  });

  safeHandle('runner:ports:forward', async (_event, params: { sessionId?: string; port?: number; open?: boolean }) => {
    if (!params?.sessionId) throw new Error('runner:ports:forward requires sessionId');
    if (typeof params.port !== 'number') throw new Error('runner:ports:forward requires port');
    try {
      const forward = await getRunnerPorts().forward(params.sessionId, params.port);
      if (params.open) await systemShell.openExternal(forward.url);
      return { success: true, forward };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  safeHandle('runner:ports:stop', (_event, params: { sessionId?: string; port?: number }) => {
    if (!params?.sessionId) throw new Error('runner:ports:stop requires sessionId');
    if (typeof params.port !== 'number') throw new Error('runner:ports:stop requires port');
    return { success: true, stopped: getRunnerPorts().stop(params.sessionId, params.port) };
  });

  safeHandle('runner:ports:get-forwards', () => getRunnerPorts().snapshot());

  getRunnerPorts().onChange((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('runner:ports', snapshot);
    }
  });

  const service = getRunnerService();
  setForwardPortFn(async (callerSessionId, port) => {
    const forward = await getRunnerPorts().forward(callerSessionId, port);
    return forward.url;
  });
  setListRunnersFn(async (callerSessionId) => {
    const [state, caller] = await Promise.all([service.refreshState(), AISessionsRepository.get(callerSessionId)]);
    return JSON.stringify(describeRunnersForAgent(state, caller?.metadata ?? null), null, 2);
  });
  // The same check the turn start makes: a token file that cannot be read counts as no token.
  setRunnerGithubTokenCheck(() => !!getRunnerSettingsStore().get().githubToken);
  setRunnerLastTurnCheck((sessionId, waitMs) => service.hasLastTurn(sessionId, waitMs));
  setRunnerSpawnStatusProvider(async () => {
    const state = await service.refreshState();
    return {
      runners: state.configured ? state.runners.map((r) => ({ runnerId: r.runnerId, online: r.online })) : null,
      ...(state.error ? { error: state.error } : {}),
    };
  });
  service.onState((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('runner:state', state);
    }
  });

  // Every connection set up (the remote control server, the local runner) is read; one that is not is skipped.
  const poll = setInterval(() => { void service.refreshState(); }, STATE_POLL_MS);
  poll.unref?.();

  // What the last run left undone: the first state read connects and fetches the saves this computer
  // lacks; purges that failed (control server or Docker down while archiving) start a stopped local runner too.
  const catchUp = setTimeout(() => {
    void service.refreshState();
    void service.retryPendingPurges();
  }, CATCH_UP_DELAY_MS);
  catchUp.unref?.();
}
