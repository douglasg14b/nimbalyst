import { isCompleted, isSuperseded, type SessionMemory, type SessionUsage } from '@nimbalyst/runner/protocol';
import type { RunnerBaseRecord, RunnerRecord, RunnerSessionRecord } from '../../store/atoms/runners';

/**
 * Decimal units, like the budget, the control server's messages and Docker. From
 * 100 MB in GB, so that the sizes in a list compare at a glance.
 */
export function formatRunnerBytes(bytes: number | undefined | null): string {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= (units[unit] === 'MB' ? 100 : 1000) && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0 || value >= 100) return `${Math.round(value)} ${units[unit]}`;
  const text = value.toFixed(1);
  return `${value >= 10 ? text.replace(/\.0$/, '') : text} ${units[unit]}`;
}

export function sessionDiskBytes(record: RunnerSessionRecord): number {
  return (record.bytes?.ws ?? 0) + (record.bytes?.home ?? 0) + (record.bytes?.docker ?? 0);
}

/** User-facing VM state of a runner session. */
export const RUNNER_VM_STATE_LABELS: Record<string, string> = {
  creating: 'starting',
  running: 'running',
  stopped: 'stopped',
  // Its Docker disk is gone too, which the Docker size shows.
  slim: 'stopped',
  evicted: 'freed',
  purged: 'freed',
  failed: 'failed',
};

// ---------------------------------------------------------------- runner

/** A runner's state. One that restarts is offline for a part of that time. */
export function runnerStateLabel(runner: RunnerRecord): string {
  if (runner.restarting) return 'restarting to update';
  return runner.online ? 'online' : 'offline';
}

/** What "Force update" does to the runner's sessions, for its confirmation. */
export function forceUpdateMessage(sessions: RunnerSessionRecord[]): string {
  const working = sessions.filter((s) => s.work === 'working').length;
  const effect = working === 0
    ? 'No turn is running on it now.'
    : working === 1
      ? '1 running turn is stopped and saved, and continues by itself once the runner is back.'
      : `${working} running turns are stopped and saved, and continue by themselves once the runner is back.`;
  return `${effect} If there is no newer version, nothing is stopped.`;
}

// ---------------------------------------------------------------- storage

export type DiskSegmentKey =
  | 'bases' | 'sessions' | 'shared'
  | 'store' | 'docker' | 'history' | 'homes' | 'other' | 'used'
  | 'programs' | 'fileCache' | 'reserved' | 'growth'
  | 'free';

export interface DiskSegment {
  key: DiskSegmentKey;
  label: string;
  bytes: number;
}

/**
 * Splits a disk into `parts`, whatever else is in use (`rest`), and free space.
 * They always add up to `total`: the parts are measured one after the other, so
 * together they can come out larger than what is in use, and are scaled down then.
 */
function splitDisk(disk: { total: number; free: number }, parts: DiskSegment[], rest: Omit<DiskSegment, 'bytes'>): DiskSegment[] {
  const free = Math.min(Math.max(disk.free, 0), disk.total);
  const used = disk.total - free;
  const sum = parts.reduce((n, part) => n + Math.max(part.bytes, 0), 0);
  const scale = sum > used ? used / sum : 1;
  const fitted = parts.map((part) => ({ ...part, bytes: Math.floor(Math.max(part.bytes, 0) * scale) }));
  const left = used - fitted.reduce((n, part) => n + part.bytes, 0);
  return [
    ...[...fitted, { ...rest, bytes: left }].filter((part) => part.bytes > 0),
    { key: 'free', label: 'Free', bytes: free },
  ];
}

/** What fills the session storage; null when the runner reports none. */
export function storeSegments(runner: RunnerRecord, sessions: RunnerSessionRecord[], bases: RunnerBaseRecord[]): DiskSegment[] | null {
  if (!runner.store || runner.store.total <= 0) return null;
  const inSessions = sessions.reduce((n, s) => n + (s.bytes?.ws ?? 0) + (s.bytes?.docker ?? 0) + (s.homeInStore ? s.bytes?.home ?? 0 : 0), 0);
  return splitDisk(runner.store, [
    { key: 'bases', label: 'Prebuilt environments', bytes: bases.reduce((n, base) => n + (base.state === 'ready' ? base.bytes : 0), 0) },
    { key: 'sessions', label: 'Sessions', bytes: inSessions },
  ], { key: 'shared', label: 'Shared between sessions' });
}

