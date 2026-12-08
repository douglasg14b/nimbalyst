import React, { useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  FloatingPortal,
  autoUpdate,
  flip,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { windowControlsClearance } from '@nimbalyst/runtime/ui/floating/windowControlsClearance';
import {
  runnerNameAtom,
  runnerSessionRecordAtom,
  sessionPortForwardsAtom,
  sessionRunnerBranchAtom,
  sessionRunnerIdAtom,
  sessionRunnerUncommittedAtom,
} from '../../store/atoms/runners';
import { RUNNER_VM_STATE_LABELS, formatRunnerBytes, formatRunnerTime, sessionDiskBytes } from '../Runners/runnerFormat';
import { RunnerPortsPanel } from '../Runners/RunnerPortsPanel';

/** Header chip for the session in view when it is a runner session: runner name and VM state; click for its ports. */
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
  const forwards = useAtomValue(sessionPortForwardsAtom(sessionId));
  const [open, setOpen] = useState(false);

  const floating = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 }), windowControlsClearance()],
  });
  const click = useClick(floating.context);
  const dismiss = useDismiss(floating.context);
  const role = useRole(floating.context, { role: 'dialog' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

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
    'Click for the ports of its dev container.',
  ].join('\n');

  return (
    <>
      <button
        type="button"
        ref={floating.refs.setReference}
        {...getReferenceProps()}
        className="runner-session-chip shrink-0 flex items-center gap-1 mr-2 px-1.5 py-px rounded text-[0.625rem] font-medium bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] whitespace-nowrap cursor-pointer hover:bg-[var(--nim-bg-hover)]"
        title={open ? undefined : details}
        data-testid="runner-session-chip"
      >
        <MaterialSymbol icon="developer_board" size={12} />
        <span className="max-w-[10rem] overflow-hidden text-ellipsis">{name}</span>
        <span className={tone}>{state}</span>
        {uncommitted ? <span className="runner-session-chip-uncommitted text-[var(--nim-warning)]">uncommitted changes</span> : null}
        {forwards.length > 0 ? (
          <span className="runner-session-chip-ports flex items-center gap-0.5 text-[var(--nim-primary)]" data-testid="runner-session-chip-ports">
            <MaterialSymbol icon="lan" size={12} />
            {forwards.length === 1 ? `:${forwards[0].remotePort}` : `${forwards.length} ports`}
          </span>
        ) : null}
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={floating.refs.setFloating}
            style={floating.floatingStyles}
            {...getFloatingProps()}
            className="runner-session-chip-popover z-50 w-96 max-h-[28rem] overflow-y-auto rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-elevated,var(--nim-bg))] shadow-lg p-3"
            data-testid="runner-session-chip-popover"
          >
            <div className="runner-session-chip-popover-head flex items-baseline justify-between mb-2">
              <span className="text-xs font-semibold text-[var(--nim-text)]">Ports</span>
              <span className="text-[0.625rem] text-[var(--nim-text-faint)]">{name} - VM {state}</span>
            </div>
            <RunnerPortsPanel sessionId={sessionId} />
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
