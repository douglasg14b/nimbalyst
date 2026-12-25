// What the Claude config copy holds: the CLAUDE_CONFIG_ENTRIES of the local
// config dir, Nimbalyst's extension plugins under nimbalyst-plugins/, and the
// project's auto-memory under memory/. node_modules and .git folders are left
// out (a local node_modules holds this machine's native builds, which a Linux
// runner cannot load), and so are deleted skills.
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { CLAUDE_CONFIG_ENTRIES, RUNNER_CLAUDE_HOME } from '@nimbalyst/runner/protocol';

export interface ClaudeConfigSource {
  /** The local Claude config dir (~/.claude, or CLAUDE_CONFIG_DIR). */
  configDir: string;
  /** The project's auto-memory folder; copied one way. Null or missing: none. */
  memoryDir: string | null;
  /** Nimbalyst extension plugin folders the local CLI would load. */
  pluginDirs: string[];
}

export interface ClaudeConfigEntry {
  /** Path inside the copy, '/'-separated. */
  archivePath: string;
  source: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  /** The file's executable bits where the platform has them (not Windows). */
  executable?: boolean;
}

export interface ClaudeConfigScan {
  entries: ClaudeConfigEntry[];
  /** Changes when any file is added, removed, resized or touched. */
  fingerprint: string;
  files: number;
  /** Total file bytes before settings rewriting. */
  bytes: number;
  /** The plugin folders as the runner CLI sees them. */
  plugins: string[];
}

/** A scanned config, ready to be sent: the settings files in it are rewritten relative to configDir. */
export interface ConfigCopy {
  scan: ClaudeConfigScan;
  configDir: string;
  /** Where memory/ in the scan came from: one folder per project. */
  memoryDir: string | null;
}

const SKIPPED_DIRS = new Set(['node_modules', '.git']);
/** Skills the user deleted; the CLI does not read them. */
const SKIPPED_PATHS = new Set(['skills/.trash']);
const PLUGINS_ENTRY = 'nimbalyst-plugins';

/** Lists what the copy will hold, without reading file contents. */
export async function scanClaudeConfig(source: ClaudeConfigSource): Promise<ClaudeConfigScan> {
  const entries: ClaudeConfigEntry[] = [];
  const seen = new Set<string>();
  for (const name of CLAUDE_CONFIG_ENTRIES) {
    if (name === PLUGINS_ENTRY) continue;
    await addPath(path.join(source.configDir, name), name, entries, seen);
  }
  const plugins: string[] = [];
  const used = new Set<string>();
  for (const dir of source.pluginDirs) {
    const base = path.basename(dir).replace(/[^A-Za-z0-9._-]/g, '-') || 'plugin';
    let name = base;
    for (let i = 2; used.has(name); i += 1) name = `${base}-${i}`;
    const before = entries.length;
    await addPath(dir, `${PLUGINS_ENTRY}/${name}`, entries, seen);
    if (entries.length === before) continue;
    used.add(name);
    plugins.push(`${RUNNER_CLAUDE_HOME}/${PLUGINS_ENTRY}/${name}`);
  }
  if (plugins.length) entries.push({ archivePath: PLUGINS_ENTRY, source: '', dir: true, size: 0, mtimeMs: 0 });
  if (source.memoryDir) await addPath(source.memoryDir, 'memory', entries, seen);
  entries.sort((a, b) => (a.archivePath < b.archivePath ? -1 : a.archivePath > b.archivePath ? 1 : 0));

  const hash = createHash('sha256').update(`${source.configDir}\0${RUNNER_CLAUDE_HOME}\n`);
  let bytes = 0;
  let files = 0;
  for (const e of entries) {
    hash.update(`${e.archivePath}\0${e.dir ? 'd' : e.size}\0${e.mtimeMs}\n`);
    if (!e.dir) { files += 1; bytes += e.size; }
  }
  return { entries, fingerprint: hash.digest('hex'), files, bytes, plugins };
}

async function addPath(abs: string, archivePath: string, entries: ClaudeConfigEntry[], seen: Set<string>): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(abs); // follows symlinks: a linked skill is copied as its target
  } catch {
    return;
  }
  if (stat.isFile()) {
    entries.push({
      archivePath, source: abs, dir: false, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs),
      ...(process.platform !== 'win32' ? { executable: (stat.mode & 0o111) !== 0 } : {}),
    });
    return;
  }
  if (!stat.isDirectory()) return;
  const real = await fs.realpath(abs).catch(() => abs);
  if (seen.has(real)) return; // a link back to a folder above: a loop
  seen.add(real);
  entries.push({ archivePath, source: abs, dir: true, size: 0, mtimeMs: Math.floor(stat.mtimeMs) });
  const children = await fs.readdir(abs).catch(() => [] as string[]);
  for (const child of children.sort()) {
    const childPath = `${archivePath}/${child}`;
    if (SKIPPED_DIRS.has(child) || SKIPPED_PATHS.has(childPath)) continue;
    await addPath(path.join(abs, child), childPath, entries, seen);
  }
  seen.delete(real);
}

/** The ~/.claude/projects folder name the CLI uses for a path. */
export function claudeProjectKey(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, '-');
}
