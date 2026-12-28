import React, { useEffect, useState } from 'react';
import type { ControlRpcMethods } from '@nimbalyst/runner/protocol';
import type { RunnerRecord } from '../../../store/atoms/runners';
import { formatMemory, memoryView } from '../../Runners/runnerFormat';
import { RunnerRepoName } from './RunnerBases';
import { DiskBar } from './RunnerStorage';
import { cellClass, headCellClass, hintClass, numberCellClass, numberHeadCellClass, subheadingClass } from './runnersPanelStyles';

type MemoryReport = ControlRpcMethods['state.memory']['result'];

/** What session VMs did with memory, as the control server recorded it; null until it is read, and when it records none. */
export function useMemoryReport(runnerId: string, sessionId?: string, refreshes = 0): MemoryReport | null {
  const [report, setReport] = useState<MemoryReport | null>(null);
  useEffect(() => {
    let current = true;
    window.electronAPI.invoke('runner:get-memory', { runnerId, ...(sessionId ? { sessionId } : {}) }).then(
      (result) => { if (current && result?.success) setReport(result.memory ?? null); },
      () => {}, // Settings shows why a control server cannot be reached.
    );
    return () => { current = false; };
  }, [runnerId, sessionId, refreshes]);
  return report;
}

/** Settings > Runners: what a runner's session VMs take of its memory and could take, and what each repository's sessions needed so far. */
export function RunnerMemory({ runner, refreshes }: { runner: RunnerRecord; refreshes: number }) {
  const repos = useMemoryReport(runner.runnerId, undefined, refreshes)?.repos ?? [];
  const view = memoryView(runner);
  if (!view && repos.length === 0) return null;
  const total = runner.memory?.totalBytes ?? 0;
  const mark = view && view.scaleBytes > total ? { bytes: total, title: `All the runner has for sessions: ${formatMemory(total)}` } : null;

  return (
    <div className="runner-memory mt-4" data-testid="runner-memory">
      <div className={subheadingClass}>Memory</div>
      {view && (
        <div className="mt-2.5">
          <DiskBar name="Memory for sessions" total={total} scale={view.scaleBytes} segments={view.segments} mark={mark} format={formatMemory}>
            {mark && (
              <div className={`${hintClass} runner-memory-mark flex items-start gap-1.5 mt-1 select-text`}>
                <span aria-hidden="true" className="w-0.5 h-3 mt-[3px] ml-1 mr-0.5 shrink-0 bg-[var(--nim-text)]" />
                <span>{mark.title}</span>
              </div>
            )}
            <p className={`${hintClass} mt-1 select-text`}>{view.text}</p>
          </DiskBar>
        </div>
      )}
      {repos.length > 0 && (
        <div className="runner-memory-repos overflow-x-auto mt-2">
          <table className="w-full text-[12px] text-[var(--nim-text)] select-text">
            <thead className="text-[var(--nim-text-muted)]">
              <tr>
                <th className={headCellClass}>Repository</th>
                <th className={numberHeadCellClass}>Session size</th>
                <th className={numberHeadCellClass}>Sessions</th>
                <th className={numberHeadCellClass} title="What programs used, averaged over the time the sessions ran.">Average use</th>
                <th className={numberHeadCellClass} title="Half of the session starts never used more than this.">Usual peak</th>
                <th className={numberHeadCellClass} title="19 of 20 session starts never used more than this.">High peak</th>
                <th className={numberHeadCellClass} title="The most any session's programs used.">Highest</th>
              </tr>
            </thead>
            <tbody>
              {repos.map((repo) => (
                <tr key={`${repo.repoId} ${repo.limitBytes}`} className="border-t border-[var(--nim-border)]">
                  <td className={cellClass}><RunnerRepoName repoId={repo.repoId ?? undefined} /></td>
                  <td className={numberCellClass}>{formatMemory(repo.limitBytes)}</td>
                  <td className={numberCellClass} title={`Started ${repo.runs} times`}>{repo.sessions}</td>
                  <td className={numberCellClass}>{formatMemory(repo.avgUsedBytes)}</td>
                  <td className={numberCellClass}>{formatMemory(repo.peakUsed.p50)}</td>
                  <td className={numberCellClass}>{formatMemory(repo.peakUsed.p95)}</td>
                  <td className={numberCellClass} title={`With files kept in memory: ${formatMemory(repo.peakHeld.max)}`}>{formatMemory(repo.peakUsed.max)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
