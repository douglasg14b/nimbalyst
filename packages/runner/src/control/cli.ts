// Control server introspection from a terminal, over the HTTP state API.
//
//   node src/control/cli.ts status
//   node src/control/cli.ts sessions [state]
//   node src/control/cli.ts events [limit]
//   node src/control/cli.ts bases [runnerId] [--all]   (--all includes deleted bases)
//   node src/control/cli.ts environments
//
// CONTROL_URL: the control server (http(s):// or ws(s)://, default http://localhost:8787).
// The client token comes from CONTROL_TOKEN or the file named by CONTROL_TOKEN_FILE.
// Add --json for raw output.
import { readFileSync } from 'node:fs';
import type { ControlBaseRecord, ControlEnvironmentRecord, ControlEvent, ControlRunnerRecord, ControlSessionRecord } from '../protocol/messages.ts';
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
    ['SESSION', 'RUNNER', 'STATE', 'IDLE', 'PROCS', 'WS', 'HOME', 'DOCKER', 'KIT', 'ERROR'],
    ...sessions.map((s) => [
      s.sessionId, s.runnerId, s.state, ago(s.lastActiveAt, now), String(s.processes),
      formatBytes(s.bytes.ws), formatBytes(s.bytes.home), formatBytes(s.bytes.docker),
      s.kitConfirmedAt ? (Date.parse(s.kitConfirmedAt) >= Date.parse(s.lastActiveAt) ? `confirmed #${s.kitSeq ?? '?'}` : `stale #${s.kitSeq ?? '?'}`) : 'none',
      s.lastError ?? '',
    ]),
  ]);
}

export function formatRunners(runners: ControlRunnerRecord[]): string {
  if (runners.length === 0) return '(no runners)';
  return table([
    ['RUNNER', 'NAME', 'ONLINE', 'SESSIONS DISK', 'BUDGET', 'DISK FREE', 'STORE FREE'],
    ...runners.map((r) => [
      r.runnerId, r.name, r.online ? 'yes' : 'no', formatBytes(r.nimBytes), formatBytes(r.budgetBytes),
      r.disk ? `${formatBytes(r.disk.free)} of ${formatBytes(r.disk.total)}` : '-',
      r.store ? `${formatBytes(r.store.free)} of ${formatBytes(r.store.total)}${r.store.reflink ? '' : ' (no reflink)'}` : '-',
    ]),
  ]);
}

export function formatBases(bases: ControlBaseRecord[], now = Date.now()): string {
  if (bases.length === 0) return '(no bases)';
  return table([
    ['BASE', 'RUNNER', 'STATE', 'ENVIRONMENT', 'REPO', 'SIZE', 'EXCLUSIVE', 'USES', 'LAST USED', 'AGE', 'ERROR'],
    ...bases.map((b) => [
      b.baseId, b.runnerId, b.state, b.envKey.slice(0, 16), b.repoId.slice(0, 10), formatBytes(b.bytes), formatBytes(b.exclusiveBytes),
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

export function formatEvents(events: ControlEvent[]): string {
  if (events.length === 0) return '(no events)';
  return table([
    ['ID', 'AT', 'KIND', 'RUNNER', 'SESSION', 'DETAIL'],
    ...events.map((e) => [String(e.id), e.at, e.kind, e.runnerId ?? '', e.sessionId ?? '', e.detail ? JSON.stringify(e.detail) : '']),
  ]);
}

async function main(argv: string[]): Promise<void> {
  const asJson = argv.includes('--json');
  const all = argv.includes('--all');
  const [command = 'status', arg] = argv.filter((a) => a !== '--json' && a !== '--all');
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
  } else {
    throw new Error(`unknown command ${command}; use status, sessions [state], events [limit], bases [runnerId] [--all] or environments`);
  }
  console.log(out);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`control cli: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
