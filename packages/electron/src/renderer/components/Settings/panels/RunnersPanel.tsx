import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { ControlEvent, ToolGroup } from '@nimbalyst/runner/protocol';
import { LOCAL_RUNNER_ID, runnerStateAtom } from '../../../store/atoms/runners';
import { refreshRunnerState } from '../../../store/listeners/runnerListeners';
import { SettingsToggle } from '../../GlobalSettings/SettingsToggle';
import { LocalRunnerSection } from './LocalRunnerSection';
import { RunnerBases } from './RunnerBases';
import { RunnerMemory } from './RunnerMemory';
import { RunnerSessions } from './RunnerSessions';
import { RunnerStorage, WarningLine } from './RunnerStorage';
import { buttonClass, headingClass, hintClass, inputClass, labelClass, sectionClass } from './runnersPanelStyles';
import { RunnerUpdate } from './RunnerUpdate';
import { formatRunnerTime, formatRunnerTimeShort, runnerStateLabel } from '../../Runners/runnerFormat';

type TokenSource = 'file' | 'stored' | null;

interface RunnerSettingsView {
  controlUrl: string;
  hasClientToken: boolean;
  hasClaudeToken: boolean;
  hasGithubToken: boolean;
  clientTokenSource: TokenSource;
  claudeTokenSource: TokenSource;
  githubTokenSource: TokenSource;
  clientTokenFile: string;
  claudeTokenFile: string;
  githubTokenFile: string;
  clientTokenFileError?: string;
  claudeTokenFileError?: string;
  claudeTokenError?: string;
  githubTokenFileError?: string;
  toolGroups: Array<ToolGroup & { enabled: boolean }>;
}

type RunnerSettingsUpdate = {
  controlUrl?: string;
  clientToken?: string | null;
  claudeToken?: string | null;
  githubToken?: string | null;
  clientTokenFile?: string;
  claudeTokenFile?: string;
  githubTokenFile?: string;
};


/**
 * Settings > Runners: where runner sessions connect, the runners the control
 * server knows, the sessions each one holds, and recent lifecycle events.
 * Tokens are write-only here; main never sends them back.
 */
