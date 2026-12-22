// The runner's Docker Hub pull-through cache (README "Docker Hub cache"): the installer's
// registry:2 container `nim-registry-mirror`, its blobs in the `nim-registry-mirror` volume.
// Shortly after start, then every REGISTRY_CACHE_INTERVAL_MS (1 h), the daemon measures the
// blobs in a short-lived helper container (the session host image carries node) and, when the
// cache is over REGISTRY_CACHE_MAX_GB or the runner's docker disk has less than 10% free,
// deletes the oldest blobs (by the time they were cached) with the mirror stopped. A missing
// blob is fetched from Docker Hub again on the next pull, and while the mirror is down every
// dockerd falls back to Docker Hub.
import { statfs } from 'node:fs/promises';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { CommandRunner } from './command.ts';
import { helperRunArgs } from './transfer/helper.ts';

export const MIRROR_CONTAINER = 'nim-registry-mirror';
export const MIRROR_VOLUME = 'nim-registry-mirror';
const REGISTRY_ROOT = '/var/lib/registry';
/** registry:2's filesystem layout: blobs/sha256/<first two hex>/<hex>/data. */
const BLOBS_DIR = `${REGISTRY_ROOT}/docker/registry/v2/blobs/sha256`;
/** Below this share of free space on the docker disk the cache gives space back. */
export const MIN_FREE_RATIO = 0.1;

/** Prints "<mtime ms> <bytes> <hex digest>" per blob under argv[1]. */
export const LIST_BLOBS_SCRIPT = `const fs = require('fs');
const root = process.argv[1];
const ls = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const out = [];
for (const xx of ls(root)) for (const d of ls(root + '/' + xx)) {
  try { const s = fs.statSync(root + '/' + xx + '/' + d + '/data'); out.push(Math.round(s.mtimeMs) + ' ' + s.size + ' ' + d); } catch {}
}
process.stdout.write(out.join('\\n'));`;

/** Removes the blob directory of every hex digest on stdin under argv[1]; prints how many. */
export const DELETE_BLOBS_SCRIPT = `const fs = require('fs');
const root = process.argv[1];
let n = 0;
for (const d of fs.readFileSync(0, 'utf8').split('\\n')) {
  if (!/^[0-9a-f]{64}$/.test(d)) continue;
  fs.rmSync(root + '/' + d.slice(0, 2) + '/' + d, { recursive: true, force: true });
  n++;
}
process.stdout.write(String(n));`;

export interface CachedBlob {
  digest: string;
  bytes: number;
  mtimeMs: number;
}

export function parseBlobList(stdout: string): CachedBlob[] {
  const blobs: CachedBlob[] = [];
  for (const line of stdout.split('\n')) {
    const [mtime, size, digest] = line.trim().split(' ');
    const mtimeMs = Number(mtime);
    const bytes = Number(size);
    if (digest && /^[0-9a-f]{64}$/.test(digest) && Number.isFinite(mtimeMs) && Number.isSafeInteger(bytes) && bytes >= 0) blobs.push({ digest, bytes, mtimeMs });
  }
  return blobs;
}

export type EvictionReason = 'over_cap' | 'low_disk';

/**
 * Oldest blobs first until the cache is at most `capBytes` and, when the disk was under
 * the free-space floor, until the freed bytes bring it back above it (or nothing is left).
 */
export function planEviction(blobs: CachedBlob[], opts: { capBytes: number; disk: { total: number; free: number } | null; minFreeRatio?: number }): { reason: EvictionReason | null; evict: CachedBlob[] } {
  const total = blobs.reduce((n, b) => n + b.bytes, 0);
  const floor = opts.disk && opts.disk.total > 0 ? opts.disk.total * (opts.minFreeRatio ?? MIN_FREE_RATIO) : 0;
  const overCap = total > opts.capBytes;
  const lowDisk = !!opts.disk && opts.disk.free < floor;
  if (!overCap && !lowDisk) return { reason: null, evict: [] };
  const evict: CachedBlob[] = [];
  let left = total;
  let free = opts.disk?.free ?? 0;
  for (const b of [...blobs].sort((x, y) => x.mtimeMs - y.mtimeMs || x.digest.localeCompare(y.digest))) {
    if (left <= opts.capBytes && (!lowDisk || free >= floor)) break;
    evict.push(b);
    left -= b.bytes;
    free += b.bytes;
  }
  return { reason: overCap ? 'over_cap' : 'low_disk', evict };
}

export interface RegistryCacheOptions {
  run: CommandRunner;
  /** Resolves to the session host image (built if missing); the helper runs node from it. */
  helperImage: () => Promise<string>;
  capBytes: number;
  /** Path whose filesystem holds the runner's Docker data (DISK_PATH). */
  diskPath: string;
  diskTotals?: (path: string) => Promise<{ total: number; free: number }>;
  /** Between checks. Default 1 h; the first runs after min(1 min, this). */
  intervalMs?: number;
  docker?: string;
  logger?: Logger;
}

