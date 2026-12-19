// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { simpleGit } from 'simple-git';

async function loadTrace(mode: string) {
  vi.resetModules();
  vi.stubEnv('NIMBALYST_GIT_SPAWN_TRACE', mode);
  return import('../gitSpawnTrace');
}

afterEach(async () => {
  (await import('../gitSpawnTrace')).uninstallGitSpawnTrace();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('describeGitSpawn', () => {
  it('reads the -C target and drops paths and revisions from the shape', async () => {
    const { describeGitSpawn } = await loadTrace('');
    expect(describeGitSpawn('git', ['git', '-C', 'C:\\repo\\wt', 'rev-parse', '--verify', '--quiet', 'HEAD'], undefined))
      .toEqual({ shape: 'rev-parse --verify --quiet', cwd: 'C:\\repo\\wt', binary: 'git' });
    expect(describeGitSpawn('git', ['git', '-C', '/r', 'diff', '--no-ext-diff', '--name-only', '-z', 'abc123', '--', 'x'])!.shape)
      .toBe('diff --no-ext-diff --name-only -z');
    expect(describeGitSpawn('git', ['git', '-C', '/r', 'worktree', 'list', '--porcelain', '-z'])!.shape)
      .toBe('worktree list --porcelain -z');
  });

  it('uses the spawn cwd when there is no -C and recognizes a shell exec of git', async () => {
    const { describeGitSpawn } = await loadTrace('');
    expect(describeGitSpawn('C:\\Program Files\\Git\\cmd\\git.exe', ['git', '--no-optional-locks', 'status', '--porcelain'], '/w'))
      .toEqual({ shape: 'status --porcelain', cwd: '/w', binary: 'C:\\Program Files\\Git\\cmd\\git.exe' });
    expect(describeGitSpawn('cmd.exe', ['cmd.exe', '/d', '/s', '/c', '"git rev-parse --show-toplevel"'], '/w'))
      .toMatchObject({ shape: 'rev-parse --show-toplevel', binary: 'cmd.exe -> git' });
    expect(describeGitSpawn('node', ['node', 'script.js'], '/w')).toBeNull();
  });
});

describe('pickCallerFrames', () => {
  it('skips node internals, simple-git and this module', async () => {
    const { pickCallerFrames } = await loadTrace('');
    const stack = [
      'Error',
      '    at ChildProcess.tracedSpawn (C:\\app\\out\\main\\index.js:10:5)',
      '    at captureStack (C:\\app\\out\\main\\index.js:12:5)',
      '    at Object.spawn (node:child_process:796:9)',
      '    at C:\\app\\node_modules\\simple-git\\dist\\index.cjs:4:6574',
      '    at new Promise (<anonymous>)',
      '    at executeGitStatus (C:\\app\\out\\main\\index.js:1200:7)',
      '    at async getFileStatus (C:\\app\\out\\main\\index.js:1100:3)',
    ].join('\n');
    expect(pickCallerFrames(stack)).toBe('executeGitStatus (index.js:1200) < getFileStatus (index.js:1100)');
  });
});

describe('installed trace', () => {
  it('counts and attributes launches without logging anything when the variable is unset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const trace = await loadTrace('');
    expect(trace.GIT_SPAWN_TRACE_ENABLED).toBe(false);

    async function askQuietly() {
      return trace.traceSimpleGit(simpleGit(process.cwd())).raw(['rev-parse', '--is-inside-work-tree']);
    }
    await expect(askQuietly()).resolves.toMatch(/true/);

    const stats = trace.getGitSpawnStats();
    expect(stats.totalSinceStart).toBe(1);
    expect(stats.lastMinute).toBe(1);
    expect(stats.topCallSites).toEqual([
      { site: expect.stringMatching(/^simple-git\.raw < askQuietly .* \| rev-parse --is-inside-work-tree$/), count: 1 },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('attributes a direct execFile spawn and a simple-git spawn to their app callers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const trace = await loadTrace('verbose');

    await new Promise<void>((resolve) => {
      execFile('git', ['-C', process.cwd(), 'rev-parse', '--is-inside-work-tree'], { windowsHide: true }, () => resolve());
    });
    async function askFromNamedCaller() {
      await trace.traceSimpleGit(simpleGit(process.cwd())).raw(['rev-parse', '--show-toplevel']);
    }
    await askFromNamedCaller();

    const spawnLines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[GitSpawnTrace] spawn'));
    expect(spawnLines).toHaveLength(2);
    expect(spawnLines[0]).toContain(`rev-parse --is-inside-work-tree cwd=${process.cwd()}`);
    expect(spawnLines[1]).toMatch(/rev-parse --show-toplevel .*caller=simple-git\.raw < askFromNamedCaller/);
  });
});

describe('storm monitor', () => {
  const CALLER = 'simple-git.raw < runWorktreeScan (index.js:120) < scanAll (index.js:300)';
  // A Windows cwd with spaces and the word "git" in it, plus a revision: none of it may reach analytics.
  const ARGV = ['git', '-C', 'C:\\Users\\someone\\my git repo', 'rev-parse', '--verify', '--quiet', 'HEAD'];

  async function loadMonitor() {
    // Mid-second, so each `second()` crosses a boundary and the monitor's tick fires inside it.
    vi.useFakeTimers({ now: new Date('2026-12-14T10:00:00.500Z') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const trace = await loadTrace('');
    const desc = trace.describeGitSpawn('git', ARGV)!;
    /** One second of wall clock with `perSecond` launches spread through it. */
    const second = (perSecond: number) => {
      for (let i = 0; i < perSecond; i++) trace.recordGitSpawn(desc, CALLER);
      vi.advanceTimersByTime(1000);
    };
    const stormLines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[GitSpawnStorm]'));
    return { trace, warn, second, stormLines };
  }

  it('logs nothing below the threshold', async () => {
    const { warn, second } = await loadMonitor();
    for (let i = 0; i < 10; i++) second(19);
    second(59);
    second(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once on entry, summarizes the end, and rate-limits warnings to one a minute', async () => {
    const { trace, second, stormLines } = await loadMonitor();

    second(25);
    second(25);
    expect(stormLines()).toEqual([]);
    second(30);
    expect(stormLines()).toEqual([
      '[GitSpawnStorm] started: 80 git launches in 3s, peak 30/s; top call sites:\n' +
      `  80x ${CALLER} | rev-parse --verify --quiet`,
    ]);
    expect(trace.getGitSpawnStats()).toMatchObject({
      totalSinceStart: 80,
      lastMinute: 80,
      storm: { active: true, startedAt: '2026-12-14T10:00:00.000Z', launches: 80, peakPerSecond: 30 },
    });

    second(0);
    expect(stormLines()).toHaveLength(2);
    expect(stormLines()[1]).toBe(
      '[GitSpawnStorm] ended after 3s: 80 git launches, peak 30/s; top call sites:\n' +
      `  80x ${CALLER} | rev-parse --verify --quiet`,
    );
    expect(trace.getGitSpawnStats().storm.active).toBe(false);

    // A second storm inside the same minute, by the single-second burst rule: no warning, no summary.
    second(60);
    second(0);
    expect(stormLines()).toHaveLength(2);

    vi.advanceTimersByTime(60_000);
    second(70);
    second(0);
    expect(stormLines()).toHaveLength(4);
    expect(stormLines()[2]).toMatch(/^\[GitSpawnStorm\] started: 70 git launches in 1s, peak 70\/s \(1 more storms since the last warning\);/);
  });

  it('warns late about a storm that starts inside the rate-limit window and outlasts it', async () => {
    const { second, stormLines } = await loadMonitor();
    for (const n of [60, 0]) second(n);
    expect(stormLines()).toHaveLength(2);

    for (let i = 0; i < 70; i++) second(25);
    second(0);
    const lines = stormLines();
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatch(/^\[GitSpawnStorm\] started: \d+ git launches in \d+s, peak 25\/s;/);
    expect(lines[3]).toMatch(/^\[GitSpawnStorm\] ended after 70s: 1750 git launches, peak 25\/s;/);
  });

  it('treats a silent second as the end of a sustained run', async () => {
    const { second, stormLines } = await loadMonitor();
    second(25);
    second(25);
    second(0);
    second(25);
    second(0);
    expect(stormLines()).toEqual([]);
  });

  it('reports a storm to analytics without paths or arguments, at most once an hour', async () => {
    const { trace, second } = await loadMonitor();
    const reporter = vi.fn();
    trace.setGitSpawnStormReporter(reporter);

    for (const n of [25, 40, 25, 0]) second(n);
    expect(reporter).toHaveBeenCalledTimes(1);
    const event = reporter.mock.calls[0][0];
    expect(event).toEqual({
      peakPerSecond: 40,
      durationSeconds: 3,
      totalLaunches: 90,
      topCallSites: ['runWorktreeScan | rev-parse'],
      platform: process.platform,
    });
    expect(JSON.stringify(event)).not.toMatch(/Users|someone|repo|HEAD|--|index\.js|\\/);

    vi.advanceTimersByTime(30 * 60_000);
    for (const n of [25, 25, 25, 0]) second(n);
    expect(reporter).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30 * 60_000);
    for (const n of [25, 25, 25, 0]) second(n);
    expect(reporter).toHaveBeenCalledTimes(2);
  });
});
