// @vitest-environment node
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectKey, scanClaudeConfig, type ConfigCopy } from '../collect';
import { configImportStream, memoryKey } from '../commit';
import { environmentNotice } from '../notices';
import { rewriteConfigPaths } from '../settings';
import { ClaudeConfigSync } from '../sync';

let root: string;
let configDir: string;

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** The copy as git has it: checked out, byte for byte. */
async function extract(copy: ConfigCopy): Promise<string> {
  const out = fs.mkdtempSync(path.join(root, 'out-'));
  const git = (args: string[], input?: Buffer) => {
    const r = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], { input, cwd: out, windowsHide: true });
    expect(r.stderr.toString()).toBe('');
    expect(r.status).toBe(0);
  };
  const chunks: Buffer[] = [];
  for await (const chunk of configImportStream(copy, 'refs/heads/copy', null)) chunks.push(Buffer.from(chunk));
  git(['init', '-q']);
  git(['fast-import', '--quiet', '--date-format=raw'], Buffer.concat(chunks));
  git(['checkout', '-q', 'copy']);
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
    // Where the platform has executable bits the bundle keeps the file's own; Windows uses the `#!` line.
    if (process.platform !== 'win32') fs.chmodSync(path.join(configDir, 'skills', 'review', 'run.sh'), 0o755);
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
    const copy = { scan, configDir, memoryDir };
    const tree = await extract(copy);
    const out = path.join(tree, 'config');

    expect(fs.readdirSync(out).sort()).toEqual(['CLAUDE.md', 'hooks', 'nimbalyst-plugins', 'settings.json', 'skills']);
    const settings = JSON.parse(fs.readFileSync(path.join(out, 'settings.json'), 'utf8'));
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('node /opt/nimbalyst/claude-home/hooks/approve.ts');
    expect(settings.env).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' });
    expect(fs.readFileSync(path.join(out, 'skills', 'review', '.env.local'), 'utf8')).toBe('X=1\n');
    expect(fs.existsSync(path.join(out, 'skills', 'review', 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(out, 'skills', 'review', '.git'))).toBe(false);
    expect(fs.readFileSync(path.join(out, ...deep.split('/')), 'utf8')).toBe('deep\n');
    expect(fs.readFileSync(path.join(tree, 'memory', memoryKey(copy)!, 'MEMORY.md'), 'utf8')).toBe('- fact\n');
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
  const disabled = { file: 'settings.json', event: 'PreToolUse', command: 'node C:\\tools\\x.js', ok: false, reason: 'C:\\tools\\x.js is a Windows path' };
  const passing = { file: 'settings.json', event: 'Stop', command: 'node ~/.claude/hooks/ok.js', ok: true };

  /** A sync whose session metadata persists the way the session store does (a shallow merge), across sync instances. */
  function syncWith(stdout: string, metadata: Record<string, unknown> = {}) {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const session = { id: 's-1', title: 't', metadata, providerSessionId: null, workspacePath: '/p', worktreePath: null };
    const sync = new ClaudeConfigSync({
      source: async () => ({ configDir, memoryDir: null, pluginDirs: [] }), settingsEnv: async () => ({}), log,
      rememberNotices: async (_id, value) => { Object.assign(metadata, value); },
    });
    const send = vi.fn(async () => stdout);
    const run = (rebuilt = false, environment?: { featuresMissing?: string[]; featuresFailed?: string }) =>
      sync.sync({ runnerId: 'r-1', session, rebuilt, send, ...(environment ? { environment } : {}) });
    return { log, send, run, metadata };
  }

  it('reports each hook the runner disabled once per copy and returns the results', async () => {
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const { log, send, run } = syncWith(`${JSON.stringify({ hookCheck: { hooks: [disabled, passing], error: '1 hook(s) were not checked' } })}\n`);

    expect((await run()).hooks).toEqual([disabled, passing]);
    const warnings = log.warn.mock.calls.map(([m]) => m as string);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('disabled the PreToolUse hook "node C:\\tools\\x.js" from settings.json on runner r-1; it cannot start there: C:\\tools\\x.js is a Windows path');
    expect(warnings[1]).toContain('1 hook(s) were not checked');

    // Unchanged config: not sent again, same results, no second report.
    expect((await run()).hooks).toEqual([disabled, passing]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('has no report from a runner older than the check', async () => {
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const { log, run } = syncWith('');
    const result = await run();
    expect(result.hooks).toEqual([]);
    expect(result.skillDeps).toEqual([]);
    expect(result.notices).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('shows each problem that does not stop the turn once per session, across copies and app restarts', async () => {
    const lockHash = 'c'.repeat(64);
    const failedDeps = { dir: 'skills/local-review', tool: 'npm', lockHash, state: 'failed', reason: 'npm error code ETARGET' };
    const kept = { dir: 'skills/fix-pr-feedback', tool: 'npm', lockHash, state: 'kept' };
    const line = `${JSON.stringify({ hookCheck: { hooks: [disabled, passing] }, skillDeps: { installs: [failedDeps, kept] } })}\n`;
    const node = 'ghcr.io/devcontainers/features/node@sha256:20ac718cc67e7999a9d3fbb8387f1a3a5d53ecbd41fe7c075ebadb8e9b431b17';
    const alpine = { featuresMissing: [node], featuresFailed: './install.sh: not found' };
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const first = syncWith(line);

    const result = await first.run(false, alpine);
    expect(result.skillDeps).toEqual([failedDeps, kept]);
    expect(result.notices).toEqual([
      'Runner: this session\'s dev container was built without the runner\'s Dev Container Features (node), so the runner\'s Node 26.15.0 is not available and the image\'s own runtimes are used: ./install.sh: not found',
      'Runner: the PreToolUse hook "node C:\\tools\\x.js" from settings.json is disabled in this session; it cannot start in the runner\'s dev container: C:\\tools\\x.js is a Windows path',
      'Runner: the dependencies of skills/local-review could not be installed (npm ci): npm error code ETARGET. It runs without them in this session; the install is tried again when its lockfile changes or the session is rebuilt.',
    ]);
    expect(first.log.warn.mock.calls.map(([m]) => m as string).some((m) => m.includes('the dependencies of skills/local-review (npm) could not be installed on runner r-1'))).toBe(true);

    // The config changes and is copied again with the same problems; a clone of the environment
    // reports the missing Feature without the reason: nothing new to show.
    write(path.join(configDir, 'CLAUDE.md'), 'rules, edited\n');
    const again = await first.run(false, { featuresMissing: [node] });
    expect(first.send).toHaveBeenCalledTimes(2);
    expect(again.notices).toEqual([]);

    // An app restart (a new sync, so a new copy) reads what was shown from the session's metadata.
    const restarted = syncWith(line, first.metadata);
    expect((await restarted.run(true, alpine)).notices).toEqual([]);

    // A new problem still shows: the copy itself failing.
    write(path.join(configDir, 'CLAUDE.md'), 'rules, edited twice\n');
    const failing = syncWith(line, first.metadata);
    failing.send.mockRejectedValue(new Error('runner_offline: runner r-1 is not connected'));
    expect((await failing.run()).notices).toEqual([
      'Runner: your Claude config could not be copied to this session: runner_offline: runner r-1 is not connected. The CLI runs with the copy it already has.',
    ]);
    expect((await failing.run()).notices).toEqual([]);

    // A container built before Corepack joined the table has the runner's Node: only Corepack is named.
    const corepack = 'ghcr.io/devcontainers-extra/features/corepack@sha256:5142e3f736841bf4cd1b9d8e6a2e51885cab510d5f014eac10be9b0627a9bf97';
    expect(environmentNotice({ featuresMissing: [corepack] })?.text).toBe(
      'Runner: this session\'s dev container was built without the runner\'s Dev Container Features (corepack), so the runner\'s Corepack (its pnpm) is not available',
    );
    expect(environmentNotice({ featuresMissing: [node, corepack] })?.text).toMatch(/Features \(node, corepack\), so the runner's Node 26\.15\.0 is not available/);
  });

  it('tells the session about an install the time limit left unstarted and about an install step that did not run', async () => {
    const pending = { dir: 'skills/b', tool: 'pnpm', lockHash: 'e'.repeat(64), state: 'pending', reason: 'not started: the installs before it used up the time limit' };
    write(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    const { run } = syncWith(`${JSON.stringify({ hookCheck: { hooks: [] }, skillDeps: { installs: [pending], error: '1 folder(s) were not installed (exit 137: killed)' } })}\n`);
    expect((await run()).notices).toEqual([
      'Runner: the dependencies of skills/b were not installed: not started: the installs before it used up the time limit. It runs without them until then.',
      'Runner: skill dependencies could not all be installed in this session: 1 folder(s) were not installed (exit 137: killed)',
    ]);
  });
});
