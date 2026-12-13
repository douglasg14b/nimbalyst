// In-session notices for runner session problems that do not stop the turn
// (packages/runner/docs/CLAUDE_CONFIG.md "Reporting"). Each problem is shown once
// per session: its key is remembered in the session's metadata, so neither a later
// turn nor an app restart shows it again.
import { createHash } from 'crypto';
import { RUNNER_NODE_VERSION, SKILL_DEPS_COMMANDS, type HookCheckResult, type SkillDepsResult } from '@nimbalyst/runner/protocol';

/** Session metadata key: the keys of the notices this session has shown. */
export const RUNNER_NOTICES_METADATA_KEY = 'runnerConfigNotices';
/** At most this many keys are kept per session, the newest. */
const MAX_KEYS = 200;

export interface RunnerNotice {
  /** Stable for the same problem, so it is shown once. */
  key: string;
  /** One line for the session transcript. */
  text: string;
}

/** What session setup reported about the runner's Dev Container Features (SessionInfo). */
export interface RunnerEnvironmentFacts {
  featuresMissing?: string[];
  featuresFailed?: string;
}

function noticeKey(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
}

/** The Feature's short name: ghcr.io/devcontainers/features/node@sha256:... -> node. */
function featureName(ref: string): string {
  return ref.replace(/[@:][^/]*$/, '').split('/').pop() || ref;
}

export function hookNotice(h: HookCheckResult): RunnerNotice {
  return {
    key: noticeKey('hook', h.file, h.event, h.command, h.reason ?? ''),
    text: `Runner: the ${h.event} hook "${h.command.slice(0, 200)}" from ${h.file} is disabled in this session; it cannot start in the runner's dev container: ${h.reason ?? 'unknown reason'}`,
  };
}

export function skillDepsNotice(d: SkillDepsResult): RunnerNotice {
  return {
    key: noticeKey('deps', d.dir, d.lockHash),
    text: `Runner: the dependencies of ${d.dir} could not be installed (${SKILL_DEPS_COMMANDS[d.tool] ?? d.tool}): ${d.reason ?? 'the install failed'}. It runs without them in this session; the install is tried again when its lockfile changes or the session is rebuilt.`,
  };
}

export function skillDepsPendingNotice(d: SkillDepsResult): RunnerNotice {
  return {
    key: noticeKey('deps-pending', d.dir, d.lockHash),
    text: `Runner: the dependencies of ${d.dir} were not installed: ${d.reason ?? 'the time limit was used up'}. It runs without them until then.`,
  };
}

/** The install step itself could not run or finish for some folders (the report's error). */
export function skillDepsErrorNotice(error: string): RunnerNotice {
  return {
    key: noticeKey('deps-error', error),
    text: `Runner: skill dependencies could not all be installed in this session: ${error}`,
  };
}

export function copyNotice(reason: string, rebuilt: boolean): RunnerNotice {
  return {
    key: noticeKey('copy', reason),
    text: `Runner: your Claude config could not be copied to this session: ${reason}. The CLI runs ${rebuilt ? 'without your settings, skills and hooks' : 'with the copy it already has'}.`,
  };
}

export function environmentNotice(facts: RunnerEnvironmentFacts | undefined): RunnerNotice | null {
  const missing = facts?.featuresMissing?.filter((f) => typeof f === 'string' && f) ?? [];
  if (missing.length === 0) return null;
  const short = missing.map(featureName);
  const why = facts?.featuresFailed ? `: ${facts.featuresFailed}` : '';
  // A container built before a Feature was added to the table can have Node but lack Corepack.
  const effect = short.includes('node')
    ? `so the runner's Node ${RUNNER_NODE_VERSION} is not available and the image's own runtimes are used`
    : `so the runner's ${short.map((n) => (n === 'corepack' ? 'Corepack (its pnpm)' : n)).join(' and ')} is not available`;
  return {
    key: noticeKey('features', ...[...missing].sort()),
    text: `Runner: this session's dev container was built without the runner's Dev Container Features (${short.join(', ')}), ${effect}${why}`,
  };
}

/** The keys this session has shown, from its metadata. */
export function shownNoticeKeys(metadata: Record<string, unknown> | null | undefined): string[] {
  const value = metadata?.[RUNNER_NOTICES_METADATA_KEY];
  return Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string') : [];
}

/** The notices not shown yet (each once, in order), and the metadata value that remembers them all. */
export function newNotices(notices: RunnerNotice[], shown: string[]): { fresh: RunnerNotice[]; keys: string[] } {
  const seen = new Set(shown);
  const fresh: RunnerNotice[] = [];
  for (const n of notices) {
    if (seen.has(n.key)) continue;
    seen.add(n.key);
    fresh.push(n);
  }
  return { fresh, keys: [...shown, ...fresh.map((n) => n.key)].slice(-MAX_KEYS) };
}
