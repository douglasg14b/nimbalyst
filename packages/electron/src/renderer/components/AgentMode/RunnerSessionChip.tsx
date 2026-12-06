import React from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { runnerNameAtom, runnerSessionRecordAtom, sessionRunnerBranchAtom, sessionRunnerIdAtom, sessionRunnerUncommittedAtom } from '../../store/atoms/runners';
import { RUNNER_VM_STATE_LABELS, formatRunnerBytes, formatRunnerTime, sessionDiskBytes } from '../Runners/runnerFormat';

/** Header chip for the session in view when it is a runner session: runner name and VM state. */
export function ActiveSessionRunnerChip({ sessionId }: { sessionId: string }) {
  const runnerId = useAtomValue(sessionRunnerIdAtom(sessionId));
  if (!runnerId) return null;
  return <RunnerSessionChip sessionId={sessionId} runnerId={runnerId} />;
}

function RunnerSessionChip({ sessionId, runnerId }: { sessionId: string; runnerId: string }) {
  const name = useAtomValue(runnerNameAtom(runnerId));
  const record = useAtomValue(runnerSessionRecordAtom(sessionId));
  const branch = useAtomValue(sessionRunnerBranchAtom(sessionId));
  const uncommitted = useAtomValue(sessionRunnerUncommittedAtom(sessionId));
  const state = record ? RUNNER_VM_STATE_LABELS[record.state] ?? record.state : 'not started';
  const tone = record?.state === 'running'
    ? 'text-[var(--nim-success)]'
    : record?.state === 'failed'
      ? 'text-[var(--nim-error)]'
      : 'text-[var(--nim-text-muted)]';
  const details = [
    `Runs on runner ${name}`,
    `VM: ${state}`,
    ...(branch ? [`Branch: ${branch}`] : []),
    ...(uncommitted ? [`Uncommitted changes on the runner, saved in the checkpoint ref refs/nimbalyst/checkpoints/${sessionId}. Ask the agent to commit them to ${branch ?? 'its branch'}.`] : []),
    ...(record ? [
      `Disk: ${formatRunnerBytes(sessionDiskBytes(record))}`,
      `Last active: ${formatRunnerTime(record.lastActiveAt)}`,
    ] : []),
    ...(record?.lastError ? [`Last error: ${record.lastError}`] : []),
  ].join('\n');

  return (
    <span
      className="runner-session-chip shrink-0 flex items-center gap-1 mr-2 px-1.5 py-px rounded text-[0.625rem] font-medium bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] whitespace-nowrap"
      title={details}
      data-testid="runner-session-chip"
    >
      <MaterialSymbol icon="developer_board" size={12} />
      <span className="max-w-[10rem] overflow-hidden text-ellipsis">{name}</span>
      <span className={tone}>{state}</span>
      {uncommitted ? <span className="runner-session-chip-uncommitted text-[var(--nim-warning)]">uncommitted changes</span> : null}
    </span>
  );
}
