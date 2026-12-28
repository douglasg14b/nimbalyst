import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { isCompleted, type SessionUsage } from '@nimbalyst/runner/protocol';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { requestConfirmation } from '../../../dialogs/requestConfirmation';
import { runnerSessionTitlesAtom, runnerStateAtom, type RunnerRecord, type RunnerSessionRecord } from '../../../store/atoms/runners';
import { ToggleSwitch } from '../../GlobalSettings/SettingsToggle';
import {
  deleteFromRunnerWarning,
  formatMemory,
  formatRunnerBytes,
  formatRunnerTime,
  formatRunnerTimeShort,
  isOnlyOnRunner,
  listedSessions,
  onlyOnRunnerText,
  sessionDiskBytes,
  sessionMemoryLabel,
  sessionMemoryRows,
  sessionNotes,
  sessionRefusals,
  sessionStateLabel,
  sessionTotalBytes,
  sessionWork,
  usageFolderLabel,
  type WorkTone,
} from '../../Runners/runnerFormat';
import { RunnerRepoName } from './RunnerBases';
import { useMemoryReport } from './RunnerMemory';
import {
  cellClass, headCellClass, hintClass, numberCellClass, numberHeadCellClass, smallButtonClass, smallDangerButtonClass, subheadingClass,
} from './runnersPanelStyles';

/** More rows than this are shown on request, so that what follows the table stays within reach. */
const FIRST_ROWS = 15;

const TONE_CLASSES: Record<WorkTone, string> = {
  ok: 'text-[var(--nim-success)]',
  waiting: 'text-[var(--nim-warning)]',
  error: 'text-[var(--nim-error)]',
  working: 'text-[var(--nim-primary)]',
  none: 'text-[var(--nim-text-muted)]',
};

