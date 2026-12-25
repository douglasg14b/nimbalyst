/**
 * Reads a kit, a conversation folder saved as a GNU or pax tar, as `git
 * fast-import` input. File by file, since a conversation can be large.
 */
import * as fs from 'fs/promises';
import { importPath } from '../claudeConfig/commit';

const BLOCK = 512;
const READ_BYTES = 1024 * 1024;

/** `ref` becomes one commit, without a parent, of the kit's files. */
export async function* kitImportStream(tar: string, ref: string): AsyncGenerator<Buffer | string> {
  yield `commit ${ref}\ncommitter Nimbalyst <checkpoint@nimbalyst.invalid> 0 +0000\ndata 0\n`;
  const file = await fs.open(tar, 'r');
  try {
    let position = 0;
    const read = async (size: number): Promise<Buffer> => {
      const data = Buffer.alloc(size);
      const { bytesRead } = await file.read(data, 0, size, position);
      if (bytesRead < size) throw new Error(`the saved conversation ${tar} is cut off`);
      position += size;
      return data;
    };
    /** Set by the entry before the one they are about, for names that do not fit a header. */
    let long: { name?: string; link?: string } = {};
    for (;;) {
      const header = await read(BLOCK);
      if (header.every((byte) => byte === 0)) return;
      const text = (start: number, length: number) => header.toString('utf8', start, start + length).split('\0')[0];
      const size = Number.parseInt(text(124, 12).trim() || '0', 8);
      const type = text(156, 1) || '0';
      const next = position + Math.ceil(size / BLOCK) * BLOCK;
      if (type === 'L' || type === 'K') {
        long[type === 'L' ? 'name' : 'link'] = (await read(size)).toString('utf8').split('\0')[0];
      } else if (type === 'x') {
        const records = paxRecords(await read(size));
        long = { ...long, ...(records.path ? { name: records.path } : {}), ...(records.linkpath ? { link: records.linkpath } : {}) };
      } else {
        const prefix = header.toString('latin1', 257, 263) === 'ustar\0' ? text(345, 155) : '';
        const name = (long.name ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100))).replace(/^(\.?\/)+/, '');
        if (type === '0') {
          yield `M ${Number.parseInt(text(100, 8).trim() || '0', 8) & 0o100 ? '100755' : '100644'} inline ${importPath(name)}\ndata ${size}\n`;
          for (let left = size; left > 0; left -= READ_BYTES) yield await read(Math.min(left, READ_BYTES));
          yield '\n';
        } else if (type === '2') {
          const link = Buffer.from(long.link ?? text(157, 100));
          yield `M 120000 inline ${importPath(name)}\ndata ${link.length}\n`;
          yield link;
          yield '\n';
        }
        long = {};
      }
      position = next;
    }
  } finally {
    await file.close();
  }
}

/** A pax header's "<length> <key>=<value>\n" records; the length counts the whole record in bytes. */
function paxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const length = Number.parseInt(data.toString('utf8', at, space), 10);
    if (space < 0 || !(length > 0)) break;
    const record = data.toString('utf8', space + 1, at + length - 1);
    records[record.slice(0, record.indexOf('='))] = record.slice(record.indexOf('=') + 1);
    at += length;
  }
  return records;
}
