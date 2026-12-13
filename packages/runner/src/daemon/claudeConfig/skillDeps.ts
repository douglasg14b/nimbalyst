// Skill dependencies (docs/CLAUDE_CONFIG.md, "Skill dependencies"). After the
// user's Claude config is unpacked, every copied folder with an npm or pnpm lockfile
// gets its dependencies installed with that lockfile's own tool (pnpm is Corepack's),
// inside the dev container, as the session user, before the turn. The copy never
// carries node_modules.
//
// State, all in the session's Claude home:
// - <folder>/node_modules/SKILL_DEPS_MARKER: the lockfile's sha256, written only
//   after a complete install. config.import moves a marked node_modules into the
//   new copy of its folder (importScript.ts), so an unchanged lockfile is kept.
// - SKILL_DEPS_FAILED_FILE: `<sha256>\t<folder>` per install that failed or timed
//   out. Outside the owned entries, so a re-import keeps it: that lockfile is not
//   tried again until it changes or the session is rebuilt (a new home).
import {
  SKILL_DEPS_TIMEOUT_SECONDS,
  type SkillDepsReport,
  type SkillDepsResult,
  type SkillDepsTool,
} from '../../protocol/claudeConfig.ts';
import { ensureOk, type CommandResult, type CommandRunner } from '../command.ts';
import { CLI_PATH_PRELUDE, inHost, type ExecTarget } from '../exec.ts';

/** In a folder's node_modules: the sha256 of the lockfile it was installed from. */
export const SKILL_DEPS_MARKER = '.nimbalyst-lock-sha256';
/** In the Claude home, beside the owned entries: the installs that failed, `<sha256>\t<folder>` per line. */
export const SKILL_DEPS_FAILED_FILE = '.nimbalyst-skill-deps-failed';

/**
 * Lockfile names, in the order that picks one when a folder has several. Yarn is not
 * supported: a folder whose only lockfile is yarn.lock is not listed, so it gets nothing.
 */
const LOCKFILES: ReadonlyArray<readonly [string, SkillDepsTool]> = [
  ['npm-shrinkwrap.json', 'npm'],
  ['package-lock.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
];

/**
 * Lists the copied lockfiles, run by sh in the session host as root with the home
 * path and the owned entries. node_modules is never searched, so a dependency's own
 * lockfile is not a folder to install. Prints `L\t<sha256>\t<marker or ->\t<lockfile>`
 * per lockfile and `F\t<line>` per line of the failure records.
 */
export const SKILL_DEPS_LIST_SCRIPT = `h="$1"; shift
cd "$h" || exit 0
for n in "$@"; do
  [ -d "$n" ] && [ ! -L "$n" ] || continue
  find "$n" -name node_modules -prune -o -type f \\( ${LOCKFILES.map(([name]) => `-name ${name}`).join(' -o ')} \\) -print
done | while IFS= read -r f; do
  d=\${f%/*}
  s=$(sha256sum "$f" | cut -c1-64) || continue
  m=-
  if [ -f "$d/node_modules/${SKILL_DEPS_MARKER}" ]; then m=$(head -c 64 "$d/node_modules/${SKILL_DEPS_MARKER}"); fi
  printf 'L\\t%s\\t%s\\t%s\\n' "$s" "\${m:--}" "$f"
done
if [ -f "${SKILL_DEPS_FAILED_FILE}" ]; then
  while IFS= read -r l; do printf 'F\\t%s\\n' "$l"; done < "${SKILL_DEPS_FAILED_FILE}"
fi
`;

/** One folder whose dependencies config.import handles. */
export interface SkillDepsUnit {
  dir: string;
  tool: SkillDepsTool;
  lockHash: string;
  /** install: run the tool now. kept: its node_modules is marked with this lockfile. skipped: failed for it before. */
  action: 'install' | 'kept' | 'skipped';
}

/** The folders to handle from SKILL_DEPS_LIST_SCRIPT's output, and the failure records it read. */
export function planSkillDeps(stdout: string): { units: SkillDepsUnit[]; failed: Map<string, string> } {
  const found = new Map<string, { rank: number; tool: SkillDepsTool; lockHash: string; marker: string }>();
  const failed = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const parts = line.replace(/\r$/, '').split('\t');
    if (parts[0] === 'F' && parts.length === 3 && /^[0-9a-f]{64}$/.test(parts[1]) && parts[2]) {
      failed.set(parts[2], parts[1]);
      continue;
    }
    if (parts[0] !== 'L' || parts.length !== 4 || !/^[0-9a-f]{64}$/.test(parts[1])) continue;
    const file = parts[3];
    const slash = file.lastIndexOf('/');
    if (slash <= 0) continue;
    const dir = file.slice(0, slash);
    const rank = LOCKFILES.findIndex(([name]) => name === file.slice(slash + 1));
    if (rank < 0) continue;
    const current = found.get(dir);
    if (!current || rank < current.rank) found.set(dir, { rank, tool: LOCKFILES[rank][1], lockHash: parts[1], marker: parts[2] });
  }
  const units = [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dir, f]): SkillDepsUnit => ({
      dir,
      tool: f.tool,
      lockHash: f.lockHash,
      action: f.marker === f.lockHash ? 'kept' : failed.get(dir) === f.lockHash ? 'skipped' : 'install',
    }));
  return { units, failed };
}