/** Settings > Runners: the sessions that take space on a runner, largest first, and what can be done with each. */
export function RunnerSessions({ runner, sessions }: { runner: RunnerRecord; sessions: RunnerSessionRecord[] }) {
  const [onlyRunner, setOnlyRunner] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const listed = listedSessions(sessions);
  if (listed.length === 0) return null;
  const note = onlyOnRunnerText(listed);
  const matching = onlyRunner && note ? listed.filter(isOnlyOnRunner) : listed;
  const shown = showAll ? matching : matching.slice(0, FIRST_ROWS);
  const measured = listed.some((session) => session.memory);

  return (
    <div className="runner-sessions mt-4" data-testid="runner-sessions">
      <div className={subheadingClass}>Sessions</div>
      {note && (
        <div className="runner-sessions-filter flex items-center justify-between gap-3 mt-1 text-[12px] text-[var(--nim-text)]">
          <span className="select-text">{note}</span>
          <span className="flex items-center gap-2 whitespace-nowrap">
            Show only these
            <ToggleSwitch checked={onlyRunner} onChange={setOnlyRunner} />
          </span>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full mt-1 text-[12px] text-[var(--nim-text)]">
          <thead className="text-[var(--nim-text-muted)]">
            <tr>
              <th className={headCellClass}>Session</th>
              <th className={headCellClass}>Repository</th>
              <th className={headCellClass}>State</th>
              <th className={numberHeadCellClass}>Size</th>
              {measured && <th className={numberHeadCellClass}>Memory</th>}
              <th className={headCellClass}>Work</th>
              <th className={headCellClass}>Last active</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((session) => <SessionRow key={session.sessionId} runner={runner} session={session} measured={measured} />)}
          </tbody>
        </table>
      </div>
      {matching.length > FIRST_ROWS && (
        <button className={`${smallButtonClass} mt-2`} onClick={() => setShowAll(!showAll)}>
          {showAll ? `Show the ${FIRST_ROWS} largest` : `Show all ${matching.length} sessions`}
        </button>
      )}
    </div>
  );
}

function SessionRow({ runner, session, measured }: { runner: RunnerRecord; session: RunnerSessionRecord; measured: boolean }) {
  const memory = sessionMemoryLabel(session);
  const titles = useAtomValue(runnerSessionTitlesAtom);
  const [open, setOpen] = useState(false);
  const title = titles?.[session.sessionId];
  const here = titles ? title !== undefined : undefined;
  const work = sessionWork(session, !!here);
  const name = title || session.branch || session.sessionId;
  return (
    <>
      <tr
        className={`runner-session-row border-t border-[var(--nim-border)] cursor-pointer ${open ? 'bg-[var(--nim-bg-hover)]' : 'hover:bg-[var(--nim-bg-hover)]'}`}
        onClick={() => setOpen(!open)}
        data-testid="runner-session-row"
      >
        {/* Takes what the other columns leave. */}
        <td className={`${cellClass} w-full min-w-[200px] max-w-0`}>
          {/* A click on it reaches the row. */}
          <button type="button" aria-expanded={open} className="flex items-start gap-1 w-full text-left" title={open ? undefined : name}>
            <MaterialSymbol icon={open ? 'expand_more' : 'chevron_right'} size={16} className="shrink-0 mt-px text-[var(--nim-text-muted)]" />
            <span className="min-w-0">
              <span className={`[overflow-wrap:anywhere] ${open ? 'block' : 'line-clamp-2'} ${title ? '' : 'font-mono text-[11px]'}`}>{name}</span>
              {title && session.branch && (
                <span className={`block font-mono text-[11px] text-[var(--nim-text-muted)] ${open ? '[overflow-wrap:anywhere]' : 'truncate'}`}>{session.branch}</span>
              )}
              {here === false && <span className="block text-[11px] text-[var(--nim-text-muted)]">Not on this computer</span>}
              {isCompleted(session) && (
                <span className="runner-session-completed flex items-center gap-1 text-[11px] text-[var(--nim-text-muted)]">
                  <MaterialSymbol icon="check_circle" size={12} />
                  Complete
                </span>
              )}
            </span>
          </button>
        </td>
        <td className={cellClass}><div className="max-w-[140px] truncate"><RunnerRepoName repoId={session.repoId} /></div></td>
        <td className={`${cellClass} whitespace-nowrap`}>{sessionStateLabel(session, runner)}</td>
        <td className={numberCellClass}>{formatRunnerBytes(sessionTotalBytes(session))}</td>
        {measured && <td className={`${numberCellClass} ${memory?.running ? '' : 'text-[var(--nim-text-muted)]'}`}>{memory?.text ?? '-'}</td>}
        <td className={cellClass}>
          <span className={`inline-flex items-baseline gap-1.5 ${TONE_CLASSES[work.tone]}`} title={work.label}>
            <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-current shrink-0 relative -top-px" />
            <span className="truncate max-w-[150px]">{work.label}</span>
          </span>
        </td>
        <td className={`${cellClass} tabular-nums whitespace-nowrap`} title={formatRunnerTime(session.lastActiveAt)}>
          {formatRunnerTimeShort(session.lastActiveAt)}
        </td>
      </tr>
      {open && (
        <tr className="runner-session-details bg-[var(--nim-bg-hover)]">
          <td colSpan={measured ? 7 : 6}className="pl-[30px] pr-3 pt-0.5 pb-3">
            <SessionDetails runner={runner} session={session} here={here} name={name} />
          </td>
        </tr>
      )}
    </>
  );
}

type Action = 'save' | 'free' | 'delete';

function SessionDetails({ runner, session, here, name }: { runner: RunnerRecord; session: RunnerSessionRecord; here: boolean | undefined; name: string }) {
  const copyError = useAtomValue(runnerStateAtom)?.copyErrors?.[session.sessionId];
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refused = sessionRefusals(session, runner);
  const hasDisks = sessionDiskBytes(session) > 0;
  const homeOnSystemDisk = !!runner.store && !session.homeInStore && session.bytes.home > 0;

  // Main reads the runners again before it answers, so the list is up to date by then.
  const act = async (action: Action) => {
    setBusy(action);
    setError(null);
    try {
      const result = await window.electronAPI.invoke(`runner:session:${action}`, { runnerId: runner.runnerId, sessionId: session.sessionId });
      if (!result?.success) setError(result?.error ?? 'Failed.');
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    const confirmed = await requestConfirmation({
      title: `Delete "${name}" from ${runner.name || runner.runnerId}?`,
      message: deleteFromRunnerWarning(session, here),
      confirmLabel: 'Delete from runner',
      destructive: true,
    });
    if (confirmed) await act('delete');
  };

  return (
    <div className="select-text">
      {sessionNotes(session, here, copyError).map((note) => (
        <p key={note.text} className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${note.error ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text)]'}`}>{note.text}</p>
      ))}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-x-10 gap-y-2.5 mt-2.5">
        <div className="runner-session-size">
          <div className={subheadingClass}>Size</div>
          <dl className="mt-0.5">
            {hasDisks && (
              <>
                <SizeRow label="Workspace" bytes={session.bytes.ws} />
                <SizeRow label="Docker" bytes={session.bytes.docker} />
                <SizeRow label={homeOnSystemDisk ? 'Claude files (on the system disk)' : 'Claude files'} bytes={session.bytes.home} />
              </>
            )}
            {session.save && <SizeRow label="Saved work (on the system disk)" bytes={session.save.bytes} />}
            <SizeRow label="Total" bytes={sessionTotalBytes(session)} total />
          </dl>
        </div>
        {session.memory && <SessionMemoryUse session={session} />}
        {hasDisks && <LargestFolders runnerId={runner.runnerId} sessionId={session.sessionId} />}
      </div>
      <div className="runner-session-actions flex flex-wrap gap-2 mt-3">
        <button className={smallButtonClass} disabled={!!busy || !!refused.save} title={refused.save ?? undefined} onClick={() => void act('save')}>
          {busy === 'save' ? 'Saving…' : 'Save now'}
        </button>
        <button className={smallButtonClass} disabled={!!busy || !!refused.free} title={refused.free ?? undefined} onClick={() => void act('free')}>
          {busy === 'free' ? 'Freeing…' : 'Free its space'}
        </button>
        <button className={smallDangerButtonClass} disabled={!!busy || !!refused.remove} title={refused.remove ?? undefined} onClick={() => void remove()}>
          {busy === 'delete' ? 'Deleting…' : 'Delete from runner'}
        </button>
      </div>
      {error && <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--nim-error)]" role="alert">{error}</p>}
    </div>
  );
}

