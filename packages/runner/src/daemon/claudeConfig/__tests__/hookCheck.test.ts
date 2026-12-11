// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandRunner } from '../../command.ts';
import { checkHooks, dockerHookCheckIO, HOOK_CHECK_SCRIPT, planHook, shellWords, type HookCheckIO } from '../hookCheck.ts';

const hasShell = spawnSync('sh', ['-c', 'command -v head tr >/dev/null && [ -x /bin/sh ]'], { windowsHide: true }).status === 0;
const nodeRunsTs = Boolean((process.features as { typescript?: unknown }).typescript);
const hasPython = spawnSync('python3', ['-c', ''], { windowsHide: true }).status === 0;

/** A path as sh sees it (Git Bash on Windows: /c/...). */
const shPath = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`) : p).replace(/\\/g, '/');

let root: string;
let home: string;
let claudeHome: string;
let workspace: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nim-hookcheck-'));
  home = join(root, 'home');
  claudeHome = join(home, '.claude');
  workspace = join(root, 'workspace');
  mkdirSync(join(claudeHome, 'hooks'), { recursive: true });
  mkdirSync(workspace);
  const hook = (name: string, text: string) => writeFileSync(join(claudeHome, 'hooks', name), text, { mode: 0o755 });
  hook('ok.sh', '#!/bin/sh\necho hi\n');
  hook('crlf.sh', '#!/bin/sh\r\necho hi\r\n');
  hook('bad.sh', 'if then fi\n');
  hook('ok.js', 'console.log(1);\n');
  hook('bad.js', 'foo(\n');
  hook('ok.ts', 'import { sep } from "node:path";\nconst x: number = 1;\nconsole.log(x, sep);\n');
  hook('bad.ts', 'const x: number = ;\n');
  hook('ok.py', 'print(1)\n');
  hook('bad.py', 'print(\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The check against the fixture home, with the verdict script under the local sh. */
function localIO(writes: string[] = []): HookCheckIO {
  return {
    read: async (file) => (existsSync(join(claudeHome, file)) ? readFileSync(join(claudeHome, file), 'utf8') : null),
    write: async (file, text) => {
      writes.push(file);
      writeFileSync(join(claudeHome, file), text);
    },
    check: async (env) => {
      const r = spawnSync('sh', ['-c', HOOK_CHECK_SCRIPT], {
        env: { ...process.env, ...env, HOME: shPath(home) }, cwd: workspace, encoding: 'utf8', windowsHide: true,
      });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

const cmd = (command: string, extra: Record<string, unknown> = {}) => ({ type: 'command', command, ...extra });
const settingsFile = (file: string, settings: unknown) => writeFileSync(join(claudeHome, file), `${JSON.stringify(settings, null, 2)}\n`);
const readSettings = (file: string) => JSON.parse(readFileSync(join(claudeHome, file), 'utf8'));

/** Hooks that can start, though a stricter check would call them broken: when unsure, a hook stays. */
const KEPT_UNSURE = [
  cmd('node ~/.claude/hooks/ok.js --log /tmp/nim-hookcheck-not-yet.log'),
  cmd("sed 's:/a:/b:' /dev/null"),
  cmd('node --no-warnings ~/.claude/hooks/bad.js'),
  cmd('NODE_OPTIONS=--no-warnings node ~/.claude/hooks/bad.js'),
];

describe('hook check', () => {
  it.skipIf(!hasShell)('removes the hooks that cannot start in the container and keeps the rest as written', async () => {
    settingsFile('settings.json', {
      env: { A: '1' },
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [cmd('nosuchcmd-nim --flag'), cmd('node "$HOME/.claude/hooks/missing.js"'), cmd('node ~/.claude/hooks/ok.js')] },
          { matcher: 'Edit', hooks: [cmd('node C:\\tools\\x.js')] },
        ],
        PostToolUse: [{ hooks: [cmd('node ${HOME}/.claude/hooks/bad.js')] }],
        UserPromptSubmit: [{
          hooks: [
            { type: 'prompt', prompt: 'Is this safe?' },
            cmd('~/.claude/hooks/ok.sh'),
            cmd('sh ~/.claude/hooks/ok.sh'),
            cmd('~/.claude/hooks/crlf.sh'),
            cmd('sh ~/.claude/hooks/bad.sh'),
            cmd('FOO=1 nosuchcmd-nim | cat'),
            cmd('echo start && cat ~/not-checked; true'),
            cmd('echo ('),
            cmd('node', { args: ['$HOME/.claude/hooks/ok.js'] }),
            ...KEPT_UNSURE,
          ],
        }],
      },
      permissions: { allow: ['Bash(ls)'] },
    });
    const writes: string[] = [];
    const report = await checkHooks(localIO(writes));

    expect(report.error).toBeUndefined();
    const verdicts = report.hooks.map((h) => [h.event, h.command, h.ok ? 'ok' : h.reason]);
    expect(verdicts).toEqual([
      ['PreToolUse', 'nosuchcmd-nim --flag', 'nosuchcmd-nim: command not found'],
      ['PreToolUse', 'node "$HOME/.claude/hooks/missing.js"', expect.stringMatching(/\/\.claude\/hooks\/missing\.js does not exist$/)],
      ['PreToolUse', 'node ~/.claude/hooks/ok.js', 'ok'],
      ['PreToolUse', 'node C:\\tools\\x.js', 'C:\\tools\\x.js is a Windows path'],
      ['PostToolUse', 'node ${HOME}/.claude/hooks/bad.js', expect.stringMatching(/^node cannot load .*bad\.js: SyntaxError/)],
      ['UserPromptSubmit', '~/.claude/hooks/ok.sh', 'ok'],
      ['UserPromptSubmit', 'sh ~/.claude/hooks/ok.sh', 'ok'],
      ['UserPromptSubmit', '~/.claude/hooks/crlf.sh', expect.stringMatching(/crlf\.sh has Windows line endings/)],
      ['UserPromptSubmit', 'sh ~/.claude/hooks/bad.sh', expect.stringMatching(/^sh cannot load .*bad\.sh: /)],
      ['UserPromptSubmit', 'FOO=1 nosuchcmd-nim | cat', 'nosuchcmd-nim: command not found'],
      ['UserPromptSubmit', 'echo start && cat ~/not-checked; true', 'ok'],
      ['UserPromptSubmit', 'echo (', expect.stringMatching(/^\/bin\/sh cannot parse it: /)],
      ['UserPromptSubmit', 'node $HOME/.claude/hooks/ok.js', 'ok'],
      ...KEPT_UNSURE.map((h) => ['UserPromptSubmit', h.command, 'ok']),
    ]);

    // Failed hooks are gone, a group or event left empty goes too, everything else is unchanged.
    expect(writes).toEqual(['settings.json']);
    expect(readSettings('settings.json')).toEqual({
      env: { A: '1' },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [cmd('node ~/.claude/hooks/ok.js')] }],
        UserPromptSubmit: [{
          hooks: [
            { type: 'prompt', prompt: 'Is this safe?' },
            cmd('~/.claude/hooks/ok.sh'),
            cmd('sh ~/.claude/hooks/ok.sh'),
            cmd('echo start && cat ~/not-checked; true'),
            cmd('node', { args: ['$HOME/.claude/hooks/ok.js'] }),
            ...KEPT_UNSURE,
          ],
        }],
      },
      permissions: { allow: ['Bash(ls)'] },
    });
  });

  it.skipIf(!hasShell)('checks settings.local.json too and leaves a file with no failing hook untouched', async () => {
    const passing = { hooks: { Stop: [{ hooks: [cmd('node ~/.claude/hooks/ok.js')] }] } };
    settingsFile('settings.json', passing);
    const before = readFileSync(join(claudeHome, 'settings.json'), 'utf8');
    settingsFile('settings.local.json', { hooks: { Stop: [{ hooks: [cmd('nosuchcmd-nim')] }] } });
    const writes: string[] = [];
    const report = await checkHooks(localIO(writes));
    expect(report.hooks.map((h) => [h.file, h.ok])).toEqual([['settings.json', true], ['settings.local.json', false]]);
    expect(writes).toEqual(['settings.local.json']);
    expect(readFileSync(join(claudeHome, 'settings.json'), 'utf8')).toBe(before);
    expect(readSettings('settings.local.json')).toEqual({ hooks: {} });
  });

  it.skipIf(!hasShell || !nodeRunsTs)('loads a .ts hook the way a node that runs TypeScript would', async () => {
    settingsFile('settings.json', { hooks: { Stop: [{ hooks: [cmd('node ~/.claude/hooks/ok.ts'), cmd('node ~/.claude/hooks/bad.ts')] }] } });
    const report = await checkHooks(localIO());
    expect(report.hooks.map((h) => (h.ok ? 'ok' : h.reason))).toEqual(['ok', expect.stringMatching(/^node cannot load .*bad\.ts: /)]);
  });

  it.skipIf(!hasShell || !hasPython)('parses a Python hook without running it', async () => {
    settingsFile('settings.json', { hooks: { Stop: [{ hooks: [cmd('python3 ~/.claude/hooks/ok.py'), cmd('python3 ~/.claude/hooks/bad.py')] }] } });
    const report = await checkHooks(localIO());
    expect(report.hooks.map((h) => (h.ok ? 'ok' : h.reason))).toEqual(['ok', expect.stringMatching(/^python3 cannot load .*bad\.py: .*Error/)]);
  });

  it('keeps every hook when the check cannot run, and says why', async () => {
    settingsFile('settings.json', { hooks: { Stop: [{ hooks: [cmd('nosuchcmd-nim')] }] } });
    const writes: string[] = [];
    const report = await checkHooks({ ...localIO(writes), check: async () => ({ code: 125, stdout: '', stderr: 'Error: No such container: dev' }) });
    expect(report).toEqual({ hooks: [], error: '1 hook(s) were not checked (exit 125: Error: No such container: dev)' });
    expect(writes).toEqual([]);
  });

  it('splits commands the way sh would and sends hook values only through the environment', async () => {
    expect(shellWords(`A=1 node "$HOME/a b.js" 'x y' ~/c.js # note`)).toEqual({ words: ['A=1', 'node', '$HOME/a b.js', 'x y', '$HOME/c.js'], compound: false });
    expect(shellWords('node a.js > /tmp/log')).toEqual({ words: ['node', 'a.js'], compound: true });
    expect(shellWords('echo "$(id)"').compound).toBe(true);
    expect(planHook({ type: 'command', command: 'A=1 node ~/a.js' })).toEqual({ kind: 'shell', command: 'A=1 node ~/a.js', words: ['node', '$HOME/a.js'] });
    expect(planHook({ type: 'command', command: 'if true; then x; fi' })).toMatchObject({ kind: 'compound', words: [] });
    expect(planHook({ type: 'command', command: 'Write-Host hi', shell: 'powershell' })).toMatchObject({ kind: 'powershell', words: [] });
    expect(planHook({ type: 'command', command: "printf '\\\\n'" }).reason).toBeUndefined();

    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const run: CommandRunner = async (_cmd, args, opts) => {
      calls.push({ args, env: opts?.env });
      return { code: 0, stdout: '0 ok\n', stderr: '' };
    };
    const target = { hostId: 'host-1', containerId: 'dev-1', user: 'node', workspaceDir: '/workspaces/p' };
    await dockerHookCheckIO({ docker: 'docker', run, home: '/nim/claude-home', target }).check({ NIMHOOK_COUNT: '1', NIMHOOK_0_CMD: 'secret-token=abc node x.js' });
    const { args, env } = calls[0];
    expect(args.join(' ')).not.toContain('secret-token');
    expect(env?.NIMHOOK_0_CMD).toBe('secret-token=abc node x.js');
    expect(args.slice(0, 7)).toEqual(['exec', '-e', 'NIMHOOK_COUNT', '-e', 'NIMHOOK_0_CMD', 'host-1', 'docker']);
    expect(args.slice(7, 17)).toEqual(['exec', '-u', 'node', '-w', '/workspaces/p', '-e', 'NIMHOOK_COUNT', '-e', 'NIMHOOK_0_CMD', 'dev-1']);
    expect(args.slice(17, 19)).toEqual(['/bin/sh', '-c']);
  });
});
