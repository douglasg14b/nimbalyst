/**
 * Always-on monitor of the `git` processes the main process launches (#2198).
 *
 * Every launch is counted and attributed to the app code that asked for it. A
 * burst of launches freezes the main thread on Windows, so a "storm" (at least
 * 20 launches in each of 3 consecutive seconds, or 60 in one second) is:
 *   - logged to main.log as `[GitSpawnStorm]`: a warning on entry, at most one
 *     per minute, and a summary when it ends;
 *   - visible in the developer dashboard stats (`getGitSpawnStats`);
 *   - reported when it ends, at most once per hour, through the sink installed
 *     with `setGitSpawnStormReporter` (the `git_spawn_storm` analytics event).
 *     The sink is injected because this module loads from bootstrap.ts before
 *     userData is set, and gitClient.ts imports it, so it must not import
 *     electron or the analytics service.
 *
 * NIMBALYST_GIT_SPAWN_TRACE adds routine output, with the `[GitSpawnTrace]` prefix:
 *   =1        one line per second with launches, plus a per-call-site table every 30 s
 *   =verbose  additionally one line per launch with cwd
 * Without it nothing is logged outside storms.
 *
 * Patching `ChildProcess.prototype.spawn` covers spawn, execFile, exec and
 * simple-git, which all construct a ChildProcess. Not counted: the sync
 * variants (execSync, execFileSync, spawnSync), which do not, and git launched
 * by other processes, such as utility-process extension backends.
 *
 * simple-git launches from its own scheduler, so the stack at spawn time never
 * shows the app code that asked. `traceSimpleGit` wraps an instance so each
 * method call records its caller in AsyncLocalStorage, which follows the task
 * through the scheduler to the spawn.
 */
import { ChildProcess } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import * as path from 'path';

const MODE = (process.env.NIMBALYST_GIT_SPAWN_TRACE ?? '').trim().toLowerCase();
/** The trace env var is set: routine `[GitSpawnTrace]` output is on. The monitor itself is always on. */
export const GIT_SPAWN_TRACE_ENABLED = MODE !== '' && MODE !== '0' && MODE !== 'false';
const VERBOSE = MODE === 'verbose';
const SUMMARY_INTERVAL_MS = 30_000;

const STORM_SUSTAINED_PER_SECOND = 20;
const STORM_SUSTAINED_SECONDS = 3;
const STORM_BURST_PER_SECOND = 60;
const STORM_WARNING_INTERVAL_MS = 60_000;
const STORM_REPORT_INTERVAL_MS = 60 * 60_000;
const HISTORY_SECONDS = 300;

/** The simple-git method and a stack captured when it was called; formatted only if it launches git. */
interface SimpleGitCaller { method: string; error: Error }
const callerContext = new AsyncLocalStorage<SimpleGitCaller>();

/** Global options that come before the subcommand and take a separate value. */
const OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

export interface GitSpawnDescription {
  /** Subcommand plus its flags, with paths, revisions and values dropped: `rev-parse --verify --quiet`. */
  shape: string;
  /** `-C` target if given, else the spawn's cwd. */
  cwd: string | undefined;
  /** The executable as passed to spawn (`git` means resolved through PATH). */
  binary: string;
}