/** Of the session's VM, over every time it was started. */
function SessionMemoryUse({ session }: { session: RunnerSessionRecord }) {
  const runs = useMemoryReport(session.runnerId, session.sessionId)?.runs ?? [];
  return (
    <div className="runner-session-memory">
      <div className={subheadingClass}>Memory</div>
      <dl className="mt-0.5">
        {sessionMemoryRows(session, runs).map(({ label, bytes }) => <SizeRow key={label} label={label} bytes={bytes} format={formatMemory} />)}
      </dl>
    </div>
  );
}

function SizeRow({ label, bytes, total, format = formatRunnerBytes }: { label: string; bytes: number; total?: boolean; format?: (bytes: number) => string }) {
  return (
    <div className={`flex justify-between gap-3 py-0.5 ${total ? 'border-t border-[var(--nim-border)] mt-0.5' : ''}`}>
      <dt className={`min-w-0 [overflow-wrap:anywhere] ${total ? 'text-[var(--nim-text)]' : 'text-[var(--nim-text-muted)]'}`}>{label}</dt>
      <dd className="tabular-nums whitespace-nowrap">{format(bytes)}</dd>
    </div>
  );
}

/** Read when the details open; the runner scans nothing by itself. */
function LargestFolders({ runnerId, sessionId }: { runnerId: string; sessionId: string }) {
  /** Undefined while it is read, null when the runner never read it. */
  const [usage, setUsage] = useState<SessionUsage | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setUsage(undefined);
    setError(null);
    window.electronAPI.invoke('runner:session:usage', { runnerId, sessionId }).then(
      (result) => {
        if (!current) return;
        if (result?.success) setUsage(result.usage);
        else setError(result?.error ?? 'Failed.');
      },
      (failure: Error) => { if (current) setError(failure.message); },
    );
    return () => { current = false; };
  }, [runnerId, sessionId, attempt]);

  return (
    <div className="runner-session-folders">
      <div className="flex justify-between gap-3">
        <span className={subheadingClass}>Largest folders</span>
        {usage && <span className="text-[var(--nim-text-muted)]">as of {formatRunnerTimeShort(usage.at)}</span>}
      </div>
      {error ? (
        <div className="mt-0.5">
          <p className="[overflow-wrap:anywhere] text-[var(--nim-error)]">Could not read them: {error}</p>
          <button className={`${smallButtonClass} mt-1`} onClick={() => setAttempt(attempt + 1)}>Try again</button>
        </div>
      ) : usage === undefined ? (
        <p className={`${hintClass} mt-0.5`}>Reading… This can take half a minute.</p>
      ) : usage === null ? (
        <p className={`${hintClass} mt-0.5`}>Never read. They are read while the session&apos;s VM runs, and when it stops.</p>
      ) : usage.folders.length === 0 ? (
        <p className={`${hintClass} mt-0.5`}>Nothing large.</p>
      ) : (
        <dl className="mt-0.5">
          {usage.folders.map((folder) => <SizeRow key={`${folder.part} ${folder.path}`} label={usageFolderLabel(folder)} bytes={folder.bytes} />)}
        </dl>
      )}
    </div>
  );
}
