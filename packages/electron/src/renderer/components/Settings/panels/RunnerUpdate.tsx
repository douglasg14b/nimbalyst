import React, { useState } from 'react';
import { requestConfirmation } from '../../../dialogs/requestConfirmation';
import type { RunnerRecord, RunnerSessionRecord } from '../../../store/atoms/runners';
import { forceUpdateMessage, formatRunnerTimeShort } from '../../Runners/runnerFormat';
import { hintClass, smallButtonClass } from './runnersPanelStyles';

/** Settings > Runners: what a runner's updater did last, and starting it now. */
export function RunnerUpdate({ runner, sessions }: { runner: RunnerRecord; sessions: RunnerSessionRecord[] }) {
  const { runnerId, update } = runner;
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastResultAt = update?.at ?? '';
  /** The time of the last result when the update was asked for: there is an answer once there is a newer one. */
  const [askedAfter, setAskedAfter] = useState<string | null>(null);
  const refused = runner.restarting ? 'The runner is restarting.' : runner.online ? undefined : 'The runner is offline.';

  const ask = async (force: boolean) => {
    setAsking(true);
    setError(null);
    setAskedAfter(null);
    try {
      const result = await window.electronAPI.invoke('runner:update', { runnerId, force });
      if (!result?.success) setError(result?.error ?? 'Failed.');
      // A run that waits already has found the version, and only a forced one changes what it does.
      else if (force || update?.state !== 'waiting') setAskedAfter(lastResultAt);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setAsking(false);
    }
  };
  const force = async () => {
    const confirmed = await requestConfirmation({
      title: `Update ${runner.name || runnerId} now?`,
      message: forceUpdateMessage(sessions),
      confirmLabel: 'Force update',
    });
    if (confirmed) await ask(true);
  };

  return (
    <div className="runner-update mt-2 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="runner-update">
      <div className="flex gap-2">
        <button className={smallButtonClass} disabled={asking || !!refused} title={refused ?? 'Checks for a newer version now and installs it once nothing runs.'} onClick={() => void ask(false)}>
          Update
        </button>
        <button className={smallButtonClass} disabled={asking || !!refused} title={refused ?? 'Installs a newer version now, without waiting for running turns.'} onClick={() => void force()}>
          Force update
        </button>
      </div>
      {askedAfter === lastResultAt ? (
        <span className={hintClass}>Looking for a newer version…</span>
      ) : update ? (
        <span className={`select-text text-[12px] [overflow-wrap:anywhere] ${update.state === 'failed' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]'}`}>
          {update.message} ({formatRunnerTimeShort(update.at)})
        </span>
      ) : null}
      {error && <p className="basis-full select-text text-[12px] [overflow-wrap:anywhere] text-[var(--nim-error)]" role="alert">{error}</p>}
    </div>
  );
}
