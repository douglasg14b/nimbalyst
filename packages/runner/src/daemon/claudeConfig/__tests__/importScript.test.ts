// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CLAUDE_CONFIG_ENTRIES, type SkillDepsReport } from '../../../protocol/claudeConfig.ts';
import { cwdProjectKey } from '../../transfer/conversation.ts';
import { CONFIG_IMPORT_SCRIPT, configImportLine } from '../importScript.ts';
import {
  installSkillDeps, planSkillDeps, SKILL_DEPS_FAILED_FILE, SKILL_DEPS_INSTALL_SCRIPT, SKILL_DEPS_LIST_SCRIPT, SKILL_DEPS_MARKER, type SkillDepsIO,
} from '../skillDeps.ts';

describe('config.import script', () => {
  const hasShell = spawnSync('sh', ['-c', 'command -v tar mktemp stat chown >/dev/null'], { windowsHide: true }).status === 0;

  it.skipIf(!hasShell)('config.import replaces the owned entries, removes absent ones, merges memory in and leaves the CLI state', () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-config-'));
    try {
      const src = join(root, 'src');
      const home = join(root, 'home');
      mkdirSync(join(src, 'skills', 'new-skill'), { recursive: true });
      writeFileSync(join(src, 'skills', 'new-skill', 'SKILL.md'), 'new\n');
      writeFileSync(join(src, 'settings.json'), '{"env":{}}\n');
      mkdirSync(join(src, 'memory'));
      writeFileSync(join(src, 'memory', 'MEMORY.md'), 'desktop memory\n');
      writeFileSync(join(src, 'stray.txt'), 'not owned\n');
      // The session's home before: an old skill, a CLAUDE.md the desktop no longer has, and CLI state.
      mkdirSync(join(home, 'skills', 'old-skill'), { recursive: true });
      writeFileSync(join(home, 'CLAUDE.md'), 'stale\n');
      mkdirSync(join(home, 'projects', '-workspaces-project', 'memory'), { recursive: true });
      writeFileSync(join(home, 'projects', '-workspaces-project', 'conv.jsonl'), 'conversation\n');
      writeFileSync(join(home, 'projects', '-workspaces-project', 'memory', 'old.md'), 'saved by the session\n');
      writeFileSync(join(home, 'projects', '-workspaces-project', 'memory', 'MEMORY.md'), 'session index\n');
      const sh = (script: string, args: string[], input?: Buffer) => spawnSync('sh', ['-c', script, 'sh', ...args], { input, windowsHide: true });
      const posixPath = (p: string) => p.replace(/\\/g, '/');
      const tar = sh('cd "$1" && tar -cf - .', [posixPath(src)]);
      expect(tar.status).toBe(0);

      const r = sh(CONFIG_IMPORT_SCRIPT, [posixPath(home), cwdProjectKey('/workspaces/project'), ...CLAUDE_CONFIG_ENTRIES], tar.stdout);
      expect(r.stderr.toString()).toBe('');
      expect(r.status).toBe(0);
      expect(readFileSync(join(home, 'skills', 'new-skill', 'SKILL.md'), 'utf8')).toBe('new\n');
      expect(existsSync(join(home, 'skills', 'old-skill'))).toBe(false);
      expect(existsSync(join(home, 'CLAUDE.md'))).toBe(false);
      expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe('{"env":{}}\n');
      expect(existsSync(join(home, 'stray.txt'))).toBe(false);
      const project = join(home, 'projects', '-workspaces-project');
      expect(readFileSync(join(project, 'memory', 'MEMORY.md'), 'utf8')).toBe('desktop memory\n');
      // Copied in one way: the desktop's files win, what only the session saved stays.
      expect(readFileSync(join(project, 'memory', 'old.md'), 'utf8')).toBe('saved by the session\n');
      expect(readFileSync(join(project, 'conv.jsonl'), 'utf8')).toBe('conversation\n');
      expect(readdirSync(home).filter((n) => n.startsWith('.config-import'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('skill dependencies', () => {
  const hasTools = spawnSync('sh', ['-c', 'command -v tar mktemp stat chown find sha256sum timeout date >/dev/null'], { windowsHide: true }).status === 0;
  const posixPath = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`) : p).replace(/\\/g, '/');
  const H = 'a'.repeat(64);
  const H2 = 'b'.repeat(64);

  it('picks one tool per folder from its lockfile, keeps a marked install and skips a recorded failure', () => {
    const listed = [
      `L\t${H}\t-\tskills/both/pnpm-lock.yaml`,
      `L\t${H2}\t-\tskills/both/package-lock.json`,
      `L\t${H}\t${H}\tskills/kept/package-lock.json`,
      `L\t${H}\t${H2}\tskills/changed/pnpm-lock.yaml`,
      // Yarn is not supported: a yarn.lock is never a folder to install.
      `L\t${H}\t-\tskills/yarn-only/yarn.lock`,
      `L\t${H}\t-\tskills/failed/pnpm-lock.yaml`,
      `L\t${H2}\t-\tskills/failed-before/package-lock.json`,
      `L\t${H}\t-\tnimbalyst-plugins/p/npm-shrinkwrap.json`,
      `L\t${H2}\t-\tnimbalyst-plugins/p/package-lock.json`,
      `L\tnot-a-hash\t-\tskills/junk/package-lock.json`,
      `L\t${H}\t-\tskills/x/Cargo.lock`,
      `F\t${H}\tskills/failed`,
      `F\t${H}\tskills/failed-before`,
      `F\t${H}\tskills/gone`,
    ].join('\n');
    const { units, failed } = planSkillDeps(listed);
    expect(units.map((u) => [u.dir, u.tool, u.action])).toEqual([
      ['nimbalyst-plugins/p', 'npm', 'install'],
      ['skills/both', 'npm', 'install'],
      ['skills/changed', 'pnpm', 'install'],
      ['skills/failed', 'pnpm', 'skipped'],
      ['skills/failed-before', 'npm', 'install'],
      ['skills/kept', 'npm', 'kept'],
    ]);
    expect(units.find((u) => u.dir === 'skills/both')?.lockHash).toBe(H2);
    expect(failed.size).toBe(3);
  });

  it.skipIf(!hasTools)('installs on the first copy, keeps the install across a re-import, reinstalls on a new lockfile, and does not retry a failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-skilldeps-'));
    try {
      const src = join(root, 'src');
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const calls = join(root, 'calls.log');
      mkdirSync(home);
      mkdirSync(bin);
      // A fake npm: logs where it ran, fails when the folder asks for it, else installs one
      // dependency, which has its own lockfile (never a folder to install: node_modules is not searched).
      writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$PWD $*" >> "${posixPath(calls)}"\nif [ -f fail-me ]; then echo "npm error code E404" >&2; echo "npm error 404 Not Found - GET https://registry.example/dep" >&2; echo "npm error A complete log of this run can be found in: /tmp/x.log" >&2; echo "done" >&2; exit 1; fi\nmkdir -p node_modules/dep && echo installed > node_modules/dep/index.js && echo x > node_modules/dep/package-lock.json\n`, { mode: 0o755 });
      const skill = (name: string, lock: string, extra: Record<string, string> = {}) => {
        mkdirSync(join(src, 'skills', name), { recursive: true });
        writeFileSync(join(src, 'skills', name, 'SKILL.md'), `${name}\n`);
        writeFileSync(join(src, 'skills', name, 'package.json'), '{}\n');
        writeFileSync(join(src, 'skills', name, 'package-lock.json'), lock);
        for (const [file, text] of Object.entries(extra)) writeFileSync(join(src, 'skills', name, file), text);
      };
      skill('good', '{"v":1}\n');
      skill('broken', '{"v":1}\n', { 'fail-me': '' });
      // A lockfile at an owned entry's root: its install is hooks/node_modules.
      mkdirSync(join(src, 'hooks'), { recursive: true });
      writeFileSync(join(src, 'hooks', 'package.json'), '{}\n');
      writeFileSync(join(src, 'hooks', 'package-lock.json'), '{"hooks":1}\n');

      const sh = (script: string, args: string[], opts: { input?: Buffer; env?: Record<string, string> } = {}) =>
        spawnSync('sh', ['-c', script, 'sh', ...args], { input: opts.input, env: { ...process.env, ...opts.env }, windowsHide: true, encoding: opts.input ? undefined : 'utf8' });
      const importConfig = () => {
        const tar = spawnSync('sh', ['-c', 'cd "$1" && tar -cf - .', 'sh', posixPath(src)], { windowsHide: true });
        const r = sh(CONFIG_IMPORT_SCRIPT, [posixPath(home), cwdProjectKey('/workspaces/project'), ...CLAUDE_CONFIG_ENTRIES], { input: tar.stdout });
        expect(r.stderr.toString()).toBe('');
        expect(r.status).toBe(0);
      };
      const io: SkillDepsIO = {
        list: async () => {
          const r = sh(SKILL_DEPS_LIST_SCRIPT, [posixPath(home), ...CLAUDE_CONFIG_ENTRIES]);
          return { code: r.status, stdout: String(r.stdout), stderr: String(r.stderr) };
        },
        install: async (env) => {
          const r = sh(SKILL_DEPS_INSTALL_SCRIPT, [posixPath(home)], { env: { ...env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
          return { code: r.status, stdout: String(r.stdout), stderr: String(r.stderr) };
        },
        writeFailed: async (text) => {
          if (text) writeFileSync(join(home, SKILL_DEPS_FAILED_FILE), text);
          else rmSync(join(home, SKILL_DEPS_FAILED_FILE), { force: true });
        },
      };
      const callCount = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0);
      const states = (r: SkillDepsReport) => r.installs.map((i) => [i.dir, i.state]);
      const marker = (name: string) => join(home, 'skills', name, 'node_modules', SKILL_DEPS_MARKER);

      // First copy: the good skill is installed and marked; the broken one fails, unmarked and recorded.
      importConfig();
      const first = await installSkillDeps(io);
      expect(first.error).toBeUndefined();
      expect(states(first)).toEqual([['hooks', 'installed'], ['skills/broken', 'failed'], ['skills/good', 'installed']]);
      // The tool's first error lines, not its last lines.
      expect(first.installs[1].reason).toMatch(/^npm error code E404 npm error 404 Not Found - GET https:\/\/registry\.example\/dep/);
      expect(readFileSync(calls, 'utf8')).toContain('ci --no-audit --no-fund');
      expect(callCount()).toBe(3);
      expect(readFileSync(marker('good'), 'utf8')).toBe(first.installs[2].lockHash);
      expect(existsSync(marker('broken'))).toBe(false);
      expect(readFileSync(join(home, SKILL_DEPS_FAILED_FILE), 'utf8')).toBe(`${first.installs[1].lockHash}\tskills/broken\n`);

      // A re-import with the same lockfiles (memory or SKILL.md changed): kept, and the failure is not retried.
      writeFileSync(join(src, 'skills', 'good', 'SKILL.md'), 'edited\n');
      importConfig();
      expect(readFileSync(join(home, 'skills', 'good', 'SKILL.md'), 'utf8')).toBe('edited\n');
      expect(readFileSync(join(home, 'skills', 'good', 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('installed\n');
      expect(readFileSync(join(home, 'hooks', 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('installed\n');
      const second = await installSkillDeps(io);
      expect(states(second)).toEqual([['hooks', 'kept'], ['skills/broken', 'skipped'], ['skills/good', 'kept']]);
      expect(callCount()).toBe(3);

      // A new lockfile reinstalls; a fixed one is retried and its record dropped.
      writeFileSync(join(src, 'skills', 'good', 'package-lock.json'), '{"v":2}\n');
      writeFileSync(join(src, 'skills', 'broken', 'package-lock.json'), '{"v":2}\n');
      rmSync(join(src, 'skills', 'broken', 'fail-me'));
      importConfig();
      const third = await installSkillDeps(io);
      expect(states(third)).toEqual([['hooks', 'kept'], ['skills/broken', 'installed'], ['skills/good', 'installed']]);
      expect(callCount()).toBe(5);
      expect(existsSync(join(home, SKILL_DEPS_FAILED_FILE))).toBe(false);

      // A skill removed from the desktop takes its install with it.
      rmSync(join(src, 'skills', 'broken'), { recursive: true });
      importConfig();
      expect(existsSync(join(home, 'skills', 'broken'))).toBe(false);
      expect(states(await installSkillDeps(io))).toEqual([['hooks', 'kept'], ['skills/good', 'kept']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!hasTools)('stops an install that runs past the time limit, leaves no marker, and leaves the rest for the next copy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-skilldeps-'));
    try {
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'npm'), '#!/bin/sh\nmkdir -p node_modules\necho started > node_modules/partial\nsleep 30\n', { mode: 0o755 });
      for (const name of ['a-slow', 'b-next']) {
        mkdirSync(join(home, 'skills', name), { recursive: true });
        writeFileSync(join(home, 'skills', name, 'package-lock.json'), `{"name":"${name}"}\n`);
      }
      const io: SkillDepsIO = {
        list: async () => {
          const r = spawnSync('sh', ['-c', SKILL_DEPS_LIST_SCRIPT, 'sh', posixPath(home), 'skills'], { encoding: 'utf8', windowsHide: true });
          return { code: r.status, stdout: r.stdout, stderr: r.stderr };
        },
        install: async (env) => {
          const r = spawnSync('sh', ['-c', SKILL_DEPS_INSTALL_SCRIPT, 'sh', posixPath(home)], { env: { ...process.env, ...env, PATH: `${bin}${delimiter}${process.env.PATH}` }, encoding: 'utf8', windowsHide: true });
          return { code: r.status, stdout: r.stdout, stderr: r.stderr };
        },
        writeFailed: async (text) => { writeFileSync(join(home, SKILL_DEPS_FAILED_FILE), text); },
      };
      const started = Date.now();
      const report = await installSkillDeps(io, 2);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(report.installs.map((i) => [i.dir, i.state])).toEqual([['skills/a-slow', 'failed'], ['skills/b-next', 'pending']]);
      expect(report.installs[0].reason).toBe('it did not finish within the time limit and was stopped');
      expect(existsSync(join(home, 'skills', 'a-slow', 'node_modules', SKILL_DEPS_MARKER))).toBe(false);
      // Only the one that ran is recorded as failed; the pending one is tried on the next copy.
      expect(readFileSync(join(home, SKILL_DEPS_FAILED_FILE), 'utf8')).toBe(`${report.installs[0].lockHash}\tskills/a-slow\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!hasTools)('installs a pnpm lockfile with pnpm, frozen, and leaves a yarn-only folder alone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-skilldeps-'));
    try {
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const calls = posixPath(join(root, 'calls.log'));
      mkdirSync(bin);
      // Fake tools log "<folder> <tool> <args>".
      const tool = (name: string) => writeFileSync(join(bin, name), `#!/bin/sh\necho "\${PWD##*/} ${name} $*" >> "${calls}"\n`, { mode: 0o755 });
      tool('pnpm');
      tool('yarn');
      const folder = (name: string, files: Record<string, string>) => {
        mkdirSync(join(home, 'skills', name), { recursive: true });
        for (const [f, t] of Object.entries(files)) writeFileSync(join(home, 'skills', name, f), t);
      };
      folder('p', { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' });
      folder('y', { 'yarn.lock': '# yarn v1\n' });
      const io: SkillDepsIO = {
        list: async () => {
          const r = spawnSync('sh', ['-c', SKILL_DEPS_LIST_SCRIPT, 'sh', posixPath(home), 'skills'], { encoding: 'utf8', windowsHide: true });
          return { code: r.status, stdout: r.stdout, stderr: r.stderr };
        },
        install: async (env) => {
          const r = spawnSync('sh', ['-c', SKILL_DEPS_INSTALL_SCRIPT, 'sh', posixPath(home)], { env: { ...process.env, ...env, PATH: `${bin}${delimiter}${process.env.PATH}` }, encoding: 'utf8', windowsHide: true });
          return { code: r.status, stdout: r.stdout, stderr: r.stderr };
        },
        writeFailed: async () => {},
      };
      const report = await installSkillDeps(io);
      // The yarn-only folder is not reported at all (so no notice) and yarn never runs.
      expect(report.installs.map((i) => [i.dir, i.tool, i.state])).toEqual([['skills/p', 'pnpm', 'installed']]);
      expect(readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n')).toEqual(['p pnpm install --frozen-lockfile']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('reports and leaves everything as it was when the installs cannot run', async () => {
    const writes: string[] = [];
    const io: SkillDepsIO = {
      list: async () => ({ code: 0, stdout: `L\t${H}\t-\tskills/s/package-lock.json\n`, stderr: '' }),
      install: async () => ({ code: 125, stdout: '', stderr: 'Error: No such container: dev' }),
      writeFailed: async (text) => { writes.push(text); },
    };
    expect(await installSkillDeps(io)).toEqual({ installs: [], error: '1 folder(s) were not installed (exit 125: Error: No such container: dev)' });
    expect(writes).toEqual([]);
    const unlisted = await installSkillDeps({ ...io, list: async () => ({ code: 1, stdout: '', stderr: 'boom' }) });
    expect(unlisted.installs).toEqual([]);
    expect(unlisted.error).toMatch(/^the lockfiles could not be listed: /);
  });

  it('writes one stdout line holding both reports', () => {
    const line = configImportLine({ hooks: [] }, { installs: [{ dir: 'skills/s', tool: 'npm', lockHash: H, state: 'kept' }] });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(line)).toEqual({ hookCheck: { hooks: [] }, skillDeps: { installs: [{ dir: 'skills/s', tool: 'npm', lockHash: H, state: 'kept' }] } });
  });
});
