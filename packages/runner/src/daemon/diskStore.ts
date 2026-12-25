// The runner's disk store (README "Revision 4"): each session's raw disks and
// the bases cloned from them, as sparse files on a reflink-capable filesystem
// (XFS with reflink=1, or btrfs).
//
//   <STORE_DIR>/sessions/<sessionId>/docker.img, ws.img, home.img   ext4 inside, formatted by the session host
//   <STORE_DIR>/bases/<baseId>/docker.img, ws.img, home.img, meta.json
//
// home.img holds the Claude files. Older sessions have them in a Docker volume
// instead, and older bases have none: both are without a home.img.
//
// Clones are FICLONE copies and never fall back to a byte copy: a 64 GiB sparse
// file would be materialized. Without reflink the store still holds session
// disks, but fromBase and base.snapshot are refused.
import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, statfs, truncate, unlink, writeFile, open } from 'node:fs/promises';
import { posix } from 'node:path';

import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerBaseInfo } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';

export const DOCKER_IMG = 'docker.img';
export const WS_IMG = 'ws.img';
export const HOME_IMG = 'home.img';
const IMAGES = [DOCKER_IMG, WS_IMG, HOME_IMG] as const;
export type DiskImage = (typeof IMAGES)[number];
/** Present while a workspace cloned from a base has not been retargeted to its session yet. */
const RETARGET_MARKER = 'retarget';
const META = 'meta.json';
const TMP_PREFIX = '.tmp-';

/** Reflink copy; throws (ENOTSUP, EXDEV, ...) instead of copying bytes. */
export function reflinkFile(src: string, dst: string): Promise<void> {
  return copyFile(src, dst, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
}

/**
 * Exclusive bytes from `filefrag -v -b1 <file>`: the length of every extent not
 * flagged `shared`. Unwritten (preallocated) extents count, as they occupy the
 * store. Null when the output is not a complete FIEMAP listing.
 */
export function parseFilefragExclusive(output: string): number | null {
  let bytes = 0;
  let extents = 0;
  let found: number | null = null;
  for (const line of output.split('\n')) {
    const ext = /^\s*\d+:\s*\d+\.\.\s*\d+:\s*\d+\.\.\s*\d+:\s*(\d+):(.*)$/.exec(line);
    if (ext) {
      extents++;
      if (!/\bshared\b/.test(ext[2])) bytes += Number(ext[1]);
      continue;
    }
    const total = /:\s+(\d+) extents? found\s*$/.exec(line);
    if (total) found = Number(total[1]);
  }
  // The footer counts physically discontiguous extents, so it can be lower than the lines printed, never higher.
  if (found === null || extents < found) return null;
  return bytes;
}

/** Inodes of the files attached to loop devices, from util-linux `losetup -a`. Null when a line cannot be read. */
export function parseLoopInodes(output: string): Set<number> | null {
  const inodes = new Set<number>();
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    // /dev/loop0: [2049]:131 (/nim/disks/docker.img)
    const m = /^\/dev\/loop\d+:\s*\[[^\]]*\]:(\d+)\s/.exec(line);
    if (!m) return null;
    inodes.add(Number(m[1]));
  }
  return inodes;
}

/** True when `dumpe2fs -h` lists the needs_recovery feature (an unclean journal); null without a features line. */
export function ext4NeedsRecovery(dumpe2fsHeader: string): boolean | null {
  const m = /^Filesystem features:\s*(.*)$/m.exec(dumpe2fsHeader);
  if (!m) return null;
  return m[1].split(/\s+/).includes('needs_recovery');
}

export interface DiskStoreOptions {
  dir: string;
  dockerDiskBytes: number;
  wsDiskBytes: number;
  homeDiskBytes: number;
  run: CommandRunner;
  /** Reflink copy; tests substitute a plain copy. */
  clone?: (src: string, dst: string) => Promise<void>;
  /** filefrag results are reused for this long. Default 60 s. */
  sizeCacheMs?: number;
  logger?: Logger;
}

export interface PreparedDisks {
  /** ws.img did not exist before this call: nothing of the session was on the runner. */
  freshWorkspace: boolean;
  /** The base a disk was cloned from in this call. */
  clonedFrom?: string;
  /** The workspace came from a base and still has to be moved to the session's branch. */
  retarget: boolean;
}

export interface DiskBytes {
  ws: number;
  docker: number;
  home?: number;
}

export interface StoreTotals {
  total: number;
  free: number;
  used: number;
  reflink: boolean;
}

export class DiskStore {
  private readonly opts: Required<DiskStoreOptions>;
  private reflinkOk = false;
  private trimFailed = false;
  private readonly sizeCache = new Map<string, { at: number; bytes: number }>();

  constructor(opts: DiskStoreOptions) {
    this.opts = { clone: reflinkFile, sizeCacheMs: 60_000, logger: noopLogger, ...opts };
  }

