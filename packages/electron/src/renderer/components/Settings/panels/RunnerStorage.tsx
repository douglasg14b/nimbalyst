import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { RunnerBaseRecord, RunnerRecord, RunnerSessionRecord } from '../../../store/atoms/runners';
import { cleanupView, formatRunnerBytes, storeSegments, systemSegments, type DiskSegment, type DiskSegmentKey } from '../../Runners/runnerFormat';
import { subheadingClass } from './runnersPanelStyles';

const mixed = (color: string, percent: number) => `color-mix(in srgb, var(${color}) ${percent}%, var(--nim-bg))`;

/** Mixed from theme colors. The status colors keep their meaning, so none is used here. */
const SEGMENT_COLORS: Record<DiskSegmentKey, string> = {
  bases: mixed('--nim-purple', 65),
  sessions: mixed('--nim-primary', 85),
  shared: mixed('--nim-primary', 38),
  store: mixed('--nim-primary', 85),
  docker: mixed('--nim-primary', 38),
  history: mixed('--nim-purple', 65),
  homes: mixed('--nim-purple', 30),
  other: 'var(--nim-text-faint)',
  used: mixed('--nim-primary', 85),
  programs: mixed('--nim-primary', 85),
  fileCache: mixed('--nim-primary', 38),
  reserved: mixed('--nim-purple', 65),
  growth: mixed('--nim-purple', 30),
  free: 'var(--nim-bg-secondary)',
};

const SEGMENT_HINTS: Partial<Record<DiskSegmentKey, string>> = {
  sessions: 'What only one session holds: what each one wrote since it started.',
  shared: 'Files several sessions share, and an environment while it is being built.',
  fileCache: 'Files Linux keeps in memory after reading them. The sessions give this back when memory runs short.',
  reserved: 'Kept for the running sessions, so that each has room to work.',
  growth: 'What the running sessions could take on top, up to their full size.',
};

/** Settings > Runners: what fills a runner's session storage and its system disk, and when cleanup starts. */
export function RunnerStorage({ runner, sessions, bases }: { runner: RunnerRecord; sessions: RunnerSessionRecord[]; bases: RunnerBaseRecord[] }) {
  const store = storeSegments(runner, sessions, bases);
  const system = systemSegments(runner);
  if (!store && !system) return null;
  const cleanup = cleanupView(runner, sessions);

  return (
    <div className="runner-storage mt-4" data-testid="runner-storage">
      <div className={subheadingClass}>Storage</div>
      <div className="mt-2.5 flex flex-col gap-4">
        {store && (
          <DiskBar
            name="Session storage"
            total={runner.store!.total}
            segments={store}
            mark={cleanup && { bytes: cleanup.startBytes, title: `Cleanup starts at ${formatRunnerBytes(cleanup.startBytes)}` }}
          >
            {cleanup && (
              <div className="runner-storage-cleanup select-text flex items-start gap-1.5 mt-1 text-[12px] text-[var(--nim-text-muted)]">
                <span aria-hidden="true" className="w-0.5 h-3 mt-[3px] ml-1 mr-0.5 shrink-0 bg-[var(--nim-text)]" />
                <span data-testid="runner-storage-cleanup">{cleanup.text}</span>
              </div>
            )}
            {cleanup?.budgetWarning && <WarningLine text={cleanup.budgetWarning} />}
          </DiskBar>
        )}
        {system && <DiskBar name="System disk" total={runner.disk!.total} segments={system} />}
      </div>
    </div>
  );
}

export function WarningLine({ text }: { text: string }) {
  return (
    <div className="runner-warning select-text flex items-start gap-1.5 mt-1 text-[12px] text-[var(--nim-warning)]">
      <MaterialSymbol icon="warning" size={14} className="shrink-0 mt-0.5" />
      <span>{text}</span>
    </div>
  );
}

export function DiskBar(props: {
  name: string;
  total: number;
  segments: DiskSegment[];
  /** A line across the bar. */
  mark?: { bytes: number; title: string } | null;
  /** What the full width stands for, when the segments can add up to more than the total. */
  scale?: number;
  format?: (bytes: number) => string;
  children?: React.ReactNode;
}) {
  const { name, total, segments, mark, scale = total, format = formatRunnerBytes } = props;
  const percent = (bytes: number) => `${(bytes / scale) * 100}%`;
  return (
    <div className="runner-disk text-[12px] text-[var(--nim-text)]">
      <div className="flex justify-between gap-3">
        <span>{name}</span>
        <span className="tabular-nums whitespace-nowrap text-[var(--nim-text-muted)]">{format(total)}</span>
      </div>
      <div className="relative mt-1">
        <div
          className="runner-disk-bar flex h-3 rounded-[3px] overflow-hidden"
          role="img"
          aria-label={`${name}, ${format(total)}: ${segments.map((s) => `${s.label} ${format(s.bytes)}`).join(', ')}`}
        >
          {segments.map((segment) => (
            <div
              key={segment.key}
              className={segment.key === 'free' ? 'border border-l-0 border-[var(--nim-border)] rounded-r-[3px]' : 'border-r-2 border-[var(--nim-bg)]'}
              style={{ width: percent(segment.bytes), background: SEGMENT_COLORS[segment.key] }}
              title={`${segment.label}: ${format(segment.bytes)}`}
            />
          ))}
        </div>
        {mark && (
          <div
            className="runner-disk-mark absolute -top-1 -bottom-1 w-0.5 -ml-px bg-[var(--nim-text)]"
            style={{ left: percent(mark.bytes) }}
            title={mark.title}
          />
        )}
      </div>
      <div className="runner-disk-legend flex flex-wrap gap-x-[18px] gap-y-0.5 mt-1.5">
        {segments.map((segment) => (
          <span key={segment.key} className="inline-flex items-center gap-1.5" title={SEGMENT_HINTS[segment.key]}>
            <span
              aria-hidden="true"
              className={`w-[9px] h-[9px] rounded-sm shrink-0 ${segment.key === 'free' ? 'border border-[var(--nim-text-faint)]' : ''}`}
              style={{ background: SEGMENT_COLORS[segment.key] }}
            />
            {segment.label}
            <span className="tabular-nums text-[var(--nim-text-muted)]">{format(segment.bytes)}</span>
          </span>
        ))}
      </div>
      {props.children}
    </div>
  );
}
