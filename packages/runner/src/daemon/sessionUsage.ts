// The largest folders of a running session (session.usage), read in its session
// host at low priority and for a limited time.
import type { SessionUsage } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import { HOST_CLAUDE_HOME } from './containers.ts';
import { DaemonError } from './errors.ts';
import { parseDockerSize } from './inventory.ts';

/** Folders that tools fill, wherever they are in a repository. Each name is one row. */
const HEAVY_FOLDERS = ['node_modules', 'bin', 'obj', 'target', 'dist', '.git', '.venv', '.next', '.nuget', '.gradle'];
const MAX_FOLDERS = 10;
const TIME_LIMIT_S = 30;

/**
 * Prints `# <section>` lines, each followed by that section: the engine's
 * `system df` as JSON, or `du` lines (KiB, tab, path). The heavy folders come
 * before the workspace's own, which contain them, so output cut off by the time
 * limit is still right about what it has.
 */
export const USAGE_SCRIPT = `echo '# home'; cd "$2" && du -x -k -d 1 . 2>/dev/null
echo '# docker'; docker system df -v --format '{{json .}}' 2>/dev/null
echo '# heavy'; cd "$1" || exit 0
find . -xdev -type d \\( ${HEAVY_FOLDERS.map((name) => `-name ${name}`).join(' -o ')} \\) -prune -print0 2>/dev/null | xargs -0 -r du -s -x -k 2>/dev/null
echo '# ws'; du -x -k -d 1 . 2>/dev/null
exit 0
`;

type Folder = SessionUsage['folders'][number];

export async function readSessionUsage(docker: string, run: CommandRunner, host: { containerId: string; workspaceDir: string }): Promise<SessionUsage> {
  const r = await run(
    docker,
    ['exec', host.containerId, 'nice', '-n', '19', 'timeout', String(TIME_LIMIT_S), 'sh', '-c', USAGE_SCRIPT, 'sh', host.workspaceDir, HOST_CLAUDE_HOME],
    { timeoutMs: (TIME_LIMIT_S + 10) * 1000 },
  );
  const folders = parseUsage(r.stdout);
  if (folders.length === 0) throw new DaemonError('internal', `the session's folders could not be read (exit ${r.code}): ${r.stderr.trim()}`);
  return { at: new Date().toISOString(), folders };
}

/** The largest folders in USAGE_SCRIPT's output. */
export function parseUsage(output: string): Folder[] {
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('# ')) sections.set(line.slice(2), (current = []));
    else if (line) current.push(line);
  }
  const du = (section: string) => (sections.get(section) ?? []).flatMap((line) => {
    const m = /^(\d+)\t\.\/(.+)$/.exec(line);
    return m ? [{ path: m[2], bytes: Number(m[1]) * 1024 }] : [];
  });
  const out: Folder[] = du('home').map((f) => ({ part: 'home', ...f }));
  const heavy = new Map<string, number>();
  const heavyIn = new Map<string, number>();
  for (const { path, bytes } of du('heavy')) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const top = path.split('/')[0];
    heavy.set(name, (heavy.get(name) ?? 0) + bytes);
    heavyIn.set(top, (heavyIn.get(top) ?? 0) + bytes);
  }
  for (const [path, bytes] of heavy) out.push({ part: 'ws', path, bytes });
  for (const { path, bytes } of du('ws')) out.push({ part: 'ws', path, bytes: bytes - (heavyIn.get(path) ?? 0) });
  out.push(...dockerFolders(sections.get('docker')?.[0] ?? ''));
  return out.filter((f) => f.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, MAX_FOLDERS);
}

function dockerFolders(json: string): Folder[] {
  let df: { Images?: { Repository?: string; Tag?: string; UniqueSize?: string }[]; Volumes?: { Name?: string; Size?: string }[]; BuildCache?: { Size?: string }[] };
  try {
    df = JSON.parse(json);
  } catch {
    return [];
  }
  return [
    ...(df.Images ?? []).map((i): Folder => ({ part: 'docker', path: `image ${i.Repository}:${i.Tag}`, bytes: parseDockerSize(i.UniqueSize) })),
    ...(df.Volumes ?? []).map((v): Folder => ({ part: 'docker', path: `volume ${v.Name}`, bytes: parseDockerSize(v.Size) })),
    { part: 'docker', path: 'build cache', bytes: (df.BuildCache ?? []).reduce((n, c) => n + parseDockerSize(c.Size), 0) },
  ];
}
