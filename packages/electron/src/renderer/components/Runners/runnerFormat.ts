import type { RunnerSessionRecord } from '../../store/atoms/runners';

export function formatRunnerBytes(bytes: number | undefined | null): string {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function sessionDiskBytes(record: RunnerSessionRecord): number {
  return (record.bytes?.ws ?? 0) + (record.bytes?.home ?? 0) + (record.bytes?.docker ?? 0);
}

/** User-facing VM state of a runner session. */
export const RUNNER_VM_STATE_LABELS: Record<string, string> = {
  creating: 'starting',
  running: 'running',
  stopped: 'stopped',
  slim: 'slim',
  evicted: 'evicted',
  purged: 'purged',
  failed: 'failed',
};

/** Where a runner session's work is, as people read it. */
export const RUNNER_WORK_LABELS: Record<RunnerSessionRecord['work'], string> = {
  none: 'Nothing to save',
  working: 'Working',
  unsaved: 'Not saved yet',
  saved: 'On the runner only',
  copied: 'On this computer',
};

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
