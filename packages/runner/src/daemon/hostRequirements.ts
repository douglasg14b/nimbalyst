// The session VM size a repo asks for in its devcontainer.json `hostRequirements`
// (README "Session VM size"). The daemon reads the file from the repo's mirror
// before it creates the session host; see ContainerManager.

/** `cpus`, and `memory` in MiB. Absent fields mean the runner's default; the runner caps both at its maximum. */
export interface SessionResources {
  cpus?: number;
  memoryMb?: number;
}

/**
 * JSONC (devcontainer.json) to JSON: drops `//` and `/* *\/` comments and trailing
 * commas outside strings, and a leading BOM.
 */
export function stripJsonc(text: string): string {
  let out = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ]. Strings were copied
  // verbatim, so this pass must skip them too.
  return out.replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, str: string | undefined, close: string | undefined) => str ?? close ?? match);
}

const MEMORY = /^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b)?$/i;
const MB_PER_UNIT: Record<string, number> = { tb: 1024 * 1024, gb: 1024, mb: 1, kb: 1 / 1024, b: 1 / (1024 * 1024) };

/**
 * The session VM size a devcontainer.json's `hostRequirements` asks for: `cpus`
 * (a positive number) and `memory` ("6gb", "512mb"; a bare number is bytes) in
 * MiB, rounded up. Undefined when it asks for neither.
 */
export function parseHostRequirements(devcontainerJson: string): SessionResources | undefined {
  let config: unknown;
  try {
    config = JSON.parse(stripJsonc(devcontainerJson));
  } catch {
    return undefined;
  }
  const req = (config as { hostRequirements?: unknown } | null)?.hostRequirements;
  if (!req || typeof req !== 'object') return undefined;
  const { cpus, memory } = req as { cpus?: unknown; memory?: unknown };
  const out: SessionResources = {};
  if (typeof cpus === 'number' && Number.isFinite(cpus) && cpus > 0) out.cpus = cpus;
  const m = typeof memory === 'string' ? MEMORY.exec(memory.trim()) : null;
  if (m) {
    const mb = Math.ceil(Number(m[1]) * MB_PER_UNIT[(m[2] ?? 'b').toLowerCase()]);
    if (mb > 0) out.memoryMb = mb;
  }
  return out.cpus === undefined && out.memoryMb === undefined ? undefined : out;
}