  get dir(): string {
    return this.opts.dir;
  }

  get reflink(): boolean {
    return this.reflinkOk;
  }

  sessionDir(sessionId: string): string {
    return posix.join(this.opts.dir, 'sessions', sessionId);
  }

  baseDir(baseId: string): string {
    return posix.join(this.opts.dir, 'bases', baseId);
  }

  /** Creates the layout, drops half-made snapshots and probes reflink with a small temp file. */
  async init(): Promise<void> {
    await mkdir(posix.join(this.opts.dir, 'sessions'), { recursive: true });
    await mkdir(posix.join(this.opts.dir, 'bases'), { recursive: true });
    for (const name of await listDir(posix.join(this.opts.dir, 'bases'))) {
      if (name.startsWith(TMP_PREFIX)) await rm(posix.join(this.opts.dir, 'bases', name), { recursive: true, force: true });
    }
    const probe = posix.join(this.opts.dir, `${TMP_PREFIX}reflink-probe-${process.pid}`);
    try {
      await writeFile(probe, 'nimbalyst reflink probe\n');
      await this.opts.clone(probe, `${probe}.clone`);
      this.reflinkOk = true;
    } catch (err) {
      this.reflinkOk = false;
      this.opts.logger.warn(`disk store ${this.opts.dir} has no reflink (${errorMessage(err)}); bases are disabled`, { dir: this.opts.dir, err: errorMessage(err) });
    } finally {
      await rm(probe, { force: true });
      await rm(`${probe}.clone`, { force: true });
    }
    this.opts.logger.info(`disk store ${this.opts.dir}: reflink ${this.reflinkOk ? 'yes' : 'no'}`, { dir: this.opts.dir, reflink: this.reflinkOk });
  }

  /** Throws bad_request unless the base exists and the store can clone it. */
  async assertBaseUsable(baseId: string): Promise<void> {
    if (!this.reflinkOk) throw new DaemonError('bad_request', 'this runner\'s disk store has no reflink support; bases are unavailable');
    for (const img of [DOCKER_IMG, WS_IMG]) {
      if (!(await exists(posix.join(this.baseDir(baseId), img)))) throw new DaemonError('bad_request', `base ${baseId} does not exist on this runner`);
    }
  }

  /**
   * Makes sure the disks exist before the session host starts: missing ones
   * are cloned from `fromBase` when given, else created empty (sparse). A
   * complete session ignores `fromBase` and is never validated against it.
   * homeVolume: the session's Claude files are in a volume, so it gets no home.img.
   */
  async prepareSession(sessionId: string, fromBase: string | undefined, homeVolume: boolean): Promise<PreparedDisks> {
    const dir = this.sessionDir(sessionId);
    const ws = posix.join(dir, WS_IMG);
    const docker = posix.join(dir, DOCKER_IMG);
    const home = posix.join(dir, HOME_IMG);
    const hasWs = await exists(ws);
    const hasDocker = await exists(docker);
    if (fromBase && (!hasWs || !hasDocker)) await this.assertBaseUsable(fromBase);
    await mkdir(dir, { recursive: true });
    let clonedFrom: string | undefined;
    if (!hasWs) {
      if (fromBase) {
        // The marker goes first: a crash or failed setup after the clone must still retarget on the next create.
        await writeFile(posix.join(dir, RETARGET_MARKER), `${fromBase}\n`);
        await this.opts.clone(posix.join(this.baseDir(fromBase), WS_IMG), ws);
        clonedFrom = fromBase;
      } else {
        await createSparse(ws, this.opts.wsDiskBytes);
      }
    }
    if (!hasDocker) {
      if (fromBase) {
        await this.opts.clone(posix.join(this.baseDir(fromBase), DOCKER_IMG), docker);
        clonedFrom = fromBase;
      } else {
        await createSparse(docker, this.opts.dockerDiskBytes);
      }
    }
    if (!homeVolume && !(await exists(home))) {
      const baseHome = fromBase && posix.join(this.baseDir(fromBase), HOME_IMG);
      if (baseHome && (await exists(baseHome))) await this.opts.clone(baseHome, home);
      else await createSparse(home, this.opts.homeDiskBytes);
    }
    for (const file of [ws, docker, home]) this.sizeCache.delete(file);
    return { freshWorkspace: !hasWs, ...(clonedFrom ? { clonedFrom } : {}), retarget: await exists(posix.join(dir, RETARGET_MARKER)) };
  }

  async retargetPending(sessionId: string): Promise<boolean> {
    return exists(posix.join(this.sessionDir(sessionId), RETARGET_MARKER));
  }

  /** The session's setup ran with retarget: its workspace is its own now. */
  async clearRetarget(sessionId: string): Promise<void> {
    await rm(posix.join(this.sessionDir(sessionId), RETARGET_MARKER), { force: true });
  }

