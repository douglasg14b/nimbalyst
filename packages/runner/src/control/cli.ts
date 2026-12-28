// Control server introspection from a terminal, over the HTTP state API, runner updates and one repair.
//
//   node src/control/cli.ts status
//   node src/control/cli.ts sessions [state]
//   node src/control/cli.ts events [limit]
//   node src/control/cli.ts bases [runnerId] [--all]   (--all includes deleted bases)
//   node src/control/cli.ts environments
//   node src/control/cli.ts memory [repoId]       (what session VMs used of their memory, per repo and VM size)
//   node src/control/cli.ts operations [kind]    (the 50 newest, e.g. kind session.start)
//   node src/control/cli.ts summary [since]       (per kind and start source; since: ISO time or 24h, 7d)
//   node src/control/cli.ts update <runnerId> [--force]   (the runner checks for a newer version now and applies it once
//                                                 nothing runs; --force: at once, the running turns are saved and continued after)
//   node src/control/cli.ts release-uploads      (frees repos an interrupted upload blocks on a runner before 0.1.15)
//
// CONTROL_URL: the control server (http(s):// or ws(s)://, default http://localhost:8787).
// The client token comes from CONTROL_TOKEN or the file named by CONTROL_TOKEN_FILE.
// Add --json for raw output.
import { readFileSync } from 'node:fs';
import { ControlClient } from '../client/controlClient.ts';
import type {
  ControlBaseRecord,
  ControlEnvironmentRecord,
  ControlEvent,
  ControlOperationRecord,
  ControlOperationSummaryRow,
  ControlRunnerRecord,
  ControlSessionRecord,
  ProcessInfo,
  RepoMemory,
} from '../protocol/messages.ts';
import { formatMemorySize } from './memory.ts';
import { formatBytes } from './policy.ts';

export function httpBase(url: string): string {
  return url.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/v1\/connect\/?$/, '').replace(/\/+$/, '');
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

