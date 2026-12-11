// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CLAUDE_CONFIG_ENTRIES } from '../../../protocol/claudeConfig.ts';
import { cwdProjectKey } from '../../ops.ts';
import { CONFIG_IMPORT_SCRIPT } from '../importScript.ts';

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