/** Null when the spawn is not a git process. Handles direct spawns and `exec('git ...')` through a shell. */
export function describeGitSpawn(file: string, args: readonly string[], cwd?: string): GitSpawnDescription | null {
  let binary = file;
  let argv: string[];
  if (/^git(\.exe)?$/i.test(path.basename(file))) {
    // ChildProcess args include argv0.
    argv = args.slice(1);
  } else {
    const command = args.join(' ');
    const match = command.match(/(?:^|[\s"'\\/])(git(?:\.exe)?)["']?\s+(.*)$/i);
    if (!match) return null;
    binary = `${path.basename(file)} -> ${match[1]}`;
    argv = match[2].replace(/["']/g, '').split(/\s+/).filter(Boolean);
  }

  let gitCwd = cwd;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) break;
    if (OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === '-C') gitCwd = argv[i + 1];
      i++;
    }
  }
  const subcommand = argv[i] ?? '(none)';
  const flags: string[] = [];
  for (const arg of argv.slice(i + 1)) {
    if (arg === '--') break;
    if (arg.startsWith('-')) flags.push(arg.split('=')[0]);
    else if (flags.length === 0 && /^[a-z][a-z-]*$/.test(arg) && ['worktree', 'remote', 'config', 'stash', 'submodule'].includes(subcommand)) {
      // Sub-subcommands like `worktree list` are part of the shape.
      flags.push(arg);
    }
    if (flags.length >= 5) break;
  }
  return { shape: [subcommand, ...flags].join(' '), cwd: gitCwd, binary };
}

/**
 * The first few app frames of a stack, innermost first, joined with ` < `.
 * Drops this module, Node internals, simple-git, and anonymous promise plumbing.
 */
export function pickCallerFrames(stack: string | undefined, depth = 3): string {
  if (!stack) return '(no stack)';
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const text = line.trim();
    if (!text.startsWith('at ')) continue;
    // This module's own frames by name, since the production bundle inlines it into index.js.
    if (/^at (\S+\.)?(captureStack|tracedSpawn|tracedMethod)\b|gitSpawnTrace\.[jt]s:|node:|[\\/]simple-git[\\/]|new Promise|<anonymous>/.test(text)) continue;
    const match = text.match(/^at (?:async )?(.*?) \((.*):(\d+):\d+\)$/) ?? text.match(/^at (?:async )?()(.*):(\d+):\d+$/);
    if (!match) continue;
    const fn = match[1] || '(anon)';
    frames.push(`${fn} (${path.basename(match[2])}:${match[3]})`);
    if (frames.length >= depth) break;
  }
  return frames.length > 0 ? frames.join(' < ') : '(no app frame)';
}

/** The stack is formatted lazily, on first read of `.stack`, so capturing is cheap. */
function captureStack(): Error {
  const previous = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const error = new Error();
  Error.stackTraceLimit = previous;
  return error;
}

/** Launches in one wall-clock second, by `caller | shape` key. */
interface SecondBucket { second: number; count: number; sites: Map<string, number> }
/** A run of seconds at or above the sustained rate, which may become or already is a storm. */
interface StormRun { startSecond: number; endSecond: number; launches: number; peak: number; sites: Map<string, number> }

/** Exactly what the `git_spawn_storm` analytics event carries. No paths, arguments or cwd. */
export interface GitSpawnStormEvent {
  peakPerSecond: number;
  durationSeconds: number;
  totalLaunches: number;
  /** Up to 3 `functionName | git subcommand` entries, most launches first. */
  topCallSites: string[];
  platform: string;
}

export interface GitSpawnStats {
  totalSinceStart: number;
  lastMinute: number;
  storm: { active: boolean; startedAt: string | null; launches: number; peakPerSecond: number };
  /** Last 5 minutes, most launches first. */
  topCallSites: Array<{ site: string; count: number }>;
}

const history: SecondBucket[] = [];
let current: SecondBucket | null = null;
let lastClosedSecond = 0;
let totalLaunches = 0;
let run: StormRun | null = null;
let storm: (StormRun & { logged: boolean }) | null = null;
let lastWarningAt = -Infinity;
let suppressedStorms = 0;
let lastReportAt = -Infinity;
let stormReporter: ((event: GitSpawnStormEvent) => void) | null = null;
let tickTimer: NodeJS.Timeout | null = null;

/** Install the sink for `git_spawn_storm`. Called once analytics is up; storms before that are not reported. */
export function setGitSpawnStormReporter(reporter: ((event: GitSpawnStormEvent) => void) | null): void {
  stormReporter = reporter;
}

function addCounts(target: Map<string, number>, source: Map<string, number>): void {
  for (const [key, n] of source) target.set(key, (target.get(key) ?? 0) + n);
}

function topEntries(counts: Map<string, number>, limit: number): Array<[string, number]> {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

function formatTopSites(counts: Map<string, number>): string {
  return topEntries(counts, 5).map(([key, n]) => `  ${n}x ${key}`).join('\n');
}

/** The first app function in a caller string, or a placeholder; never a path. */
function callerFunction(caller: string): string {
  const frame = caller.split(' < ').find((part) => !part.startsWith('simple-git.')) ?? '';
  const fn = frame.replace(/ \(.*\)$/, '');
  return /^[A-Za-z_$][\w$.]*$/.test(fn) ? fn : '(unknown)';
}

function gitSubcommand(shape: string): string {
  const word = shape.split(' ')[0];
  return /^[a-z][a-z0-9-]*$/.test(word) ? word : '(unknown)';
}

function addSecond(target: StormRun, bucket: SecondBucket): void {
  target.endSecond = bucket.second;
  target.launches += bucket.count;
  target.peak = Math.max(target.peak, bucket.count);
  addCounts(target.sites, bucket.sites);
}

/** Warn about the open storm unless a warning went out in the last minute. A storm that outlasts the limit is warned about late. */
function warnStormIfAllowed(open: StormRun & { logged: boolean }): void {
  const now = Date.now();
  if (now - lastWarningAt < STORM_WARNING_INTERVAL_MS) return;
  lastWarningAt = now;
  open.logged = true;
  const seconds = open.endSecond - open.startSecond + 1;
  const suppressed = suppressedStorms > 0 ? ` (${suppressedStorms} more storms since the last warning)` : '';
  suppressedStorms = 0;
  console.warn(
    `[GitSpawnStorm] started: ${open.launches} git launches in ${seconds}s, peak ${open.peak}/s${suppressed}; top call sites:\n` +
    formatTopSites(open.sites),
  );
}

function endStorm(): void {
  const ended = storm!;
  storm = null;
  const durationSeconds = ended.endSecond - ended.startSecond + 1;
  // A storm that ended before it could be warned about stays quiet at the end
  // too, so a flapping rate cannot fill the log; the next warning counts it.
  if (ended.logged) {
    console.warn(
      `[GitSpawnStorm] ended after ${durationSeconds}s: ${ended.launches} git launches, peak ${ended.peak}/s; top call sites:\n` +
      formatTopSites(ended.sites),
    );
  } else {
    suppressedStorms++;
  }
  const now = Date.now();
  if (!stormReporter || now - lastReportAt < STORM_REPORT_INTERVAL_MS) return;
  lastReportAt = now;
  const bySite = new Map<string, number>();
  for (const [key, n] of ended.sites) {
    // Keys are `caller | shape`; neither half contains ' | '.
    const split = key.lastIndexOf(' | ');
    const site = `${callerFunction(key.slice(0, split))} | ${gitSubcommand(key.slice(split + 3))}`;
    bySite.set(site, (bySite.get(site) ?? 0) + n);
  }
  try {
    stormReporter({
      peakPerSecond: ended.peak,
      durationSeconds,
      totalLaunches: ended.launches,
      topCallSites: topEntries(bySite, 3).map(([site]) => site),
      platform: process.platform,
    });
  } catch {
    // Reporting must never break a spawn or the tick.
  }
}

function evaluateSecond(bucket: SecondBucket): void {
  if (bucket.count < STORM_SUSTAINED_PER_SECOND) {
    run = null;
    if (storm) endStorm();
    return;
  }
  if (storm) {
    addSecond(storm, bucket);
    if (!storm.logged) warnStormIfAllowed(storm);
    return;
  }
  run ??= { startSecond: bucket.second, endSecond: bucket.second, launches: 0, peak: 0, sites: new Map() };
  addSecond(run, bucket);
  if (bucket.count >= STORM_BURST_PER_SECOND || run.endSecond - run.startSecond + 1 >= STORM_SUSTAINED_SECONDS) {
    storm = { ...run, logged: false };
    run = null;
    warnStormIfAllowed(storm);
  }
}

/** Close every second before `second`: the open bucket, then any silent gap, which counts as zero launches. */
function closeSecondsBefore(second: number): void {
  if (current && current.second < second) {
    const closed = current;
    current = null;
    history.push(closed);
    while (history[0].second <= closed.second - HISTORY_SECONDS) history.shift();
    if (GIT_SPAWN_TRACE_ENABLED) logTraceSecond(closed);
    evaluateSecond(closed);
    lastClosedSecond = closed.second;
  }
  if (second - 1 > lastClosedSecond) {
    evaluateSecond({ second: lastClosedSecond + 1, count: 0, sites: new Map() });
    lastClosedSecond = second - 1;
  }
}

/** One-shot timer that closes seconds while launches are recent, so a storm that ends in silence still ends. Idle costs nothing. */
function armTick(now: number): void {
  if (tickTimer) return;
  tickTimer = setTimeout(onTick, 1000 - (now % 1000) + 5);
  tickTimer.unref?.();
}

function onTick(): void {
  tickTimer = null;
  try {
    const now = Date.now();
    closeSecondsBefore(Math.floor(now / 1000));
    if (current || run || storm) armTick(now);
  } catch {
    // Diagnostics must never throw from a timer.
  }
}

/** Count one git launch. Exported for tests; the spawn patch is the only production caller. */
export function recordGitSpawn(desc: GitSpawnDescription, caller: string): void {
  const now = Date.now();
  const second = Math.floor(now / 1000);
  closeSecondsBefore(second);
  current ??= { second, count: 0, sites: new Map() };
  const key = `${caller} | ${desc.shape}`;
  current.count++;
  current.sites.set(key, (current.sites.get(key) ?? 0) + 1);
  totalLaunches++;
  if (GIT_SPAWN_TRACE_ENABLED) recordTrace(desc, key, caller);
  armTick(now);
}

/** Counters for the developer dashboard. Reads state only; plain data, safe to send over IPC. */
export function getGitSpawnStats(now = Date.now()): GitSpawnStats {
  const nowSecond = Math.floor(now / 1000);
  let lastMinute = 0;
  const sites = new Map<string, number>();
  for (const bucket of current ? [...history, current] : history) {
    const age = nowSecond - bucket.second;
    if (age >= HISTORY_SECONDS) continue;
    if (age < 60) lastMinute += bucket.count;
    addCounts(sites, bucket.sites);
  }
  return {
    totalSinceStart: totalLaunches,
    lastMinute,
    storm: storm
      ? { active: true, startedAt: new Date(storm.startSecond * 1000).toISOString(), launches: storm.launches, peakPerSecond: storm.peak }
      : { active: false, startedAt: null, launches: 0, peakPerSecond: 0 },
    topCallSites: topEntries(sites, 10).map(([site, count]) => ({ site, count })),
  };
}

// --- NIMBALYST_GIT_SPAWN_TRACE output -------------------------------------

interface TraceSiteStats { window: number; cwds: Set<string> }
const traceSites = new Map<string, TraceSiteStats>();
const binaries = new Set<string>();
let windowStart = Date.now();
let traceStart = Date.now();
let peakPerSecond = 0;

function logTraceSecond(bucket: SecondBucket): void {
  peakPerSecond = Math.max(peakPerSecond, bucket.count);
  const top = topEntries(bucket.sites, 4).map(([key, n]) => `${n}x ${key}`).join(' | ');
  console.warn(`[GitSpawnTrace] ${new Date(bucket.second * 1000).toISOString()} spawns=${bucket.count} :: ${top}`);
}

function logSummary(): void {
  const now = Date.now();
  closeSecondsBefore(Math.floor(now / 1000));
  const windowSec = Math.max(1, (now - windowStart) / 1000);
  const totalSec = Math.max(1, (now - traceStart) / 1000);
  const windowTotal = [...traceSites.values()].reduce((sum, s) => sum + s.window, 0);
  const rows = [...traceSites].filter(([, s]) => s.window > 0).sort((a, b) => b[1].window - a[1].window);
  const lines = rows.map(([key, s]) =>
    `  ${String(s.window).padStart(5)}  ${(s.window / windowSec).toFixed(2).padStart(6)}/s  cwds=${String(s.cwds.size).padStart(3)}  ${key}`);
  console.warn(
    `[GitSpawnTrace] summary last ${windowSec.toFixed(0)}s: ${windowTotal} spawns (${(windowTotal / windowSec).toFixed(2)}/s); ` +
    `since start ${totalLaunches} in ${totalSec.toFixed(0)}s, peak ${peakPerSecond}/s; binaries=${[...binaries].join(',')}\n` +
    `  count    rate     cwds  caller | shape\n${lines.join('\n')}`,
  );
  traceSites.clear();
  windowStart = now;
}

function recordTrace(desc: GitSpawnDescription, key: string, caller: string): void {
  let stats = traceSites.get(key);
  if (!stats) { stats = { window: 0, cwds: new Set() }; traceSites.set(key, stats); }
  stats.window++;
  if (desc.cwd) stats.cwds.add(desc.cwd);
  binaries.add(desc.binary);
  if (VERBOSE) console.warn(`[GitSpawnTrace] spawn ${desc.shape} cwd=${desc.cwd ?? '(inherit)'} caller=${caller}`);
}

/** Node's internal `ChildProcess#spawn`, which every async spawn API goes through. Not in the public types. */
interface InternalSpawnOptions { file?: string; args?: string[]; cwd?: string }
type InternalSpawn = (this: ChildProcess, options: InternalSpawnOptions) => unknown;

/**
 * Read lazily and guarded: gitClient.ts imports this module, and the many unit
 * tests that mock `child_process` without a ChildProcess export would
 * otherwise fail at import. Under such a mock the monitor simply stays out.
 */
function spawnHost(): { spawn: InternalSpawn } | null {
  try {
    const host = ChildProcess.prototype as unknown as { spawn: InternalSpawn };
    return typeof host.spawn === 'function' ? host : null;
  } catch {
    return null;
  }
}

let proto: { spawn: InternalSpawn } | null = null;
let originalSpawn: InternalSpawn | null = null;
const timers: NodeJS.Timeout[] = [];

/** Test-only: put the real spawn back. */
export function uninstallGitSpawnTrace(): void {
  if (!originalSpawn || !proto) return;
  proto.spawn = originalSpawn;
  originalSpawn = null;
  for (const timer of timers.splice(0)) clearInterval(timer);
  if (tickTimer) clearTimeout(tickTimer);
  tickTimer = null;
}

export function installGitSpawnTrace(): void {
  if (originalSpawn) return;
  proto = spawnHost();
  if (!proto) return;
  traceStart = Date.now();
  windowStart = traceStart;
  originalSpawn = proto.spawn;
  proto.spawn = function tracedSpawn(this: ChildProcess, opts: InternalSpawnOptions) {
    try {
      const desc = opts?.file ? describeGitSpawn(opts.file, opts.args ?? [], opts.cwd) : null;
      if (desc) {
        const sgCaller = callerContext.getStore();
        const caller = sgCaller
          ? `simple-git.${sgCaller.method} < ${pickCallerFrames(sgCaller.error.stack)}`
          : pickCallerFrames(captureStack().stack);
        recordGitSpawn(desc, caller);
      }
    } catch {
      // Diagnostics must never break a spawn.
    }
    return originalSpawn!.call(this, opts);
  };
  if (!GIT_SPAWN_TRACE_ENABLED) return;
  timers.push(setInterval(logSummary, SUMMARY_INTERVAL_MS).unref());
  console.warn(`[GitSpawnTrace] enabled (mode=${VERBOSE ? 'verbose' : 'summary'}, pid=${process.pid})`);
}

// Installed on import so bootstrap.ts can load it ahead of `./index.js`.
installGitSpawnTrace();

/** Wrap a simple-git instance so its spawns are attributed to the caller. Behaves exactly like the instance. */
export function traceSimpleGit<T extends object>(git: T): T {
  const proxy: T = new Proxy(git, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return function tracedMethod(...args: unknown[]) {
        const caller: SimpleGitCaller = { method: String(prop), error: captureStack() };
        const result = callerContext.run(caller, () => (value as (...a: unknown[]) => unknown).apply(target, args));
        // Chained calls (`git.env(x).raw(...)`) keep going through the proxy.
        return result === target ? proxy : result;
      };
    },
  });
  return proxy;
}