const ago = (iso: string | undefined, now: number): string => {
  if (!iso) return '-';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

export function formatSessions(sessions: ControlSessionRecord[], now = Date.now()): string {
  if (sessions.length === 0) return '(no sessions)';
  return table([
    ['SESSION', 'RUNNER', 'STATE', 'IDLE', 'PROCS', 'WS', 'HOME', 'DOCKER', 'WORK', 'ERROR'],
    ...sessions.map((s) => [
      s.sessionId, s.runnerId, s.state, ago(s.lastActiveAt, now), String(s.processes),
      formatBytes(s.bytes.ws), formatBytes(s.bytes.home), formatBytes(s.bytes.docker),
      s.work === 'none' ? 'none' : `${s.work} #${s.turn}`,
      [s.lastError, s.work === 'unsaved' ? s.saveError : undefined].filter(Boolean).join('; '),
    ]),
  ]);
}

export function formatRunners(runners: ControlRunnerRecord[], now = Date.now()): string {
  if (runners.length === 0) return '(no runners)';
  return table([
    ['RUNNER', 'NAME', 'VERSION', 'ONLINE', 'SESSIONS DISK', 'BUDGET', 'DISK FREE', 'STORE FREE', 'UPDATE'],
    ...runners.map((r) => [
      r.runnerId, r.name, r.daemonVersion ?? '-', `${r.online ? 'yes' : 'no'}${r.outdated ? ', outdated' : ''}${r.pausedForSpace ? ', paused: full' : ''}${r.restarting ? ', restarting' : ''}`, formatBytes(r.nimBytes), formatBytes(r.budgetBytes),
      r.disk ? `${formatBytes(r.disk.free)} of ${formatBytes(r.disk.total)}` : '-',
      r.store ? `${formatBytes(r.store.free)} of ${formatBytes(r.store.total)}${r.store.reflink ? '' : ' (no reflink)'}` : '-',
      r.update ? `${r.update.state} ${ago(r.update.at, now)} ago: ${r.update.message}` : '-',
    ]),
  ]);
}

/** The scheme and start of the config hash, plus the runtime key at the end, so bases under different Node pins tell apart. */
function shortEnvKey(envKey: string): string {
  return envKey.length <= 30 ? envKey : `${envKey.slice(0, 16)}…${envKey.slice(-12)}`;
}

export function formatBases(bases: ControlBaseRecord[], now = Date.now()): string {
  if (bases.length === 0) return '(no bases)';
  return table([
    ['BASE', 'RUNNER', 'STATE', 'ENVIRONMENT', 'REPO', 'SIZE', 'EXCLUSIVE', 'USES', 'LAST USED', 'AGE', 'ERROR'],
    ...bases.map((b) => [
      b.baseId, b.runnerId, b.state, shortEnvKey(b.envKey), b.repoId.slice(0, 10), formatBytes(b.bytes), formatBytes(b.exclusiveBytes),
      String(b.useCount), ago(b.lastUsedAt, now), ago(b.createdAt, now), b.lastError ?? '',
    ]),
  ]);
}

export function formatEnvironments(envs: ControlEnvironmentRecord[], now = Date.now()): string {
  if (envs.length === 0) return '(no environments)';
  return table([
    ['REPO', 'ENVIRONMENT', 'LAST COMMIT', 'LAST SEEN', 'FIRST SEEN'],
    ...envs.map((e) => [e.repoId.slice(0, 10), e.envKey, e.lastCommit.slice(0, 10), ago(e.lastSeenAt, now), ago(e.firstSeenAt, now)]),
  ]);
}

/** USED: the highest use by programs in each VM run. HELD: the most each took of the runner's memory. */
export function formatMemory(repos: RepoMemory[]): string {
  if (repos.length === 0) return '(no session VM was measured yet)';
  return table([
    ['REPO', 'VM SIZE', 'SESSIONS', 'VMS', 'USED AVG', 'USED P50', 'USED P95', 'USED MAX', 'HELD P95', 'HELD MAX'],
    ...repos.map((r) => [
      r.repoId?.slice(0, 10) ?? '-', formatMemorySize(r.limitBytes), String(r.sessions), String(r.runs), formatMemorySize(r.avgUsedBytes),
      ...[r.peakUsed.p50, r.peakUsed.p95, r.peakUsed.max, r.peakHeld.p95, r.peakHeld.max].map(formatMemorySize),
    ]),
  ]);
}

const secs = (ms: number | null | undefined): string => (ms === null || ms === undefined ? '-' : ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);

export function formatOperations(ops: ControlOperationRecord[]): string {
  if (ops.length === 0) return '(no operations)';
  return table([
    ['ID', 'STARTED', 'KIND', 'RUNNER', 'SESSION', 'SOURCE', 'OUTCOME', 'DURATION', 'BYTES', 'PHASES', 'ERROR'],
    ...ops.map((o) => [
      String(o.id), o.startedAt, o.kind, o.runnerId, o.sessionId ?? o.baseId ?? '', o.source ?? '', o.outcome, secs(o.durationMs),
      o.bytes !== undefined ? formatBytes(o.bytes) : '', o.phases ? Object.entries(o.phases).map(([k, v]) => `${k}=${secs(v)}`).join(' ') : '',
      (o.error ?? '').split('\n')[0].slice(0, 80),
    ]),
  ]);
}

export function formatSummary(rows: ControlOperationSummaryRow[]): string {
  if (rows.length === 0) return '(no operations)';
  return table([
    ['KIND', 'SOURCE', 'COUNT', 'OK', 'FAILED', 'REFUSED', 'P50', 'P95', 'MAX'],
    ...rows.map((r) => [r.kind, r.source ?? '', String(r.count), String(r.ok), String(r.failures), String(r.refused), secs(r.p50Ms), secs(r.p95Ms), secs(r.maxMs)]),
  ]);
}

export function formatEvents(events: ControlEvent[]): string {
  if (events.length === 0) return '(no events)';
  return table([
    ['ID', 'AT', 'KIND', 'RUNNER', 'SESSION', 'DETAIL'],
    ...events.map((e) => [String(e.id), e.at, e.kind, e.runnerId ?? '', e.sessionId ?? '', e.detail ? JSON.stringify(e.detail) : '']),
  ]);
}

/** Resolves to what became of it. */
function endInput(client: ControlClient, runnerId: string, { sessionId, processId }: ProcessInfo, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('still running'), timeoutMs);
    const done = (text: string): void => {
      clearTimeout(timer);
      resolve(text);
    };
    const upload = client.openProcess({ runnerId, sessionId, attachProcessId: processId });
    upload.stdout.resume();
    upload.stderr.resume();
    upload.once('exit', () => done('released'));
    upload.once('error', (error) => done((error as { code?: unknown }).code === 'process_gone' ? 'already gone' : `not released: ${error.message}`));
    upload.stdin.end();
  });
}

/**
 * A runner before 0.1.15 cannot kill an interrupted upload: it waits for input
 * forever, blocks its repo, and keeps the runner too busy to update itself. Ending
 * its input makes it exit. Only a process whose session is not up is touched: the
 * CLI needs a running session, so such a process is an upload.
 */
export async function releaseUploads(url: string, token: string, state: { runners: ControlRunnerRecord[]; processes: Record<string, ProcessInfo[]>; sessions: { active: string[] } }, timeoutMs = 20_000): Promise<string> {
  const lines: string[] = [];
  const client = new ControlClient();
  client.on('error', () => {}); // it retries; the timeout below reports
  try {
    await client.connect(url.replace(/^http/, 'ws'), token);
    for (const { runnerId } of state.runners.filter((r) => r.online)) {
      for (const process of state.processes[runnerId] ?? []) {
        const result = state.sessions.active.includes(process.sessionId) ? 'left alone, its session is up' : await endInput(client, runnerId, process, timeoutMs);
        lines.push(`${runnerId}  session ${process.sessionId}  started ${process.startedAt}: ${result}`);
      }
    }
  } finally {
    await client.close();
  }
  return lines.length ? lines.join('\n') : 'nothing was running on a runner when it last connected';
}

