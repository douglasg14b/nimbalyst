import React from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { runnerRepoNamesAtom, type RunnerBaseRecord, type RunnerRecord, type RunnerSessionRecord } from '../../../store/atoms/runners';
import {
  RUNNER_BASE_STATE_LABELS,
  formatEnvKey,
  formatRunnerBytes,
  formatRunnerTime,
  formatRunnerTimeShort,
  isReplacedBase,
  sessionsUsingBase,
  shortSha,
} from '../../Runners/runnerFormat';
import { cellClass, headCellClass, hintClass, numberCellClass, numberHeadCellClass, subheadingClass } from './runnersPanelStyles';

/** A repository's name without its owner, who is in the tooltip; the start of its id when it was never opened on this computer. */
export function RunnerRepoName({ repoId }: { repoId: string | undefined }) {
  const name = useAtomValue(runnerRepoNamesAtom)[repoId ?? ''];
  return name
    ? <span className="runners-panel-repo" title={name}>{name.slice(name.lastIndexOf('/') + 1)}</span>
    : <span className="runners-panel-repo font-mono" title={repoId && `Root commit ${repoId}`}>{shortSha(repoId)}</span>;
}

/**
 * One runner's prebuilt environments: a built dev container per project config,
 * which new sessions on this runner start from as copy-on-write clones. The
 * control server builds and purges them; this list only shows them.
 */
export function RunnerBases({ store, sessions, bases }: { store: RunnerRecord['store']; sessions: RunnerSessionRecord[]; bases: RunnerBaseRecord[] }) {
  // A runner before rev 4 has no store and no bases: nothing to say.
  if (!store && bases.length === 0) return null;

  return (
    <div className="runners-panel-bases mt-4" data-testid="runners-bases">
      <div className={subheadingClass}>Prebuilt environments</div>
      {store && !store.reflink ? (
        <p className={`${hintClass} mt-1`}>
          This runner&apos;s storage does not support copy-on-write clones, so sessions start without prebuilt environments.
        </p>
      ) : bases.length === 0 ? (
        <p className={`${hintClass} mt-1`}>
          None yet. Picking this runner for a new session prepares the project&apos;s environment here, so later sessions
          start in seconds.
        </p>
      ) : null}
      {bases.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full mt-1 text-[12px] text-[var(--nim-text)] select-text">
            <thead className="text-[var(--nim-text-muted)]">
              <tr>
                <th className={headCellClass}>Repository</th>
                <th className={headCellClass}>Environment</th>
                <th className={headCellClass}>State</th>
                <th className={numberHeadCellClass}>Size</th>
                <th className={numberHeadCellClass} title="The rest is shared with sessions and stays until they are gone too.">Frees if deleted</th>
                <th className={numberHeadCellClass}>Sessions using it</th>
                <th className={headCellClass}>Last used</th>
              </tr>
            </thead>
            <tbody>
              {bases.map((base) => (
                <tr key={base.baseId} className="border-t border-[var(--nim-border)]">
                  <td className={cellClass}><RunnerRepoName repoId={base.repoId} /></td>
                  <td className={cellClass} title={`${base.envKey}, built from commit ${base.commit}`}>{formatEnvKey(base.envKey)}</td>
                  <BaseState base={base} replaced={isReplacedBase(base, bases)} />
                  <td className={numberCellClass}>{base.state === 'ready' ? formatRunnerBytes(base.bytes) : '-'}</td>
                  <td className={numberCellClass}>{base.state === 'ready' ? formatRunnerBytes(base.exclusiveBytes) : '-'}</td>
                  <td className={numberCellClass} title={`${base.useCount} so far`}>{sessionsUsingBase(base, sessions)}</td>
                  <td className={`${cellClass} tabular-nums whitespace-nowrap`} title={base.lastUsedAt && formatRunnerTime(base.lastUsedAt)}>
                    {base.lastUsedAt ? formatRunnerTimeShort(base.lastUsedAt) : 'not yet'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function BaseState({ base, replaced }: { base: RunnerBaseRecord; replaced: boolean }) {
  const tone = base.state === 'failed' ? 'text-[var(--nim-error)]'
    : base.state === 'ready' && !replaced ? 'text-[var(--nim-success)]'
      : 'text-[var(--nim-text-muted)]';
  const since = base.state === 'building' ? `Started ${formatRunnerTime(base.createdAt)}`
    : base.state === 'failed' ? `Failed ${formatRunnerTime(base.failedAt)}${base.lastError ? `: ${base.lastError}` : ''}`
      : `Built ${formatRunnerTime(base.readyAt)}`;
  return (
    <td className={`${cellClass} ${tone}`} title={since}>
      <span className="inline-flex items-center gap-1">
        {replaced ? 'Replaced by a newer one' : RUNNER_BASE_STATE_LABELS[base.state] ?? base.state}
        {base.state === 'failed' && base.lastError && <MaterialSymbol icon="info" size={12} />}
      </span>
    </td>
  );
}