  /** Removes one disk; returns its exclusive bytes. */
  async dropImage(sessionId: string, image: DiskImage): Promise<number> {
    const file = posix.join(this.sessionDir(sessionId), image);
    if (!(await exists(file))) return 0;
    const bytes = await this.exclusiveBytes(file, 0);
    await unlink(file);
    this.sizeCache.delete(file);
    return bytes;
  }

  /** Removes the session's directory; returns the exclusive bytes its disks held. */
  async removeSession(sessionId: string): Promise<number> {
    const dir = this.sessionDir(sessionId);
    if (!(await exists(dir))) return 0;
    let bytes = 0;
    for (const img of IMAGES) {
      const file = posix.join(dir, img);
      if (await exists(file)) bytes += await this.exclusiveBytes(file, 0);
      this.sizeCache.delete(file);
    }
    await rm(dir, { recursive: true, force: true });
    if (await exists(dir)) throw new DaemonError('internal', `session disks ${dir} could not be removed`);
    return bytes;
  }

  /**
   * Reflinks a stopped session's disks into bases/<baseId>. Refuses unless the
   * store has reflink, the docker and workspace disks exist, no disk is attached
   * to a loop device (matched by inode: losetup shows the path as seen inside the
   * session host) and no ext4 journal needs recovery. Claude files in a volume are
   * left out. Built in a temp dir and renamed, so a base is either complete or absent.
   */
  async snapshot(sessionId: string, baseId: string): Promise<{ bytes: number }> {
    if (!this.reflinkOk) throw new DaemonError('bad_request', 'this runner\'s disk store has no reflink support; bases are unavailable');
    const target = this.baseDir(baseId);
    if (await exists(target)) throw new DaemonError('bad_request', `base ${baseId} already exists`);
    const dir = this.sessionDir(sessionId);
    const images: DiskImage[] = [];
    for (const img of IMAGES) {
      if (await this.hasImage(sessionId, img)) images.push(img);
      else if (img !== HOME_IMG) throw new DaemonError('bad_request', `session ${sessionId} has no ${img}; nothing to snapshot`);
    }
    const files = images.map((img) => posix.join(dir, img));
    await this.assertDetached(files);
    for (const file of files) await this.assertClean(file);
    const tmp = posix.join(this.opts.dir, 'bases', `${TMP_PREFIX}${baseId}-${process.pid}-${Date.now()}`);
    await mkdir(tmp, { recursive: true });
    try {
      for (const img of images) await this.opts.clone(posix.join(dir, img), posix.join(tmp, img));
      await writeFile(posix.join(tmp, META), `${JSON.stringify({ baseId, createdAt: new Date().toISOString(), fromSessionId: sessionId })}\n`);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      throw err;
    }
    let bytes = 0;
    for (const img of images) bytes += await allocatedBytes(posix.join(target, img));
    // The session's disks now share their extents with the base.
    for (const file of files) this.sizeCache.delete(file);
    this.opts.logger.info(`snapshot of session ${sessionId} as base ${baseId}: ${bytes} bytes allocated`, { sessionId, baseId, bytes });
    return { bytes };
  }

  /** Removes bases/<baseId>; returns the exclusive bytes it held. Sessions cloned from it keep their own copies. */
  async deleteBase(baseId: string): Promise<number> {
    const dir = this.baseDir(baseId);
    if (!(await exists(dir))) return 0;
    let bytes = 0;
    for (const img of IMAGES) {
      const file = posix.join(dir, img);
      if (await exists(file)) bytes += await this.exclusiveBytes(file, 0);
      this.sizeCache.delete(file);
    }
    await rm(dir, { recursive: true, force: true });
    if (await exists(dir)) throw new DaemonError('internal', `base ${dir} could not be removed`);
    // Extents the base shared with sessions are now theirs alone.
    this.sizeCache.clear();
    this.opts.logger.info(`deleted base ${baseId} (${bytes} bytes)`, { baseId, bytes });
    return bytes;
  }

  /** Session ids with a directory in the store. */
  async sessionIds(): Promise<string[]> {
    return (await listDir(posix.join(this.opts.dir, 'sessions'))).filter((n) => !n.startsWith('.'));
  }

  /** Exclusive bytes of a session's disks (0 for a missing one). No `home`: its Claude files are not on a disk here. */
  async sessionBytes(sessionId: string, maxAgeMs?: number): Promise<DiskBytes> {
    const size = async (img: DiskImage) => ((await this.hasImage(sessionId, img)) ? this.exclusiveBytes(posix.join(this.sessionDir(sessionId), img), maxAgeMs) : undefined);
    const home = await size(HOME_IMG);
    return { ws: (await size(WS_IMG)) ?? 0, docker: (await size(DOCKER_IMG)) ?? 0, ...(home !== undefined ? { home } : {}) };
  }

