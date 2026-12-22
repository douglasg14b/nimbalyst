// The Claude config copy as a tar for a runner session's config.import, for
// runners from before config.apply.
import * as fs from 'fs/promises';
import type { ClaudeConfigEntry, ClaudeConfigScan } from './collect';
import { rewriteSettingsFile, SETTINGS_FILES } from './settings';

/** A file as the runner gets it: settings rewritten for it, or null to leave the file out. */
export async function readConfigFile(entry: ClaudeConfigEntry, configDir: string): Promise<{ data: Buffer; executable: boolean } | null> {
  let data: Buffer = await fs.readFile(entry.source);
  if (SETTINGS_FILES.has(entry.archivePath)) {
    const rewritten = rewriteSettingsFile(data, configDir);
    if (!rewritten) return null;
    data = rewritten;
  }
  // The file's own executable bit where the platform has one; on Windows, a `#!` line.
  return { data, executable: entry.executable ?? data.subarray(0, 2).toString('latin1') === '#!' };
}

/** Reads the scanned files and writes the tar. */
export async function buildClaudeConfigTar(scan: ClaudeConfigScan, configDir: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (const e of scan.entries) {
    if (e.dir) {
      chunks.push(...tarEntry(`${e.archivePath}/`, Buffer.alloc(0), 0o755, e.mtimeMs, '5'));
      continue;
    }
    const file = await readConfigFile(e, configDir);
    if (file) chunks.push(...tarEntry(e.archivePath, file.data, file.executable ? 0o755 : 0o644, e.mtimeMs, '0'));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

// --- ustar writer; names past 255 bytes go in a pax header ---

function tarEntry(name: string, data: Buffer, mode: number, mtimeMs: number, type: '0' | '5'): Buffer[] {
  const out: Buffer[] = [];
  const split = splitName(name);
  if (!split) {
    const record = paxRecord('path', name);
    out.push(header({ name: 'PaxHeader', prefix: '' }, record.length, 0o644, mtimeMs, 'x'), pad(record));
  }
  out.push(header(split ?? { name: name.slice(-100).replace(/^[^/]*\//, ''), prefix: '' }, data.length, mode, mtimeMs, type));
  if (data.length) out.push(pad(data));
  return out;
}

function splitName(name: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest.length > 0) return { name: rest, prefix };
  }
  return null;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body);
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}

function header(n: { name: string; prefix: string }, size: number, mode: number, mtimeMs: number, type: string): Buffer {
  const b = Buffer.alloc(512);
  b.write(n.name, 0, 100, 'utf8');
  b.write(octal(mode, 8), 100, 'ascii');
  b.write(octal(0, 8), 108, 'ascii');
  b.write(octal(0, 8), 116, 'ascii');
  b.write(octal(size, 12), 124, 'ascii');
  b.write(octal(Math.floor(mtimeMs / 1000), 12), 136, 'ascii');
  b.write('        ', 148, 'ascii');
  b.write(type, 156, 'ascii');
  b.write('ustar\0', 257, 'ascii');
  b.write('00', 263, 'ascii');
  b.write(n.prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return b;
}

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, '0')}\0`;
}

function pad(data: Buffer): Buffer {
  const rem = data.length % 512;
  return rem ? Buffer.concat([data, Buffer.alloc(512 - rem)]) : data;
}