/** Has the runner start its updater. What comes of it is in `status`. */
export async function updateRunner(url: string, token: string, runnerId: string, force: boolean): Promise<string> {
  const client = new ControlClient();
  client.on('error', () => {}); // the call below reports
  try {
    await client.connect(url.replace(/^http/, 'ws'), token);
    await client.controlRpc('runner.update', { runnerId, ...(force ? { force } : {}) });
  } finally {
    await client.close();
  }
  return `${runnerId} is checking for a newer version. See \`status\` for how it goes`;
}

async function main(argv: string[]): Promise<void> {
  const asJson = argv.includes('--json');
  const all = argv.includes('--all');
  const [command = 'status', arg] = argv.filter((a) => !['--json', '--all', '--force'].includes(a));
  const token = process.env.CONTROL_TOKEN || (process.env.CONTROL_TOKEN_FILE ? readFileSync(process.env.CONTROL_TOKEN_FILE, 'utf8').trim() : '');
  if (!token) throw new Error('set CONTROL_TOKEN or CONTROL_TOKEN_FILE to a client token');
  const base = httpBase(process.env.CONTROL_URL || 'http://localhost:8787');
  const get = async (path: string): Promise<any> => {
    const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
    return res.json();
  };
  let out: string;
  if (command === 'status') {
    const state = await get('/v1/state');
    const sessions: ControlSessionRecord[] = await get('/v1/state/sessions');
    out = asJson ? JSON.stringify(state, null, 2) : [
      formatRunners(state.runners),
      '',
      `sessions by state: ${JSON.stringify(state.sessions.byState)}   open channels: ${state.sessions.openChannels}`,
      `totals: ${Object.entries(state.totals as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(', ')}`,
      `stopped or slim, not purged: ${sessions.filter((s) => s.state === 'stopped' || s.state === 'slim').length}`,
      '',
      formatSessions(sessions.filter((s) => s.state !== 'purged')),
    ].join('\n');
  } else if (command === 'sessions') {
    const sessions = await get(`/v1/state/sessions${arg ? `?state=${encodeURIComponent(arg)}` : ''}`);
    out = asJson ? JSON.stringify(sessions, null, 2) : formatSessions(sessions);
  } else if (command === 'events') {
    const events = await get(`/v1/state/events?limit=${encodeURIComponent(arg ?? '50')}`);
    out = asJson ? JSON.stringify(events, null, 2) : formatEvents(events);
  } else if (command === 'bases') {
    const query = new URLSearchParams({ ...(arg ? { runnerId: arg } : {}), ...(all ? { includeDeleted: '1' } : {}) }).toString();
    const bases = await get(`/v1/state/bases${query ? `?${query}` : ''}`);
    out = asJson ? JSON.stringify(bases, null, 2) : formatBases(bases);
  } else if (command === 'environments') {
    const envs = await get('/v1/state/environments');
    out = asJson ? JSON.stringify(envs, null, 2) : formatEnvironments(envs);
  } else if (command === 'memory') {
    const memory = await get(`/v1/state/memory${arg ? `?repoId=${encodeURIComponent(arg)}` : ''}`);
    out = asJson ? JSON.stringify(memory, null, 2) : formatMemory(memory.repos);
  } else if (command === 'operations') {
    const ops = await get(`/v1/state/operations?limit=50${arg ? `&kind=${encodeURIComponent(arg)}` : ''}`);
    out = asJson ? JSON.stringify(ops, null, 2) : formatOperations(ops);
  } else if (command === 'summary') {
    const summary = await get(`/v1/state/operations/summary${arg ? `?since=${encodeURIComponent(arg)}` : ''}`);
    out = asJson ? JSON.stringify(summary, null, 2) : `since ${summary.since ?? 'the beginning'}\n${formatSummary(summary.rows)}`;
  } else if (command === 'update') {
    if (!arg) throw new Error('update needs a runner id; see status');
    await get('/v1/state'); // fails when the control server cannot be reached; the client would keep trying
    out = await updateRunner(base, token, arg, argv.includes('--force'));
  } else if (command === 'release-uploads') {
    out = await releaseUploads(base, token, await get('/v1/state'));
  } else {
    throw new Error(`unknown command ${command}; use status, sessions [state], events [limit], bases [runnerId] [--all], environments, memory [repoId], operations [kind], summary [since], update <runnerId> [--force] or release-uploads`);
  }
  console.log(out);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`control cli: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