  async hasImage(sessionId: string, image: DiskImage): Promise<boolean> {
    return exists(posix.join(this.sessionDir(sessionId), image));
  }

  /** Complete bases with their exclusive bytes. */
  async bases(maxAgeMs?: number): Promise<RunnerBaseInfo[]> {
    const out: RunnerBaseInfo[] = [];
    for (const baseId of await listDir(posix.join(this.opts.dir, 'bases'))) {
      if (baseId.startsWith('.')) continue;
      const dir = this.baseDir(baseId);
      let createdAt = '';
      try {
        createdAt = String((JSON.parse(await readFile(posix.join(dir, META), 'utf8')) as { createdAt?: unknown }).createdAt ?? '');
      } catch {
        continue; // not a base this daemon made
      }
      let bytes = 0;
      for (const img of IMAGES) {
        if (await exists(posix.join(dir, img))) bytes += await this.exclusiveBytes(posix.join(dir, img), maxAgeMs);
      }
      out.push({ baseId, createdAt, bytes });
    }
    return out.sort((a, b) => a.baseId.localeCompare(b.baseId));
  }

  async totals(): Promise<StoreTotals> {
    try {
      const s = await statfs(this.opts.dir);
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) * s.bsize, reflink: this.reflinkOk };
    } catch (err) {
      this.opts.logger.warn(`statfs ${this.opts.dir}: ${errorMessage(err)}`, { path: this.opts.dir, err: errorMessage(err) });
      return { total: 0, free: 0, used: 0, reflink: this.reflinkOk };
    }
  }

  /**
   * Gives the space freed in the store back to the system disk: the store's image
   * file otherwise keeps every block it ever used. Not the `discard` mount option,
   * which needs a remount and which xfs(5) advises against for its cost.
   */
  async trim(): Promise<void> {
    const r = await this.opts.run('fstrim', [this.opts.dir], { timeoutMs: 30 * 60_000 });
    // Once: a device that cannot discard fails every time.
    if (r.code !== 0 && !this.trimFailed) this.opts.logger.warn(`fstrim ${this.opts.dir}: ${r.stderr.trim()}`, { dir: this.opts.dir, code: r.code, err: r.stderr.trim() });
    this.trimFailed = r.code !== 0;
  }

  /** Exclusive bytes from filefrag, or as read up to maxAgeMs ago; else allocated bytes. */
  async exclusiveBytes(file: string, maxAgeMs = this.opts.sizeCacheMs): Promise<number> {
    const cached = this.sizeCache.get(file);
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.bytes;
    const r = await this.opts.run('filefrag', ['-v', '-b1', file], { timeoutMs: 120_000 });
    let bytes = r.code === 0 ? parseFilefragExclusive(r.stdout) : null;
    if (bytes === null) {
      this.opts.logger.warn(`filefrag ${file}: ${r.code === 0 ? 'unreadable output' : `exit ${r.code} ${r.stderr.trim()}`}; using allocated bytes`, {
        file,
        code: r.code,
        ...(r.code === 0 ? {} : { err: r.stderr.trim() }),
      });
      bytes = await allocatedBytes(file);
    }
    this.sizeCache.set(file, { at: Date.now(), bytes });
    return bytes;
  }

  private async assertDetached(files: string[]): Promise<void> {
    const r = await this.opts.run('losetup', ['-a'], { timeoutMs: 30_000 });
    const attached = r.code === 0 ? parseLoopInodes(r.stdout) : null;
    if (!attached) throw new DaemonError('internal', `cannot tell which files are attached to loop devices (losetup -a: exit ${r.code} ${r.stderr.trim()})`);
    for (const file of files) {
      const { ino } = await stat(file);
      if (attached.has(ino)) throw new DaemonError('bad_request', `${posix.basename(file)} is still attached to a loop device; stop the session host first`);
    }
  }

  private async assertClean(file: string): Promise<void> {
    const r = await this.opts.run('dumpe2fs', ['-h', file], { timeoutMs: 60_000 });
    const dirty = r.code === 0 ? ext4NeedsRecovery(r.stdout) : null;
    if (dirty === null) throw new DaemonError('bad_request', `${posix.basename(file)} holds no readable ext4 filesystem (dumpe2fs: exit ${r.code})`);
    if (dirty) throw new DaemonError('bad_request', `${posix.basename(file)} was not shut down cleanly (needs_recovery); start and stop the session again`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** A new sparse file of `bytes`; refuses to touch an existing one. */
async function createSparse(path: string, bytes: number): Promise<void> {
  const fh = await open(path, 'wx');
  await fh.close();
  await truncate(path, bytes);
}

async function allocatedBytes(path: string): Promise<number> {
  const s = await stat(path);
  return Number.isFinite(s.blocks) ? s.blocks * 512 : s.size;
}
