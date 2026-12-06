// A process's most recent stdout, retained whether or not a channel is
// attached, addressed by byte offset from the process's start (protocol
// revision 2). Entries are evicted from the front once the cap is exceeded.
//
// Memory stays bounded even for a line that never ends: the growing partial
// line is sealed into continuation chunks of at most cap/16 bytes, which are
// evictable like whole lines. Each entry records whether it starts a line, so
// an exact resume can begin mid-line while a gap replay starts on a line start.

const NEWLINE = 0x0a;

interface Entry {
  start: number;
  bytes: Buffer;
  /** True when the entry's first byte starts a line (false for a continuation chunk). */
  lineStart: boolean;
}

export class ReplayBuffer {
  readonly capBytes: number;
  private readonly sealBytes: number;
  /** A queue: entries before `head` are evicted and compacted away lazily. */
  private entries: Entry[] = [];
  private head = 0;
  private entriesBytes = 0;
  private partial: Buffer[] = [];
  private partialBytes = 0;
  private partialStart = 0;
  private partialLineStart = true;

  constructor(capBytes: number) {
    if (!Number.isFinite(capBytes) || capBytes <= 0) throw new RangeError(`capBytes must be positive: ${capBytes}`);
    this.capBytes = capBytes;
    this.sealBytes = Math.max(1, Math.floor(capBytes / 16));
  }

  /** Total stdout bytes produced so far; the offset of the next byte. */
  get endOffset(): number {
    return this.partialStart + this.partialBytes;
  }

  /** Offset of the oldest retained byte. May be mid-line. */
  get startOffset(): number {
    return this.head < this.entries.length ? this.entries[this.head].start : this.partialStart;
  }

  /** Bytes currently retained. */
  get size(): number {
    return this.entriesBytes + this.partialBytes;
  }

  append(chunk: Uint8Array): void {
    const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let from = 0;
    while (from < data.length) {
      const nl = data.indexOf(NEWLINE, from);
      if (nl !== -1) {
        this.addPartial(data.subarray(from, nl + 1));
        this.seal(true);
        from = nl + 1;
        continue;
      }
      // No newline: grow the partial line, sealing it every sealBytes.
      const take = Math.min(data.length - from, this.sealBytes - this.partialBytes);
      this.addPartial(data.subarray(from, from + take));
      from += take;
      if (this.partialBytes >= this.sealBytes) this.seal(false);
    }
    this.evict();
  }

  /** Retained bytes from `offset` (clamped to what is retained) to the end. */
  readFrom(offset: number): Buffer {
    const from = Math.max(offset, this.startOffset);
    const parts: Buffer[] = [];
    for (let i = this.head; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.start + e.bytes.length <= from) continue;
      parts.push(from > e.start ? e.bytes.subarray(from - e.start) : e.bytes);
    }
    const partial = Buffer.concat(this.partial, this.partialBytes);
    parts.push(from > this.partialStart ? partial.subarray(from - this.partialStart) : partial);
    return Buffer.concat(parts);
  }

  /**
   * The start of the line containing `offset` (or starting at it), or null if
   * that line's start was evicted. `offset` must be in startOffset..endOffset.
   */
  lineStartAtOrBefore(offset: number): number | null {
    if (offset >= this.partialStart && this.partialLineStart) return this.partialStart;
    let i = this.entries.length - 1;
    if (offset < this.partialStart) {
      while (i >= this.head && this.entries[i].start > offset) i--;
    }
    for (; i >= this.head; i--) {
      if (this.entries[i].lineStart) return this.entries[i].start;
    }
    return null;
  }

  /** The oldest retained line start, or null while only the tail of one long line is retained. */
  firstLineStart(): number | null {
    for (let i = this.head; i < this.entries.length; i++) {
      if (this.entries[i].lineStart) return this.entries[i].start;
    }
    return this.partialLineStart ? this.partialStart : null;
  }

  private addPartial(piece: Buffer): void {
    if (piece.length === 0) return;
    this.partial.push(Buffer.from(piece));
    this.partialBytes += piece.length;
  }

  /** Moves the partial into an entry; `lineEnded` says whether it ended with a newline. */
  private seal(lineEnded: boolean): void {
    if (this.partialBytes === 0) return;
    const bytes = Buffer.concat(this.partial, this.partialBytes);
    this.entries.push({ start: this.partialStart, bytes, lineStart: this.partialLineStart });
    this.entriesBytes += bytes.length;
    this.partialStart += bytes.length;
    this.partial = [];
    this.partialBytes = 0;
    this.partialLineStart = lineEnded;
  }

  private evict(): void {
    while (this.head < this.entries.length && this.size > this.capBytes) {
      this.entriesBytes -= this.entries[this.head].bytes.length;
      this.head++;
    }
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }
}
