import React from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import { LOCAL_RUNNER_ID, runnerListAtom, runnersConfiguredAtom } from '../../store/atoms/runners';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';

interface RunnerSelectorProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Null: the session runs on this computer. */
  runnerId: string | null;
  onRunnerChange: (runnerId: string | null) => void;
  /** The project the new session belongs to; defaults to the window's active project. */
  workspacePath?: string | null;
}

/**
 * Where a Claude Agent session's CLI runs: this computer, or a runner (the
 * local runner in Docker here, or a remote one). Shown only while the choice is
 * open (before the first turn) and only once a runner is set up in Settings > Runners.
 *
 * Picking a runner asks main to prebuild the project's environment there
 * (`runner:prepare`), so the first message finds it ready.
 */
export function RunnerSelector({ open, onOpenChange, runnerId, onRunnerChange, workspacePath }: RunnerSelectorProps) {
  const configured = useAtomValue(runnersConfiguredAtom);
  const runners = useAtomValue(runnerListAtom);
  const activeWorkspacePath = useAtomValue(activeWorkspacePathAtom);
  const projectPath = workspacePath ?? activeWorkspacePath;
  const menu = useFloatingMenu({ placement: 'top-start', offsetPx: 4, open, onOpenChange });
  const { isOpen, setIsOpen } = menu;

  if (!configured && !runnerId) return null;

  const current = runnerId ? runners.find((r) => r.runnerId === runnerId) : null;
  const label = runnerId ? current?.name || runnerId : 'Local';
  const options: Array<{ id: string | null; name: string; detail?: string; online?: boolean }> = [
    { id: null, name: 'Local', detail: 'This computer' },
    ...runners.map((r) => ({
      id: r.runnerId,
      name: r.name || r.runnerId,
      online: r.online,
      ...(r.runnerId === LOCAL_RUNNER_ID ? { detail: 'Docker on this computer' } : {}),
    })),
  ];
  if (runnerId && !current) options.push({ id: runnerId, name: runnerId, detail: 'Not listed by the control server' });

  return (
    <div className="runner-selector relative inline-block">
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        data-testid="runner-selector"
        className="flex items-center gap-1 px-2 py-[3px] rounded-xl text-[11px] font-medium transition-all duration-200 outline-none whitespace-nowrap bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] border border-[var(--nim-border)] cursor-pointer hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)]"
        onClick={() => setIsOpen(!isOpen)}
        aria-label={`Runs on: ${label}`}
        title="Where this session's Claude Code runs. Fixed after the first message."
      >
        <MaterialSymbol icon={runnerId ? 'developer_board' : 'computer'} size={12} />
        <span>{label}</span>
        <MaterialSymbol icon="expand_more" size={14} className={`transition-transform duration-200 shrink-0 ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            className="runner-selector-menu min-w-[180px] overflow-y-auto rounded-lg p-1 z-[1000] bg-[var(--nim-bg)] border border-[var(--nim-border)] shadow-[0_4px_12px_rgba(0,0,0,0.15)]"
          >
            {options.map((option) => {
              const selected = option.id === runnerId;
              return (
                <button
                  key={option.id ?? 'local'}
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`flex items-center justify-between gap-2 px-2 py-1.5 w-full border-none rounded text-xs cursor-pointer transition-[background] duration-150 text-left text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] ${
                    selected ? 'bg-[var(--nim-bg-secondary)] text-[var(--nim-primary)]' : ''
                  }`}
                  onClick={() => {
                    onRunnerChange(option.id);
                    setIsOpen(false);
                    if (option.id && projectPath) {
                      // Fire and forget: main logs the outcome and the bases show in Settings > Runners.
                      window.electronAPI.invoke('runner:prepare', { workspacePath: projectPath, runnerId: option.id })
                        .catch((error: unknown) => console.error('[RunnerSelector] runner:prepare failed:', error));
                    }
                  }}
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <MaterialSymbol icon={option.id ? 'developer_board' : 'computer'} size={12} />
                    <span className="truncate">{option.name}</span>
                    {option.id && option.online !== undefined && (
                      <span className={`text-[10px] ${option.online ? 'text-[var(--nim-success)]' : 'text-[var(--nim-text-faint)]'}`}>
                        {option.online ? 'online' : option.id === LOCAL_RUNNER_ID ? 'stopped, starts when used' : 'offline'}
                      </span>
                    )}
                    {option.detail && <span className="text-[10px] text-[var(--nim-text-faint)] truncate">{option.detail}</span>}
                  </span>
                  {selected && <MaterialSymbol icon="check" size={14} />}
                </button>
              );
            })}
          </div>
        </FloatingPortal>
      )}
    </div>
  );
}
