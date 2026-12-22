// The Claude config copy as a git tree: the config under config/, and each
// project's auto-memory under memory/<memoryKey>/. The memory of other projects
// stays in the tree, so switching between projects sends nothing; a session only
// gets its own project's.
import { createHash } from 'crypto';
import type { ConfigCopy } from './collect';
import { readConfigFile } from './tar';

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
    yield `M ${file.executable ? '100755' : '100644'} inline ${quote(treePath)}\ndata ${file.data.length}\n`;
    yield file.data;
    yield '\n';
  }
}

function quote(treePath: string): string {
  return `"${treePath.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n')}"`;
}
