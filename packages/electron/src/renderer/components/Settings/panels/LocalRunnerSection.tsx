import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  localRunnerStatusAtom,
  type LocalRunnerAction,
  type LocalRunnerSettingsView,
} from '../../../store/atoms/runners';
import { refreshLocalRunnerStatus, refreshRunnerState } from '../../../store/listeners/runnerListeners';
import { formatRunnerBytes } from '../../Runners/runnerFormat';
import { buttonClass, dangerButtonClass, headingClass, hintClass, inputClass, labelClass, sectionClass } from './runnersPanelStyles';

const ACTIVITY_LABELS: Record<LocalRunnerAction, string> = {
  setup: 'Setting up',
  start: 'Starting',
  stop: 'Stopping',
  remove: 'Removing',
  apply: 'Applying new settings',
};

type ActionResult = { success: boolean; error?: string; removed?: boolean; unconfirmedSessions?: string[] };

/**
 * Settings > Runners > Local runner: run runner sessions in containers on this
 * computer's own Docker engine. Nimbalyst creates and manages them (main:
 * services/runner/local/localRunner.ts); the runner then shows up next to any
 * remote runners as "Local runner".
 */
export function LocalRunnerSection() {
  const status = useAtomValue(localRunnerStatusAtom);
  const [settings, setSettings] = useState<LocalRunnerSettingsView | null>(null);
  const [budget, setBudget] = useState('');
  const [controlImage, setControlImage] = useState('');
  const [runnerImage, setRunnerImage] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | 'ask' | null>(null);
  const [log, setLog] = useState<{ which: 'runner' | 'control'; text: string } | null>(null);

  const applySettings = (view: LocalRunnerSettingsView) => {
    setSettings(view);
    setBudget(String(view.budgetGb));
    setControlImage(view.controlImage);
    setRunnerImage(view.runnerImage);
  };

  useEffect(() => {
    void refreshLocalRunnerStatus();
    window.electronAPI.invoke('runner:local:get-settings').then(applySettings, (error: unknown) => {
      console.error('[LocalRunnerSection] Failed to read the local runner settings:', error);
    });
  }, []);

  const act = useCallback(async (channel: string, params?: unknown): Promise<ActionResult | null> => {
    setBusy(true);
    setError(null);
    try {
      const result: ActionResult = await window.electronAPI.invoke(channel, params);
      if (!result?.success) setError(result?.error ?? 'Failed.');
      return result;
    } finally {
      setBusy(false);
      await Promise.all([refreshLocalRunnerStatus(), refreshRunnerState()]);
    }
  }, []);

  const saveSettings = useCallback(async (update: Partial<LocalRunnerSettingsView>) => {
    setError(null);
    const result = await window.electronAPI.invoke('runner:local:save-settings', update);
    if (result?.success) applySettings(result.settings);
    else setError(result?.error ?? 'Could not save.');
  }, []);

  const remove = useCallback(async (deleteData: boolean, force = false) => {
    const result = await act('runner:local:remove', { deleteData, force });
    if (result?.success && result.removed === false && result.unconfirmedSessions) {
      setConfirmDelete(result.unconfirmedSessions);
      return;
    }
    setConfirmDelete(null);
  }, [act]);

  const showLog = useCallback(async (which: 'runner' | 'control') => {
    const result = await window.electronAPI.invoke('runner:local:logs', { which, tail: 400 });
    setLog({ which, text: result?.success ? result.text || '(empty)' : `Could not read the log: ${result?.error ?? 'unknown error'}` });
  }, []);

  const engine = status?.engine;
  const activity = status?.activity;
  const working = busy || !!activity;
  const settingsDirty = !!settings && (
    budget.trim() !== String(settings.budgetGb)
    || controlImage.trim() !== settings.controlImage
    || runnerImage.trim() !== settings.runnerImage
  );

  return (
    <section className={`local-runner-section ${sectionClass}`} data-testid="local-runner-section">
      <h4 className={headingClass}>Local runner</h4>
      <p className={hintClass}>
        Runs runner sessions in containers on this computer&apos;s Docker (Docker Desktop, Rancher Desktop, OrbStack,
        Colima, or Docker Engine on Linux), with no server of your own. Nimbalyst creates and manages the containers;
        the runner then appears as &quot;Local runner&quot; when you pick where a session runs. It uses the Claude and
        GitHub tokens below, and keeps running when Nimbalyst quits; idle sessions stop on their own.
      </p>

      <div className="local-runner-card rounded-md border border-[var(--nim-border)] p-3 mt-2 flex flex-col gap-2">
        <div className={`select-text text-[12px] ${engine?.reachable ? 'text-[var(--nim-text)]' : 'text-[var(--nim-error)]'}`} data-testid="local-runner-engine">
          {!status
            ? 'Looking for Docker...'
            : engine?.reachable && engine.facts
              ? `Docker ${engine.facts.version} (${engine.facts.operatingSystem}, ${engine.facts.arch}, ${engine.facts.cpus} CPUs, ${formatRunnerBytes(engine.facts.memoryBytes)} memory)`
              : `Docker is not reachable${engine?.error ? `: ${engine.error}` : ''}. Install or start Docker Desktop, Rancher Desktop or Docker Engine, then refresh.`}
        </div>
        {status?.engine.reachable && (
          <div className="select-text text-[12px] text-[var(--nim-text-muted)]" data-testid="local-runner-state">
            {!status.setUp
              ? 'Not set up.'
              : status.running
                ? `Running${status.controlUrl ? ` (control server ${status.controlUrl.replace('/v1/connect', '')})` : ''}.`
                : 'Stopped. The next turn of a local runner session starts it.'}
            {status.changePending && ' New settings are waiting: they apply when nothing runs on the local runner, or on the next start.'}
          </div>
        )}
        {activity && (
          <div className="select-text text-[12px] text-[var(--nim-text)]" data-testid="local-runner-activity">
            {ACTIVITY_LABELS[activity.action]}
            {activity.progress ? `: ${activity.progress}` : '...'}
          </div>
        )}
        {(error || status?.lastError) && (
          <div className="select-text text-[12px] text-[var(--nim-error)]" role="alert">{error ?? status?.lastError}</div>
        )}

        <div className="flex flex-wrap gap-2">
          <button className={buttonClass} disabled={working} onClick={() => void refreshLocalRunnerStatus()}>Refresh</button>
          {status?.engine.reachable && !status.setUp && (
            <button className={buttonClass} disabled={working} onClick={() => void act('runner:local:setup')} data-testid="local-runner-setup">
              Set up local runner
            </button>
          )}
          {status?.setUp && !status.running && (
            <button className={buttonClass} disabled={working} onClick={() => void act('runner:local:start')}>Start</button>
          )}
          {status?.setUp && status.running && (
            <button className={buttonClass} disabled={working} onClick={() => void act('runner:local:stop')}>Stop</button>
          )}
          {status?.setUp && (
            <>
              <button className={buttonClass} disabled={working} onClick={() => void showLog('runner')}>Runner log</button>
              <button className={buttonClass} disabled={working} onClick={() => void showLog('control')}>Control server log</button>
              <button className={buttonClass} disabled={working} onClick={() => void remove(false)}>Remove, keep data</button>
              <button className={dangerButtonClass} disabled={working} onClick={() => setConfirmDelete('ask')}>Remove and delete data</button>
            </>
          )}
        </div>

        {confirmDelete && (
          <div className="local-runner-confirm rounded-md border border-[var(--nim-error)] p-2 flex flex-col gap-2" role="alert">
            <p className="select-text text-[12px] text-[var(--nim-text)]">
              {confirmDelete === 'ask'
                ? 'This deletes every local runner session\'s workspace and every prebuilt environment. Sessions whose state was copied back to this computer are rebuilt from it on their next turn.'
                : `${confirmDelete.length} session(s) have changes that were not copied back to this computer yet (${confirmDelete.join(', ')}). Deleting the data loses them.`}
            </p>
            <div className="flex gap-2">
              <button className={dangerButtonClass} disabled={working} onClick={() => void remove(true, confirmDelete !== 'ask')}>
                {confirmDelete === 'ask' ? 'Delete' : 'Delete anyway'}
              </button>
              <button className={buttonClass} onClick={() => setConfirmDelete(null)}>Cancel</button>
            </div>
          </div>
        )}

        {log && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <span className={labelClass}>{log.which === 'runner' ? 'Runner log' : 'Control server log'}</span>
              <button className={buttonClass} onClick={() => setLog(null)}>Close</button>
            </div>
            <pre className="local-runner-log select-text max-h-64 overflow-auto rounded-md bg-[var(--nim-bg-secondary)] p-2 text-[11px] text-[var(--nim-text)] whitespace-pre-wrap">
              {log.text}
            </pre>
          </div>
        )}

        <p className={hintClass}>
          Isolation: there is no VM per session here. Each session runs in a privileged container on Docker&apos;s own VM,
          so a session&apos;s root user is close to root over that VM, which also holds your other containers and the
          folders Docker shares from this computer. Fine for your own projects; weaker than a remote runner.
        </p>
      </div>

      {settings && (
        <div className="local-runner-options rounded-md border border-[var(--nim-border)] p-3 mt-2 flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>Disk budget (GB)</span>
            <input
              className={`${inputClass} max-w-[120px]`}
              value={budget}
              inputMode="numeric"
              onChange={(event) => setBudget(event.target.value)}
              data-testid="local-runner-budget"
            />
            <span className={hintClass}>
              Session workspaces and prebuilt environments may use this much of Docker&apos;s disk; past it, the least recently
              used idle sessions are slimmed, then evicted (rebuilt from this computer&apos;s copy on their next turn).
            </span>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={settings.registryCache}
              onChange={(event) => void saveSettings({ registryCache: event.target.checked })}
            />
            <span className={labelClass}>Docker Hub cache</span>
            <span className={hintClass}>Images a session&apos;s own Docker pulls are downloaded once and reused.</span>
          </label>
          <button type="button" className={`${hintClass} self-start underline`} onClick={() => setShowAdvanced((v) => !v)}>
            {showAdvanced ? 'Hide images' : 'Images'}
          </button>
          {showAdvanced && (
            <div className="flex flex-col gap-2">
              <label className="flex flex-col gap-1">
                <span className={labelClass}>Control server image</span>
                <input className={inputClass} value={controlImage} placeholder={settings.defaultControlImage} onChange={(event) => setControlImage(event.target.value)} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelClass}>Runner image</span>
                <input className={inputClass} value={runnerImage} placeholder={settings.defaultRunnerImage} onChange={(event) => setRunnerImage(event.target.value)} />
              </label>
              <span className={hintClass}>Empty means the images published with this version of Nimbalyst. For development, an image built on this computer (for example by packages/runner/sim/up.mjs) can be used.</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            <button
              className={buttonClass}
              disabled={!settingsDirty}
              onClick={() => void saveSettings({ budgetGb: Number(budget), controlImage, runnerImage })}
            >
              Save
            </button>
            <span className={hintClass}>Changes apply when nothing runs on the local runner, or when it next starts.</span>
          </div>
        </div>
      )}
    </section>
  );
}
