// The Claude config copy as a git tree: the config under config/, and each
// project's auto-memory under memory/<memoryKey>/. The memory of other projects
// stays in the tree, so switching between projects sends nothing; a session only
// gets its own project's.
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import type { ClaudeConfigEntry, ConfigCopy } from './collect';
import { rewriteSettingsFile, SETTINGS_FILES } from './settings';

/** The folder of a project's memory in the tree; undefined when there is none. */
export function memoryKey(copy: ConfigCopy): string | undefined {
  return copy.memoryDir ? createHash('sha256').update(copy.memoryDir).digest('hex').slice(0, 16) : undefined;
}

/** `git fast-import` input that brings `ref` (at `parent`, or new) to this copy. */
export async function* configImportStream(copy: ConfigCopy, ref: string, parent: string | null): AsyncGenerator<Buffer | string> {
  const memory = memoryKey(copy);
  yield `commit ${ref}\ncommitter Nimbalyst <checkpoint@nimbalyst.invalid> 0 +0000\ndata 0\n`;
  if (parent) yield `from ${parent}\n`;
  yield 'D config\n';
  if (memory) yield `D memory/${memory}\n`;
  for (const entry of copy.scan.entries) {
    if (entry.dir) continue;
    const file = await readConfigFile(entry, copy.configDir);
    if (!file) continue;
    const isMemory = entry.archivePath.startsWith('memory/');
    if (isMemory && !memory) continue;
    const treePath = isMemory ? `memory/${memory}/${entry.archivePath.slice('memory/'.length)}` : `config/${entry.archivePath}`;
    yield `M ${file.executable ? '100755' : '100644'} inline ${importPath(treePath)}\ndata ${file.data.length}\n`;
    yield file.data;
    yield '\n';
  }
}

/** A file as the runner gets it: settings rewritten for it, or null to leave the file out. */
async function readConfigFile(entry: ClaudeConfigEntry, configDir: string): Promise<{ data: Buffer; executable: boolean } | null> {
  let data: Buffer = await fs.readFile(entry.source);
  if (SETTINGS_FILES.has(entry.archivePath)) {
    const rewritten = rewriteSettingsFile(data, configDir);
    if (!rewritten) return null;
    data = rewritten;
  }
  // The file's own executable bit where the platform has one; on Windows, a `#!` line.
  return { data, executable: entry.executable ?? data.subarray(0, 2).toString('latin1') === '#!' };
}

/** A path as `git fast-import` reads it. */
export function importPath(treePath: string): string {
  return `"${treePath.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n')}"`;
}