export function RunnersPanel() {
  const state = useAtomValue(runnerStateAtom);
  const [settings, setSettings] = useState<RunnerSettingsView | null>(null);
  const [controlUrl, setControlUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [events, setEvents] = useState<ControlEvent[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Counts refreshes, for the parts that read more than the runner state. */
  const [refreshes, setRefreshes] = useState(0);

  const loadEvents = useCallback(async () => {
    const result = await window.electronAPI.invoke('runner:get-events', { limit: 50 });
    if (result?.success) {
      setEvents(result.events ?? []);
      setEventsError(null);
    } else {
      setEvents([]);
      setEventsError(result?.error ?? 'Could not read events.');
    }
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshRunnerState();
      setRefreshes((n) => n + 1);
      await loadEvents();
    } finally {
      setRefreshing(false);
    }
  }, [loadEvents]);

  useEffect(() => {
    void window.electronAPI.invoke('runner:get-settings').then((view: RunnerSettingsView) => {
      setSettings(view);
      setControlUrl(view.controlUrl);
    });
    void refresh();
  }, [refresh]);

  /** Resolves true when saved. */
  const save = useCallback(async (update: RunnerSettingsUpdate): Promise<boolean> => {
    setSaving(true);
    setSaveError(null);
    try {
      const result = await window.electronAPI.invoke('runner:save-settings', update);
      if (!result?.success) {
        setSaveError(result?.error ?? 'Could not save.');
        return false;
      }
      setSettings(result.settings);
      await refresh();
      return true;
    } finally {
      setSaving(false);
    }
  }, [refresh]);

  // The control server's own runners; the local runner has its own section.
  const remoteRunners = state?.runners.filter((runner) => runner.runnerId !== LOCAL_RUNNER_ID) ?? [];
  const onlineRunners = remoteRunners.filter((runner) => runner.online).length;
  const remoteError = state?.connectionErrors?.remote;
  const connectionStatus: { tone: 'ok' | 'error' | 'muted'; text: string } = !settings?.controlUrl
    ? { tone: 'muted', text: 'Not set. Enter the address of your control server.' }
    : !settings.hasClientToken
      ? { tone: 'muted', text: 'Saved. Set the client token below to connect.' }
      : remoteError
        ? { tone: 'error', text: `Cannot connect: ${remoteError}` }
        : state?.configured
          ? { tone: 'ok', text: `Connected. ${onlineRunners} of ${remoteRunners.length} runner(s) online.` }
          : { tone: 'muted', text: 'Saved. Connecting...' };

  return (
    <div className="runners-panel provider-panel flex flex-col" data-testid="runners-panel">
      <div className="provider-panel-header mb-2 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-1.5 text-[var(--nim-text)]">Runners</h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          A runner session is a Claude Agent session whose Claude Code runs in its own VM on a runner instead of this
          computer. Pick a runner when you start a session; it cannot change after the first message. This computer
          keeps the transcript, a copy of the conversation and the session branch. A runner stops idle sessions and
          frees them when it needs space, and completed ones after an hour. Your next message sets a freed session up
          again, without git-ignored files and Docker data.
        </p>
      </div>

      <LocalRunnerSection />

      <section className={sectionClass} data-testid="runners-connection-section">
        <h4 className={headingClass}>Control server</h4>
        <p className={hintClass}>For runners on other machines. Not needed for the local runner.</p>
        <div className="flex flex-col gap-3 mt-2">
          <div className="runners-panel-card rounded-md border border-[var(--nim-border)] p-3 flex flex-col gap-2">
            <label className="flex flex-col gap-1">
              <span className={labelClass}>Control server URL</span>
              <div className="flex gap-2">
                <input
                  className={inputClass}
                  value={controlUrl}
                  placeholder="e.g. ws://192.168.1.20:8787"
                  onChange={(event) => setControlUrl(event.target.value)}
                  data-testid="runners-control-url"
                />
                <button
                  className={buttonClass}
                  disabled={saving || controlUrl.trim() === (settings?.controlUrl ?? '')}
                  onClick={() => void save({ controlUrl })}
                >
                  Save
                </button>
              </div>
            </label>
            <StatusLine tone={connectionStatus.tone} text={connectionStatus.text} testId="runners-connection-status" />
          </div>
          <CredentialCard
            title="Client token"
            description="Lets this computer connect to the control server. Use the client token from your control server's configuration."
            filePlaceholder="e.g. C:\runner\client.token"
            source={settings?.clientTokenSource ?? null}
            ready={settings?.hasClientToken === true}
            savedFile={settings?.clientTokenFile ?? ''}
            fileError={settings?.clientTokenFileError}
            disabled={saving}
            onSaveFile={(clientTokenFile) => save({ clientTokenFile })}
            onSaveToken={(clientToken) => save({ clientToken })}
            onClear={() => save({ clientToken: null, clientTokenFile: '' })}
            testId="runners-client-token"
          />
        </div>
      </section>

      <section className={sectionClass} data-testid="runners-credentials-section">
        <h4 className={headingClass}>Tokens for runner sessions</h4>
        <p className={hintClass}>Used by every runner session, on the local runner and on remote runners.</p>
        <div className="flex flex-col gap-3 mt-2">
          <CredentialCard
            title="Claude token"
            description="Claude Code on the runner signs in with this (CLAUDE_CODE_OAUTH_TOKEN). It must be an OAuth token (sk-ant-oat...), not an API key. Create one with `claude setup-token`."
            filePlaceholder="e.g. ~/.claude-oauth-token"
            source={settings?.claudeTokenSource ?? null}
            ready={settings?.hasClaudeToken === true}
            savedFile={settings?.claudeTokenFile ?? ''}
            fileError={settings?.claudeTokenFileError ?? settings?.claudeTokenError}
            disabled={saving}
            onSaveFile={(claudeTokenFile) => save({ claudeTokenFile })}
            onSaveToken={(claudeToken) => save({ claudeToken })}
            onClear={() => save({ claudeToken: null, claudeTokenFile: '' })}
            testId="runners-claude-token"
          />
          <CredentialCard
            title="GitHub token"
            description="Required to start a runner session. A fine-grained personal access token that git and the GitHub CLI (`gh`) use inside runner sessions to fetch, push and open pull requests. See the GitHub token section of the runner setup guide (packages/runner/SETUP.md)."
            filePlaceholder="e.g. ~/.github-runner-token"
            source={settings?.githubTokenSource ?? null}
            ready={settings?.hasGithubToken === true}
            savedFile={settings?.githubTokenFile ?? ''}
            fileError={settings?.githubTokenFileError}
            disabled={saving}
            onSaveFile={(githubTokenFile) => save({ githubTokenFile })}
            onSaveToken={(githubToken) => save({ githubToken })}
            onClear={() => save({ githubToken: null, githubTokenFile: '' })}
            testId="runners-github-token"
          />
          {saveError && <div className="select-text text-[12px] text-[var(--nim-error)]" role="alert">{saveError}</div>}
        </div>
      </section>

      <section className={sectionClass} data-testid="runners-tools-section">
        <h4 className={headingClass}>Tools for runner sessions</h4>
        <p className={hintClass}>
          What the agent of a runner session has besides Claude Code&apos;s own tools. They work while this computer is
          off. A change is for new sessions: a session keeps the tools it started with.
        </p>
        <div className="flex flex-col divide-y divide-[var(--nim-border)]">
          {settings?.toolGroups.map(({ id, label, description, enabled }) => (
            <SettingsToggle
              key={id}
              name={label}
              description={description}
              checked={enabled}
              onChange={(on) => void window.electronAPI.invoke('runner:set-tool-group', { id, enabled: on }).then(setSettings)}
              testId={`runners-tools-${id}`}
            />
          ))}
        </div>
      </section>

      <section className={sectionClass} data-testid="runners-list-section">
        <div className="flex items-center justify-between gap-3 mb-2">
          <h4 className={headingClass}>Runners and sessions</h4>
          <button className={buttonClass} onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {!state?.configured ? (
          <p className={hintClass}>Set up the local runner, or a control server URL and client token, to see runners.</p>
        ) : state.error ? (
          <p className="select-text text-[12px] text-[var(--nim-error)]">Cannot read every runner: {state.error}</p>
        ) : null}
        {state?.configured && state.runners.length === 0 && !state.error && (
          <p className={hintClass}>The control server knows no runners yet.</p>
        )}
        <div className="flex flex-col gap-4">
          {state?.runners.map((runner) => {
            const sessions = state.sessions.filter((session) => session.runnerId === runner.runnerId);
            const bases = state.bases.filter((base) => base.runnerId === runner.runnerId);
            return (
              <div key={runner.runnerId} className="runners-panel-runner rounded-md border border-[var(--nim-border)] p-3">
                <div className="text-[13px] font-medium text-[var(--nim-text)] select-text">
                  {runner.name || runner.runnerId}
                  <span className={`ml-2 text-[11px] ${runner.restarting ? 'text-[var(--nim-warning)]' : runner.online ? 'text-[var(--nim-success)]' : 'text-[var(--nim-text-faint)]'}`}>
                    {runnerStateLabel(runner)}
                  </span>
                  {runner.daemonVersion && (
                    <span className="ml-2 text-[11px] font-normal text-[var(--nim-text-muted)]">runner {runner.daemonVersion}</span>
                  )}
                </div>
                <div className={`${hintClass} select-text`}>
                  {[
                    ...(runner.name && runner.name !== runner.runnerId ? [runner.runnerId] : []),
                    // A stopped local runner reports none (main sends the epoch).
                    ...(Date.parse(runner.lastSeenAt) > 0 ? [`Last seen ${formatRunnerTimeShort(runner.lastSeenAt)}`] : []),
                  ].join(' · ')}
                </div>
                {runner.runnerId !== LOCAL_RUNNER_ID && <RunnerUpdate runner={runner} sessions={sessions} />}
                {runner.outdated && (
                  <WarningLine text="It runs another version than the control server and starts no sessions. It updates itself once nothing runs on it, or at once with Force update." />
                )}
                {runner.pausedForSpace && (
                  <WarningLine text="Paused: the storage is full. The running sessions continue when there is space. To make some, free or delete a session below." />
                )}
                <RunnerStorage runner={runner} sessions={sessions} bases={bases} />
                <RunnerMemory runner={runner} refreshes={refreshes} />
                <RunnerSessions runner={runner} sessions={sessions} />
                <RunnerBases store={runner.store} sessions={sessions} bases={bases} />
              </div>
            );
          })}
        </div>
      </section>

      {state?.configured && (
        <section className={sectionClass} data-testid="runners-events-section">
          <h4 className={headingClass}>Recent events</h4>
          {eventsError ? (
            <p className="select-text text-[12px] text-[var(--nim-error)]">{eventsError}</p>
          ) : events.length === 0 ? (
            <p className={hintClass}>No events.</p>
          ) : (
            <ul className="flex flex-col gap-1 text-[12px] text-[var(--nim-text)] select-text">
              {events.map((event) => (
                <li key={event.id} className="flex gap-2">
                  <span className="text-[var(--nim-text-muted)] whitespace-nowrap">{formatRunnerTime(event.at)}</span>
                  <span className="font-medium">{event.kind}</span>
                  <span className="text-[var(--nim-text-muted)] truncate">
                    {[event.runnerId, event.sessionId].filter(Boolean).join(' · ')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

function StatusLine(props: { tone: 'ok' | 'error' | 'muted'; text: string; testId?: string }) {
  const color =
    props.tone === 'ok' ? 'text-[var(--nim-success)]' : props.tone === 'error' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]';
  const icon = props.tone === 'ok' ? '●' : props.tone === 'error' ? '▲' : '○';
  return (
    <div className={`runners-panel-status select-text flex gap-1.5 text-[12px] ${color}`} data-testid={props.testId}>
      <span aria-hidden="true">{icon}</span>
      <span>{props.text}</span>
    </div>
  );
}

/**
 * One credential, one source at a time: a file read whenever the token is
 * needed, or a token stored (encrypted) by the app. The status line says which
 * is in effect and whether it works; saving one source replaces the other.
 */
function CredentialCard(props: {
  title: string;
  description: string;
  filePlaceholder: string;
  source: TokenSource;
  ready: boolean;
  savedFile: string;
  fileError?: string;
  disabled: boolean;
  onSaveFile: (filePath: string) => Promise<boolean>;
  onSaveToken: (token: string) => Promise<boolean>;
  onClear: () => Promise<boolean>;
  testId: string;
}) {
  const [mode, setMode] = useState<'file' | 'paste'>(props.source === 'stored' ? 'paste' : 'file');
  const [file, setFile] = useState(props.savedFile);
  const [token, setToken] = useState('');
  useEffect(() => setFile(props.savedFile), [props.savedFile]);
  useEffect(() => { if (props.source) setMode(props.source === 'stored' ? 'paste' : 'file'); }, [props.source]);

  const status: { tone: 'ok' | 'error' | 'muted'; text: string } = props.fileError
    ? { tone: 'error', text: props.fileError }
    : props.ready && props.source === 'file'
      ? { tone: 'ok', text: `Set. Read from ${props.savedFile} each time it is needed.` }
      : props.ready
        ? { tone: 'ok', text: 'Set. Stored encrypted by Nimbalyst.' }
        : { tone: 'muted', text: 'Not set.' };

  const pending = mode === 'file' ? file.trim() !== props.savedFile && file.trim() !== '' : token.trim() !== '';
  const onSave = async () => {
    if (mode === 'file') {
      await props.onSaveFile(file);
    } else if (await props.onSaveToken(token)) {
      setToken('');
    }
  };
  const tab = (value: 'file' | 'paste', label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === value}
      className={`px-2.5 py-1 text-[12px] rounded ${mode === value ? 'bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] font-medium' : 'text-[var(--nim-text-muted)] hover:text-[var(--nim-text)]'}`}
      onClick={() => setMode(value)}
      data-testid={`${props.testId}-mode-${value}`}
    >
      {label}
    </button>
  );

  return (
    <fieldset className="runners-panel-credential rounded-md border border-[var(--nim-border)] p-3 flex flex-col gap-2" data-testid={props.testId}>
      <legend className={`${labelClass} px-1`}>{props.title}</legend>
      <p className={hintClass}>{props.description}</p>
      <StatusLine tone={status.tone} text={status.text} testId={`${props.testId}-status`} />
      <div className="flex flex-col gap-2 pl-3 border-l-2 border-[var(--nim-border)]">
        <div role="radiogroup" aria-label={`${props.title} source`} className="flex gap-1 rounded-md bg-[var(--nim-bg-secondary)] p-0.5 self-start">
          {tab('file', 'Read from a file')}
          {tab('paste', 'Paste the token')}
        </div>
        <div className="flex gap-2">
          {mode === 'file' ? (
            <input
              className={inputClass}
              value={file}
              placeholder={props.filePlaceholder}
              onChange={(event) => setFile(event.target.value)}
              aria-label={`${props.title} file path`}
              data-testid={`${props.testId}-file`}
            />
          ) : (
            <input
              type="password"
              className={inputClass}
              value={token}
              placeholder={props.source === 'stored' ? 'Paste a new token to replace the stored one' : 'Paste the token'}
              onChange={(event) => setToken(event.target.value)}
              autoComplete="off"
              aria-label={`${props.title} value`}
              data-testid={`${props.testId}-value`}
            />
          )}
          <button className={buttonClass} disabled={props.disabled || !pending} onClick={() => void onSave()}>
            Save
          </button>
          {props.source && (
            <button className={buttonClass} disabled={props.disabled} onClick={() => void props.onClear()}>
              Clear
            </button>
          )}
        </div>
        <p className={hintClass}>
          {mode === 'file'
            ? 'Nimbalyst stores only the path and reads the file whenever it needs the token. `~` means your home folder.'
            : 'Nimbalyst stores the token encrypted on this computer. Saving here replaces a file path.'}
        </p>
      </div>
    </fieldset>
  );
}
