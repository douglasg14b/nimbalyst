// @vitest-environment node
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectKey, scanClaudeConfig } from '../collect';
import { rewriteConfigPaths } from '../settings';
import { ClaudeConfigSync } from '../sync';
import { buildClaudeConfigTar } from '../tar';

let root: string;
let configDir: string;

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Extracts with the system tar (the runner's session host runs busybox tar). */
function extract(tar: Buffer): string {
  const out = fs.mkdtempSync(path.join(root, 'out-'));
  const r = spawnSync('tar', ['-xf', '-'], { input: tar, cwd: out, windowsHide: true });
  expect(r.stderr.toString()).toBe('');
  expect(r.status).toBe(0);
  return out;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-config-'));
  configDir = path.join(root, '.claude');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Claude config bundle', () => {
  it('copies the owned entries, plugins and memory, skips node_modules and .git, and points settings paths at the runner', async () => {
    const hook = `node ${path.join(configDir, 'hooks', 'approve.ts')}`;
    write(path.join(configDir, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', ANTHROPIC_API_KEY: 'sk-local', ANTHROPIC_AUTH_TOKEN: 'tok-local' }, hooks: { PreToolUse: [{ hooks: [{ command: hook }] }] } }));
    write(path.join(configDir, 'CLAUDE.md'), 'global rules\n');
    write(path.join(configDir, 'hooks', 'approve.ts'), 'process.exit(0);\n');
    write(path.join(configDir, 'skills', 'review', 'SKILL.md'), 'skill\n');
    write(path.join(configDir, 'skills', 'review', '.env.local'), 'X=1\n');
    write(path.join(configDir, 'skills', 'review', 'run.sh'), '#!/bin/sh\necho hi\n');
    write(path.join(configDir, 'skills', 'review', 'node_modules', 'dep', 'index.js'), 'native\n');
    write(path.join(configDir, 'skills', 'review', '.git', 'HEAD'), 'ref\n');
    const deep = `skills/${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/${'d'.repeat(60)}/${'e'.repeat(60)}.md`;
    write(path.join(configDir, ...deep.split('/')), 'deep\n');
    write(path.join(configDir, '.credentials.json'), '{"secret":true}');
    write(path.join(configDir, 'history.jsonl'), '{}\n');
    write(path.join(configDir, 'projects', 'other', 'conv.jsonl'), '{}\n');
    const memoryDir = path.join(root, 'memory-src');
    write(path.join(memoryDir, 'MEMORY.md'), '- fact\n');
    const pluginDir = path.join(root, 'ext', 'planning', 'claude-plugin');
    write(path.join(pluginDir, '.claude-plugin', 'plugin.json'), '{"name":"planning"}');

    const scan = await scanClaudeConfig({ configDir, memoryDir, pluginDirs: [pluginDir] });
    expect(scan.plugins).toEqual(['/opt/nimbalyst/claude-home/nimbalyst-plugins/claude-plugin']);
    const out = extract(await buildClaudeConfigTar(scan, configDir));

    expect(fs.readdirSync(out).sort()).toEqual(['CLAUDE.md', 'hooks', 'memory', 'nimbalyst-plugins', 'settings.json', 'skills']);
    const settings = JSON.parse(fs.readFileSync(path.join(out, 'settings.json'), 'utf8'));
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('node /opt/nimbalyst/claude-home/hooks/approve.ts');
    expect(settings.env).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' });
    expect(fs.readFileSync(path.join(out, 'skills', 'review', '.env.local'), 'utf8')).toBe('X=1\n');
    expect(fs.existsSync(path.join(out, 'skills', 'review', 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(out, 'skills', 'review', '.git'))).toBe(false);
    expect(fs.readFileSync(path.join(out, ...deep.split('/')), 'utf8')).toBe('deep\n');
    expect(fs.readFileSync(path.join(out, 'memory', 'MEMORY.md'), 'utf8')).toBe('- fact\n');
    expect(fs.readFileSync(path.join(out, 'nimbalyst-plugins', 'claude-plugin', '.claude-plugin', 'plugin.json'), 'utf8')).toBe('{"name":"planning"}');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(out, 'skills', 'review', 'run.sh')).mode & 0o111).not.toBe(0);
    }
  });

  it('keeps its fingerprint until a file changes', async () => {
    write(path.join(configDir, 'skills', 'a', 'SKILL.md'), 'one\n');
    const source = { configDir, memoryDir: null, pluginDirs: [] };
    const first = await scanClaudeConfig(source);
    expect((await scanClaudeConfig(source)).fingerprint).toBe(first.fingerprint);
    write(path.join(configDir, 'skills', 'a', 'SKILL.md'), 'one, longer\n');
    expect((await scanClaudeConfig(source)).fingerprint).not.toBe(first.fingerprint);
  });

  it('rewrites Windows config paths in either slash and any case, and leaves look-alikes', () => {
    const dir = 'C:\\Users\\Me\\.claude';
    expect(rewriteConfigPaths({
      a: 'node C:/users/me/.claude/hooks/x.ts --flag',
      b: ['Read(C:\\Users\\Me\\.claude\\skills\\**)'],
      c: 'C:\\Users\\Me\\.claude-other\\x',
      d: 'C:\\Users\\Me\\.claude',
    }, dir, true)).toEqual({
      a: 'node /opt/nimbalyst/claude-home/hooks/x.ts --flag',
      b: ['Read(/opt/nimbalyst/claude-home/skills/**)'],
      c: 'C:\\Users\\Me\\.claude-other\\x',
      d: '/opt/nimbalyst/claude-home',
    });
    expect(rewriteConfigPaths('bash /home/me/.claude/hooks/a.sh', '/home/me/.claude', false)).toBe('bash /opt/nimbalyst/claude-home/hooks/a.sh');
  });

  it('keys a project path the way the CLI names its projects folder', () => {
    expect(claudeProjectKey('C:\\Users\\Douglas\\Documents\\01 Programming\\07_Forked\\nimbalyst')).toBe('C--Users-Douglas-Documents-01-Programming-07-Forked-nimbalyst');
  });
});