export interface EvictionEvent {
  reason: EvictionReason;
  bytes: number;
  blobs: number;
}

const statfsTotals = async (path: string): Promise<{ total: number; free: number }> => {
  const s = await statfs(path);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
};

export class RegistryCache {
  /** As of the last measurement; null before one, or when the mirror container is missing. */
  state: { bytes: number; blobs: number } | null = null;
  private readonly opts: Required<RegistryCacheOptions>;
  private readonly listeners: ((e: EvictionEvent) => void)[] = [];
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(opts: RegistryCacheOptions) {
    this.opts = { diskTotals: statfsTotals, intervalMs: 3_600_000, docker: 'docker', logger: noopLogger, ...opts };
  }

  onEvicted(listener: (e: EvictionEvent) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    const tick = (): void => {
      void this.check();
      this.timer = setTimeout(tick, this.opts.intervalMs);
      this.timer.unref();
    };
    this.timer = setTimeout(tick, Math.min(60_000, this.opts.intervalMs));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One measurement (and eviction if needed); never throws. Concurrent calls share one run. */
  check(): Promise<void> {
    this.running ??= this.checkOnce()
      .catch((err) => this.opts.logger.warn(`registry cache check failed: ${errorMessage(err)}`, { err: errorMessage(err) }))
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async checkOnce(): Promise<void> {
    const log = this.opts.logger;
    const inspected = await this.docker(['inspect', '--format', '{{.State.Running}}', MIRROR_CONTAINER]);
    if (inspected.code !== 0) {
      this.state = null;
      log.debug(`registry cache: no ${MIRROR_CONTAINER} container`);
      return;
    }
    const wasRunning = inspected.stdout.trim() === 'true';
    const image = await this.opts.helperImage();
    const listed = await this.helper(image, true, LIST_BLOBS_SCRIPT, '');
    if (listed.code !== 0) throw new Error(`listing blobs failed (exit ${listed.code}): ${listed.stderr.trim()}`);
    const blobs = parseBlobList(listed.stdout);
    const bytes = blobs.reduce((n, b) => n + b.bytes, 0);
    this.state = { bytes, blobs: blobs.length };
    let disk: { total: number; free: number } | null = null;
    try {
      disk = await this.opts.diskTotals(this.opts.diskPath);
    } catch (err) {
      log.warn(`statfs ${this.opts.diskPath}: ${errorMessage(err)}`, { path: this.opts.diskPath, err: errorMessage(err) });
    }
    const plan = planEviction(blobs, { capBytes: this.opts.capBytes, disk });
    log.info(`registry cache: ${blobs.length} blobs, ${bytes} bytes (cap ${this.opts.capBytes})`, { blobs: blobs.length, bytes, capBytes: this.opts.capBytes, ...(disk ? { diskFree: disk.free, diskTotal: disk.total } : {}) });
    if (!plan.reason || plan.evict.length === 0) return;

    // The registry must not serve or write a blob while it is deleted; dockerd falls back to Docker Hub meanwhile.
    if (wasRunning) {
      const stopped = await this.docker(['stop', '-t', '10', MIRROR_CONTAINER], 60_000);
      if (stopped.code !== 0) throw new Error(`docker stop ${MIRROR_CONTAINER} failed: ${stopped.stderr.trim()}`);
    }
    let removed;
    try {
      removed = await this.helper(image, false, DELETE_BLOBS_SCRIPT, `${plan.evict.map((b) => b.digest).join('\n')}\n`);
    } finally {
      if (wasRunning) {
        const started = await this.docker(['start', MIRROR_CONTAINER]);
        if (started.code !== 0) log.error(`docker start ${MIRROR_CONTAINER} failed: ${started.stderr.trim()}`, { err: started.stderr.trim() });
      }
    }
    if (removed.code !== 0) throw new Error(`deleting blobs failed (exit ${removed.code}): ${removed.stderr.trim()}`);
    const freed = plan.evict.reduce((n, b) => n + b.bytes, 0);
    this.state = { bytes: bytes - freed, blobs: blobs.length - plan.evict.length };
    const event: EvictionEvent = { reason: plan.reason, bytes: freed, blobs: plan.evict.length };
    log.info(`registry cache: evicted ${event.blobs} blobs, ${freed} bytes freed (${plan.reason})`, {
      reason: plan.reason, freedBytes: freed, evictedBlobs: event.blobs, cacheBytes: this.state.bytes, capBytes: this.opts.capBytes, ...(disk ? { diskFree: disk.free, diskTotal: disk.total } : {}),
    });
    for (const listener of this.listeners) listener(event);
  }

  private helper(image: string, readOnly: boolean, script: string, input: string) {
    return this.docker(helperRunArgs({ image, volume: MIRROR_VOLUME, target: REGISTRY_ROOT, readOnly, entrypoint: 'node', args: ['-e', script, BLOBS_DIR] }), 10 * 60_000, input);
  }

  private docker(args: string[], timeoutMs?: number, input?: string) {
    return this.opts.run(this.opts.docker, args, { ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(input === undefined ? {} : { input }) });
  }
}