/**
 * The installs, run by /bin/sh in the dev container as the session user, with the
 * CLI's PATH, and the Claude home in the container as $1. Folder i comes in
 * NIMDEP_<i>_DIR, _TOOL and _HASH, NIMDEP_COUNT folders, NIMDEP_SECONDS for all of
 * them. Each install runs under `timeout` with the time left, so a slow one is killed
 * inside the container (not only its docker exec). The marker is removed before and
 * written after a complete install only. Prints `<i> ok`, `<i> fail <reason>` (the
 * tool's first three lines that mention an error, else its last three) or
 * `<i> pending` (no time left to start it) per folder.
 */
export const SKILL_DEPS_INSTALL_SCRIPT = `${CLI_PATH_PRELUDE}
export CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
home=$1
end=$(( $(date +%s) + \${NIMDEP_SECONDS:-${SKILL_DEPS_TIMEOUT_SECONDS}} ))
tmo=
if command -v timeout >/dev/null 2>&1; then tmo=timeout; fi
log=$(mktemp)
i=0
while [ "$i" -lt "\${NIMDEP_COUNT:-0}" ]; do
  eval "d=\\$NIMDEP_\${i}_DIR t=\\$NIMDEP_\${i}_TOOL s=\\$NIMDEP_\${i}_HASH"
  left=$(( end - $(date +%s) ))
  if [ "$left" -le 0 ]; then echo "$i pending"; i=$((i + 1)); continue; fi
  if ! cd "$home/$d" 2>/dev/null; then echo "$i fail the folder is missing"; i=$((i + 1)); continue; fi
  rm -f "node_modules/${SKILL_DEPS_MARKER}"
  case $t in
    npm) set -- npm ci --no-audit --no-fund ;;
    pnpm) set -- pnpm install --frozen-lockfile ;;
    *) echo "$i fail unknown tool $t"; i=$((i + 1)); continue ;;
  esac
  if [ -n "$tmo" ]; then set -- timeout -k 10 "$left" "$@"; fi
  if "$@" >"$log" 2>&1; then
    mkdir -p node_modules && printf '%s' "$s" > "node_modules/${SKILL_DEPS_MARKER}" && echo "$i ok" || echo "$i fail the marker could not be written"
  elif [ "$(date +%s)" -ge "$end" ]; then
    echo "$i fail it did not finish within the time limit and was stopped"
  else
    printf '%s fail %s\\n' "$i" "$({ grep -i -m 3 'err' "$log" || tail -n 3 "$log"; } | tr '\\r\\n' '  ' | cut -c1-400)"
  fi
  i=$((i + 1))
done
rm -f "$log"
`;

/** The variables SKILL_DEPS_INSTALL_SCRIPT reads for these folders. */
export function skillDepsEnv(units: SkillDepsUnit[], seconds: number): Record<string, string> {
  const env: Record<string, string> = { NIMDEP_COUNT: String(units.length), NIMDEP_SECONDS: String(seconds) };
  units.forEach((u, i) => {
    env[`NIMDEP_${i}_DIR`] = u.dir;
    env[`NIMDEP_${i}_TOOL`] = u.tool;
    env[`NIMDEP_${i}_HASH`] = u.lockHash;
  });
  return env;
}

/** Outcomes from SKILL_DEPS_INSTALL_SCRIPT's output, by folder index. */
export function parseInstallOutcomes(stdout: string): Map<number, { state: 'installed' | 'failed' | 'pending'; reason?: string }> {
  const out = new Map<number, { state: 'installed' | 'failed' | 'pending'; reason?: string }>();
  for (const line of stdout.split('\n')) {
    const m = /^(\d+) (ok|fail|pending)(?: (.*))?$/.exec(line.trimEnd());
    if (!m) continue;
    if (m[2] === 'ok') out.set(Number(m[1]), { state: 'installed' });
    else if (m[2] === 'pending') out.set(Number(m[1]), { state: 'pending', reason: 'not started: the installs before it used up the time limit; it is tried on the next copy of the config (after a change to it, an app restart or a rebuild)' });
    else out.set(Number(m[1]), { state: 'failed', reason: (m[3] ?? '').trim().slice(0, 400) || 'the install failed' });
  }
  return out;
}