describe('Claude config sync: the runner hook check', () => {
  const session = { id: 's-1', title: 't', metadata: {}, providerSessionId: null, workspacePath: '/p', worktreePath: null };
  const disabled = { file: 'settings.json', event: 'PreToolUse', command: 'node C:\\tools\\x.js', ok: false, reason: 'C:\\tools\\x.js is a Windows path' };
  const passing = { file: 'settings.json', event: 'Stop', command: 'node ~/.claude/hooks/ok.js', ok: true };

  function syncWith(stdout: string) {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sync = new ClaudeConfigSync({ source: async () => ({ configDir, memoryDir: null, pluginDirs: [] }), settingsEnv: async () => ({}), log });
    const runOp = vi.fn(async (_op: 'config.import', input: () => Readable, consume: (stdout: Readable) => Promise<unknown>) => {
      for await (const _chunk of input()) { /* the runner reads the tar */ }
      await consume(Readable.from([Buffer.from(stdout)]));
    });
    const run = (rebuilt = false) => sync.sync({ runnerId: 'r-1', session, rebuilt, runOp });
    return { log, runOp, run };
  }

  it('reports each hook the runner disabled once per copy and returns the results', async () => {
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const { log, runOp, run } = syncWith(`${JSON.stringify({ hookCheck: { hooks: [disabled, passing], error: '1 hook(s) were not checked' } })}\n`);

    expect((await run()).hooks).toEqual([disabled, passing]);
    const warnings = log.warn.mock.calls.map(([m]) => m as string);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('disabled the PreToolUse hook "node C:\\tools\\x.js" from settings.json on runner r-1; it cannot start there: C:\\tools\\x.js is a Windows path');
    expect(warnings[1]).toContain('1 hook(s) were not checked');

    // Unchanged config: not sent again, same results, no second report.
    expect((await run()).hooks).toEqual([disabled, passing]);
    expect(runOp).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('has no report from a runner older than the check', async () => {
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const { log, run } = syncWith('');
    expect((await run()).hooks).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