/** What fills the runner's system disk; only used and free when the runner does not say what, null when it reports no disk. */
export function systemSegments(runner: RunnerRecord): DiskSegment[] | null {
  const { disk, system } = runner;
  if (!disk || disk.total <= 0) return null;
  if (!system) return splitDisk(disk, [], { key: 'used', label: 'Used' });
  return splitDisk(disk, [
    { key: 'store', label: 'Session storage', bytes: system.storeFile },
    { key: 'docker', label: 'Docker images and cache', bytes: system.dockerImages + system.imageCache },
    { key: 'history', label: 'Project history and saved work', bytes: system.projectHistory + system.saves },
    { key: 'homes', label: 'Claude files of older sessions', bytes: system.sessionHomes },
  ], { key: 'other', label: 'Other' });
}

export interface CleanupView {
  /** Used bytes of the session storage at which cleanup starts. */
  startBytes: number;
  /** One or two sentences: when it starts, what it does now, and what it cannot free. */
  text: string;
  /** Set when the budget is larger than the storage and so does nothing. */
  budgetWarning?: string;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** When cleanup of the session storage starts and what stands in its way; null without a storage or its marks. */
export function cleanupView(runner: RunnerRecord, sessions: RunnerSessionRecord[]): CleanupView | null {
  const { store, cleanup, budgetBytes, nimBytes } = runner;
  if (!store || store.total <= 0 || !cleanup) return null;
  // The budget also counts the Claude files on the system disk, and starts cleanup too when it is reached first.
  const budgetStart = Math.max(0, budgetBytes - Math.max(0, nimBytes - store.used));
  const byBudget = budgetBytes > 0 && budgetStart < cleanup.startBytes;
  const startBytes = byBudget ? budgetStart : cleanup.startBytes;

  const held = sessions.filter((s) => sessionDiskBytes(s) > 0);
  const working = held.filter((s) => s.work === 'working').length;
  const unsaved = held.filter((s) => s.work === 'unsaved').length;
  const blocked = [
    ...(working ? [`${working} ${working === 1 ? 'is' : 'are'} working`] : []),
    ...(unsaved ? [`${unsaved} ${unsaved === 1 ? 'is' : 'are'} not saved`] : []),
  ].join(', ');
  const active = runner.online && store.used > startBytes;
  const canFree = held.length > working + unsaved;

  let text = `Cleanup starts at ${formatRunnerBytes(startBytes)}${byBudget ? `, because of its budget of ${formatRunnerBytes(budgetBytes)}` : ''}`;
  text += active && canFree ? ', and is freeing space now.' : '.';
  if (blocked) {
    text += active && !canFree
      ? ` It has no session left to free: ${blocked}.`
      : ` It cannot free ${count(working + unsaved, 'session', 'sessions')}: ${blocked}.`;
  }
  return {
    startBytes,
    text,
    ...(budgetBytes > store.total && !byBudget
      ? { budgetWarning: `The cleanup budget (${formatRunnerBytes(budgetBytes)}) is larger than this storage (${formatRunnerBytes(store.total)}), so cleanup uses the storage size instead.` }
      : {}),
  };
}

// ---------------------------------------------------------------- memory

/** In the units a VM's size is given in: "12gb" of a devcontainer.json is 12 GiB. */
export function formatMemory(bytes: number): string {
  return `${Number((Math.max(0, bytes) / 1024 ** 3).toFixed(1))} GB`;
}

export interface MemoryView {
  segments: DiskSegment[];
  /** What the bar's full width stands for: the runner's memory, or all VMs at full size when that is more. */
  scaleBytes: number;
  text: string;
}

/** The memory of a runner's session VMs, from what programs use now to what all of them could take; null when the runner does not report it. */
export function memoryView({ memory }: RunnerRecord): MemoryView | null {
  if (!memory || memory.totalBytes <= 0) return null;
  const { totalBytes, freeBytes, limitBytes } = memory;
  // Each one is a part of the next.
  const held = memory.heldBytes;
  const used = Math.min(memory.usedBytes, held);
  const reserved = Math.max(memory.reservedBytes, held);
  const limit = Math.max(limitBytes, reserved);
  const segments: DiskSegment[] = [
    { key: 'programs', label: 'Used by programs', bytes: used },
    { key: 'fileCache', label: 'Files kept in memory', bytes: held - used },
    { key: 'reserved', label: 'Reserved, not used yet', bytes: reserved - held },
    { key: 'growth', label: 'Could still be asked for', bytes: limit - reserved },
    { key: 'free', label: 'Not given to a session', bytes: totalBytes - limit },
  ];
  const most = limit > totalBytes
    ? `If every session used its full size, they would need ${formatMemory(limit)}, more than the ${formatMemory(totalBytes)} there is.`
    : `If every session used its full size, they would need ${formatMemory(limit)} of ${formatMemory(totalBytes)}.`;
  return {
    segments: segments.filter((segment) => segment.bytes > 0),
    scaleBytes: Math.max(totalBytes, limit),
    text: limit === 0 ? 'No session VM is running.' : `${formatMemory(reserved)} is reserved and ${formatMemory(freeBytes)} is free right now. ${most}`,
  };
}

/** For the session list: what a running VM takes now, or the most the last one took; null when it was never measured. */
export function sessionMemoryLabel(session: RunnerSessionRecord): { text: string; running: boolean } | null {
  const { memory } = session;
  if (!memory) return null;
  const size = formatMemory(memory.limitBytes);
  return session.state === 'running'
    ? { text: `${formatMemory(memory.usedBytes ?? memory.heldBytes)} of ${size}`, running: true }
    : { text: `at most ${formatMemory(memory.peakUsedBytes ?? memory.peakHeldBytes)} of ${size}`, running: false };
}

/** A session's memory over all its VM runs, for its details. `runs` is empty until they are read. */
export function sessionMemoryRows(session: RunnerSessionRecord, runs: SessionMemory[]): Array<{ label: string; bytes: number }> {
  const { memory } = session;
  if (!memory) return [];
  // The session's own record is newer than the run in the list it belongs to.
  const all = [memory, ...runs.filter((run) => run.since !== memory.since)];
  const readings = all.reduce((n, run) => n + run.readings, 0);
  const answered = all.some((run) => run.peakUsedBytes !== undefined);
  return [
    ...(session.state === 'running' ? [
      ...(memory.usedBytes !== undefined ? [{ label: 'Used by programs now', bytes: memory.usedBytes }] : []),
      { label: 'Taken from the runner now', bytes: memory.heldBytes },
    ] : []),
    ...(answered ? [
      { label: 'Used by programs, average', bytes: all.reduce((n, run) => n + (run.avgUsedBytes ?? run.avgHeldBytes) * run.readings, 0) / readings },
      { label: 'Used by programs, at most', bytes: Math.max(...all.map((run) => run.peakUsedBytes ?? 0)) },
    ] : []),
    { label: 'Taken from the runner, at most', bytes: Math.max(...all.map((run) => run.peakHeldBytes)) },
    { label: 'Size of its VM', bytes: memory.limitBytes },
  ];
}

// ---------------------------------------------------------------- sessions

/** The runner dropped the session's disks: to make room, or because it was archived or deleted. */
function isFreed(session: RunnerSessionRecord): boolean {
  return session.state === 'evicted' || session.state === 'purged';
}

/** All a session takes on its runner, with a save that waits to be fetched. */
export function sessionTotalBytes(session: RunnerSessionRecord): number {
  return sessionDiskBytes(session) + (session.save?.bytes ?? 0);
}

/** The sessions that still take space on the runner, or wait there to be fetched, largest first. */
export function listedSessions(sessions: RunnerSessionRecord[]): RunnerSessionRecord[] {
  return sessions
    .filter((s) => !isFreed(s) || s.save)
    .sort((a, b) => sessionTotalBytes(b) - sessionTotalBytes(a) || b.lastActiveAt.localeCompare(a.lastActiveAt));
}

/** A session's state on the runner, as people read it. */
export function sessionStateLabel(session: RunnerSessionRecord, runner: RunnerRecord): string {
  if (runner.pausedForSpace && session.state === 'running' && session.work === 'working') return 'paused';
  return RUNNER_VM_STATE_LABELS[session.state] ?? session.state;
}

const NOTHING_LEFT = 'nothing of it is left on the runner';

/** Why the session's last turn is not saved, when that is known. */
function notSavedReason(session: RunnerSessionRecord): string | undefined {
  if (session.work !== 'unsaved') return undefined;
  return session.saveError ?? (sessionTotalBytes(session) === 0 ? NOTHING_LEFT : undefined);
}

export type WorkTone = 'ok' | 'waiting' | 'error' | 'working' | 'none';

/** Where a session's work is. `here`: the session is on this computer, which is what a copy means then. */
export function sessionWork(session: RunnerSessionRecord, here: boolean): { label: string; tone: WorkTone } {
  switch (session.work) {
    case 'none':
      return { label: 'Nothing to save', tone: 'none' };
    case 'working':
      return { label: 'Working', tone: 'working' };
    case 'copied':
      return here ? { label: 'On this computer', tone: 'ok' } : { label: 'Copied', tone: 'none' };
    case 'saved':
      return { label: 'On the runner only', tone: 'waiting' };
    case 'unsaved': {
      const reason = notSavedReason(session);
      return reason ? { label: `Not saved: ${reason}`, tone: 'error' } : { label: 'Not saved yet', tone: 'waiting' };
    }
  }
}

/** The work exists nowhere but on the runner. */
export function isOnlyOnRunner(session: RunnerSessionRecord): boolean {
  return session.work === 'saved' || session.work === 'unsaved';
}

/** "2 sessions have work only on the runner · 1 could not be saved"; null when there is nothing to say. */
export function onlyOnRunnerText(sessions: RunnerSessionRecord[]): string | null {
  const only = sessions.filter(isOnlyOnRunner);
  const failed = only.filter((s) => notSavedReason(s)).length;
  const kept = only.length - failed;
  const parts = [
    ...(kept ? [`${count(kept, 'session has', 'sessions have')} work only on the runner`] : []),
    ...(failed ? [kept ? `${failed} could not be saved` : `${count(failed, 'session', 'sessions')} could not be saved`] : []),
  ];
  return parts.length ? parts.join(' · ') : null;
}

const isWorking = (session: RunnerSessionRecord): boolean => session.processes > 0 || session.work === 'working';

/** Why the control server would refuse session.save now (saveNow() in its lifecycle.ts); null when it would not. */
function saveRefusal(session: RunnerSessionRecord, runner: RunnerRecord): string | null {
  if (isWorking(session)) return 'Claude is working. The work is saved when the turn ends.';
  if (session.work === 'none') return 'There is nothing to save.';
  if (session.work !== 'unsaved') return 'The work is saved already.';
  if (isFreed(session) || sessionDiskBytes(session) === 0) return 'Nothing of this session is left on the runner to save.';
  return runner.outdated ? 'The runner has to update itself first.' : null;
}

/** The same for session.free (canFree() in its policy.ts). */
function freeRefusal(session: RunnerSessionRecord): string | null {
  if (isWorking(session)) return 'Claude is working in this session.';
  if (session.work === 'unsaved') return 'The work is not saved yet.';
  return isFreed(session) ? 'Its space is free already.' : null;
}

/** Why each action on a session is not possible now; null for one that is. */
export function sessionRefusals(session: RunnerSessionRecord, runner: RunnerRecord): Record<'save' | 'free' | 'remove', string | null> {
  const offline = runner.online ? null : 'The runner is offline.';
  return { save: offline ?? saveRefusal(session, runner), free: offline ?? freeRefusal(session), remove: offline };
}

/** What "Delete from runner" loses, for its confirmation. `here`: the session is on this computer; undefined while that is not known. */
export function deleteFromRunnerWarning(session: RunnerSessionRecord, here: boolean | undefined): string {
  const partly = here && session.copiedTurn ? ` This computer has the work up to turn ${session.copiedTurn} of ${session.turn}.` : '';
  if (session.work === 'none') return 'Nothing is lost: Claude never started in this session.';
  if (session.work === 'working') return `Claude is working in this session. It is stopped, and the work of this turn is lost.${partly}`;
  if (session.work === 'copied') {
    if (here) return 'Nothing is lost: the work is on this computer. Your next message in the session sets it up on the runner again.';
    return here === undefined
      ? 'The work was copied from the runner. Whether it is on this computer is not known yet.'
      : 'The work was copied from the runner, but this session is not on this computer. Unless another computer has it, it is lost.';
  }
  if (sessionTotalBytes(session) === 0) return `This removes the entry only: ${NOTHING_LEFT}.${partly}`;
  return `The runner has the only copy of this session's latest work. Deleting it loses that work for good.${partly}`;
}

/** What the details of a session say about its work, its last error and its place in the cleanup. */
export function sessionNotes(
  session: RunnerSessionRecord, here: boolean | undefined, copyError?: { message: string; at: string },
): Array<{ text: string; error?: boolean }> {
  const notes: Array<{ text: string; error?: boolean }> = [];
  if (session.work === 'unsaved' && session.saveError) {
    notes.push({ text: `The runner could not save the last turn: ${session.saveError}`, error: true }, { text: 'It tries again by itself.' });
  }
  if (session.save) {
    notes.push(here === false
      ? { text: 'This session is not on this computer, so its saved work stays on the runner.' }
      : copyError
        ? { text: `Copying the saved work to this computer failed ${formatRunnerTimeShort(copyError.at)}: ${copyError.message}. It is tried again by itself.`, error: true }
        : { text: 'The work is saved on the runner. This computer copies it by itself.' });
  }
  if (isFreed(session)) notes.push({ text: 'Its space on the runner is freed. The next message sets it up again, without git-ignored files and Docker data.' });
  if (session.lastError) notes.push({ text: `Last error: ${session.lastError}`, error: true });
  if (isCompleted(session) && !isFreed(session)) {
    notes.push({ text: 'Marked complete: once its work is saved, it is stopped and its Docker data deleted. An hour later all its space is freed.' });
  }
  return notes;
}

/** A folder of session.usage as people read it. */
export function usageFolderLabel({ part, path }: SessionUsage['folders'][number]): string {
  if (part === 'docker') return `Docker ${path}`;
  return part === 'home' ? `Claude files: ${path}` : path;
}

// ---------------------------------------------------------------- prebuilt environments

/** How many sessions with files on the runner were cloned from this environment. */
export function sessionsUsingBase(base: RunnerBaseRecord, sessions: RunnerSessionRecord[]): number {
  return sessions.filter((s) => s.baseId === base.baseId && !isFreed(s)).length;
}

/** A ready environment that a newer one has replaced. */
export function isReplacedBase(base: RunnerBaseRecord, bases: RunnerBaseRecord[]): boolean {
  return base.state === 'ready' && isSuperseded(base, bases);
}

/** User-facing state of a prebuilt environment. */
export const RUNNER_BASE_STATE_LABELS: Record<string, string> = {
  building: 'Building',
  ready: 'Ready',
  failed: 'Failed',
  deleted: 'Deleted',
};

/** An environment key as people read it: "dev container 1a2b3c4" or "Default image". */
export function formatEnvKey(envKey: string): string {
  // The digit is the runner's dev container layout and the optional last part the runtime key
  // (runnerGit.ts DEFAULT_ENV_KEY, RUNTIME_KEY); older bases without it may still be listed.
  if (/^default\d+(:[0-9a-f]+)?$/.test(envKey)) return 'Default image';
  const match = /^(dc|dcj)\d+:([0-9a-f]+)(:[0-9a-f]+)?$/.exec(envKey);
  return match ? `dev container ${match[2].slice(0, 7)}` : envKey;
}

export function shortSha(sha: string | undefined | null): string {
  return sha ? sha.slice(0, 7) : '-';
}

export function formatRunnerTime(iso: string | undefined | null): string {
  if (!iso) return '-';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
}

/** For tables: without the year and seconds. */
export function formatRunnerTimeShort(iso: string | undefined | null): string {
  if (!iso) return '-';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