/** How the install step reaches the session: its home in the session host, and the dev container. */
export interface SkillDepsIO {
  /** Runs SKILL_DEPS_LIST_SCRIPT in the session host. */
  list(): Promise<CommandResult>;
  /** Runs SKILL_DEPS_INSTALL_SCRIPT in the dev container with these variables. */
  install(env: Record<string, string>, timeoutMs: number): Promise<CommandResult>;
  /** Replaces SKILL_DEPS_FAILED_FILE (empty text removes it). */
  writeFailed(text: string): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Installs the dependencies of every copied folder with a lockfile whose
 * node_modules is not already installed from it, within `seconds` in all. Never
 * throws: a folder without an outcome is left as it was, and the report's error
 * says why.
 */
export async function installSkillDeps(io: SkillDepsIO, seconds = SKILL_DEPS_TIMEOUT_SECONDS): Promise<SkillDepsReport> {
  let plan: ReturnType<typeof planSkillDeps>;
  try {
    plan = planSkillDeps(ensureOk(await io.list(), 'listing lockfiles').stdout);
  } catch (error) {
    return { installs: [], error: `the lockfiles could not be listed: ${message(error)}` };
  }
  const { units, failed } = plan;
  const errors: string[] = [];
  const toInstall = units.filter((u) => u.action === 'install');
  const outcomes = new Map<SkillDepsUnit, { state: 'installed' | 'failed' | 'pending'; reason?: string }>();
  if (toInstall.length > 0) {
    try {
      // The in-container timeouts end the installs; this only backs them up.
      const result = await io.install(skillDepsEnv(toInstall, seconds), (seconds + 60) * 1000);
      const parsed = parseInstallOutcomes(result.stdout);
      toInstall.forEach((u, i) => { const o = parsed.get(i); if (o) outcomes.set(u, o); });
      const missing = toInstall.length - outcomes.size;
      if (missing > 0) {
        const detail = result.code === 0 ? '' : ` (exit ${result.code}: ${result.stderr.trim().split('\n').slice(-3).join(' ')})`;
        errors.push(`${missing} folder(s) were not installed${detail}`);
      }
    } catch (error) {
      errors.push(`the installs did not run: ${message(error)}`);
    }
  }

  const installs: SkillDepsResult[] = [];
  const nextFailed = new Map<string, string>();
  for (const u of units) {
    const base = { dir: u.dir, tool: u.tool, lockHash: u.lockHash };
    if (u.action === 'kept') {
      installs.push({ ...base, state: 'kept' });
    } else if (u.action === 'skipped') {
      nextFailed.set(u.dir, u.lockHash);
      installs.push({ ...base, state: 'skipped', reason: 'its install failed before for this lockfile; it is tried again when the lockfile changes or the session is rebuilt' });
    } else {
      const o = outcomes.get(u);
      if (!o) continue;
      if (o.state === 'failed') nextFailed.set(u.dir, u.lockHash);
      installs.push({ ...base, state: o.state, ...(o.reason ? { reason: o.reason } : {}) });
    }
  }
  // Records of folders gone or with a new lockfile are dropped; the file is rewritten only when it changes.
  const same = nextFailed.size === failed.size && [...nextFailed].every(([dir, hash]) => failed.get(dir) === hash);
  if (!same) {
    try {
      await io.writeFailed([...nextFailed].map(([dir, hash]) => `${hash}\t${dir}\n`).join(''));
    } catch (error) {
      errors.push(`the failed installs could not be recorded, so they are tried again on the next copy: ${message(error)}`);
    }
  }
  return { installs, ...(errors.length > 0 ? { error: errors.join('; ') } : {}) };
}

/**
 * The install step on a running session: the lockfiles are listed and the failure
 * records kept in the session host (as root, in its Claude home volume); the
 * installs run in the dev container exactly as the CLI is started (exec.ts): same
 * user and PATH, in the Claude home as the container sees it.
 */
export function dockerSkillDepsIO(opts: {
  docker: string;
  run: CommandRunner;
  /** The Claude home in the session host. */
  home: string;
  /** The same home inside the dev container. */
  containerHome: string;
  entries: readonly string[];
  target: ExecTarget;
}): SkillDepsIO {
  const { docker, run, home, containerHome, entries, target } = opts;
  return {
    list() {
      return run(docker, ['exec', target.hostId, 'sh', '-c', SKILL_DEPS_LIST_SCRIPT, 'sh', home, ...entries], { timeoutMs: 60_000 });
    },
    install(env, timeoutMs) {
      const flags = Object.keys(env).flatMap((name) => ['-e', name]);
      const args = inHost(target.hostId, [
        'exec', '-u', target.user, '-w', containerHome, ...flags, target.containerId,
        '/bin/sh', '-c', SKILL_DEPS_INSTALL_SCRIPT, 'sh', containerHome,
      ], flags);
      return run(docker, args, { env: { ...process.env, ...env }, timeoutMs });
    },
    async writeFailed(text) {
      const script = 'f="$1/$2"; if [ -z "$3" ]; then rm -f "$f"; exit 0; fi; cat > "$f" && chown "$(stat -c %u:%g "$1")" "$f"';
      ensureOk(await run(docker, ['exec', '-i', target.hostId, 'sh', '-c', script, 'sh', home, SKILL_DEPS_FAILED_FILE, text ? '1' : ''], { input: text, timeoutMs: 30_000 }), 'recording failed installs');
    },
  };
}
