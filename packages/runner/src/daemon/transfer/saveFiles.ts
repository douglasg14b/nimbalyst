// Sessions' saves on the runner's system disk, outside the session storage, which
// may be full or read-only when a save is needed most:
//
//   <dir>/<sessionId>/<saveId>.save   the one save (SaveManifest line, then two git bundles)
//   <dir>/<sessionId>/state.json      what is known of the session's work (SessionState)
//   <dir>/<sessionId>/tmp-*           a save being written
//
// A new save appears complete under its own name, then the state names it, then
// the old file goes. So whenever the daemon stops, the state names a whole file.
import { closeSync, createReadStream, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { errorMessage, noopLogger, type Logger } from '../../log/logger.ts';
import type { SaveInfo, SaveManifest, SessionUsage } from '../../protocol/messages.ts';
import { MISSING_SAVE_EXIT } from '../../protocol/transfer.ts';
import { DaemonError } from '../errors.ts';
import type { ExecHandle } from '../exec.ts';
import { syncDir, validateFileId, validateOffset } from './blobs.ts';
import { opHandle } from './helper.ts';
import type { ConfigCommit } from './store.ts';

const STATE_FILE = 'state.json';
/** A state file that could not be read is kept under this name, with the session's save files. */
const UNREADABLE_STATE = 'state.unreadable.json';
/** Commits the desktop holds. Only the newest matter: they build on the older ones. */
const MAX_HAVE = 32;

export interface StoredSave extends SaveInfo, Pick<SaveManifest, 'branchSha' | 'checkpointSha' | 'conversationSha'> {}

export interface SessionState {
  sessionId: string;
  repoId?: string;
  /** The turn whose Claude process started last; 0 before the first. */
  turn: number;
  /** The turn host drives it: no desktop starts Claude in it. */
  hosted?: boolean;
  /** What the turn host said last of its plans with it; see HostedReport. waitingSince: epoch ms. */
  ahead?: boolean;
  waitingSince?: number;
  /** The turn host made it itself, for this session. */
  from?: { sessionId: string; branch: string };
  /** Claude's config as the desktop applied it last; a session made for this one gets it too. */
  config?: ConfigCommit;
  /** What `turn` did is in no save yet. */
  unsaved?: boolean;
  save?: StoredSave;
  /** Why the last attempt to save `turn` failed. */
  error?: { turn: number; message: string };
  /** The turn that a restart of the daemon cut off, until the next one starts. */
  interruptedTurn?: number;
  /** Commits the desktop holds, newest first. A save leaves them out. */
  have: string[];
  usage?: SessionUsage;
  /** The session itself is gone; only its save is left. */
  purged?: boolean;
}

/** The parts of a save, as the session host produces them. */
export interface SaveSource {
  manifest: SaveManifest;
  /** The two bundles, exactly as long as the manifest says. */
  bundles: Array<AsyncIterable<Buffer>>;
}

export function saveInfo({ saveId, turn, bytes, at }: StoredSave): SaveInfo {
  return { saveId, turn, bytes, at };
}

export class SaveFiles {
  private readonly dir: string;
  private readonly log: Logger;
  private readonly states = new Map<string, SessionState>();

  constructor(opts: { dir: string; logger?: Logger }) {
    this.dir = opts.dir;
    this.log = opts.logger ?? noopLogger;
  }

  /** Reads every session's state and removes files no state names. */
  init(): void {
    mkdirSync(this.dir, { recursive: true });
    for (const sessionId of readdirSync(this.dir)) {
      const dir = join(this.dir, sessionId);
      if (!statSync(dir).isDirectory()) continue;
      const state = this.read(sessionId);
      if (state) this.states.set(sessionId, state);
      const names = readdirSync(dir);
      for (const name of names) {
        const unnamed = state && name.endsWith('.save') && name !== `${state.save?.saveId}.save` && !names.includes(UNREADABLE_STATE);
        if (name.startsWith('tmp-') || unnamed) rmSync(join(dir, name), { force: true });
      }
    }
  }

  get(sessionId: string): SessionState | undefined {
    return this.states.get(sessionId);
  }

  all(): SessionState[] {
    return [...this.states.values()];
  }

  /**
   * Changes a session's state and writes it. A failed write is logged, not thrown:
   * the state in memory stays right, and nothing about a session may depend on this disk.
   */
  update(sessionId: string, change: (state: SessionState) => void): SessionState {
    const state = this.states.get(sessionId) ?? { sessionId, turn: 0, have: [] };
    change(state);
    state.have = [...new Set(state.have)].slice(0, MAX_HAVE);
    this.states.set(sessionId, state);
    try {
      this.write(state);
    } catch (err) {
      this.log.error(`session ${sessionId}: its state could not be written: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
    }
    return state;
  }

  /** Writes a save and makes it the session's only one. The previous one stays until this one is complete. */
  async store(sessionId: string, { manifest, bundles }: SaveSource): Promise<StoredSave> {
    const dir = join(this.dir, sessionId);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `tmp-${randomUUID()}`);
    const hash = createHash('sha256');
    let bytes = 0;
    const file = await open(tmp, 'wx', 0o600);
    try {
      const append = async (chunk: Buffer): Promise<void> => {
        await file.appendFile(chunk);
        hash.update(chunk);
        bytes += chunk.length;
      };
      await append(manifestLine(manifest));
      for (const [i, expected] of [manifest.workspaceBytes, manifest.conversationBytes].entries()) {
        const start = bytes;
        for await (const chunk of bundles[i]) await append(chunk);
        if (bytes - start !== expected) throw new Error(`a bundle ended at ${bytes - start} of ${expected} bytes`);
      }
      await file.sync();
      const { turn, branchSha, checkpointSha, conversationSha } = manifest;
      const save: StoredSave = { saveId: hash.digest('hex'), turn, bytes, at: new Date().toISOString(), branchSha, checkpointSha, conversationSha };
      const old = this.states.get(sessionId)?.save;
      renameSync(tmp, this.path(sessionId, save.saveId));
      syncDir(dir);
      const state = this.states.get(sessionId) ?? { sessionId, turn, have: [] };
      // A turn that started meanwhile is still to be saved.
      const next: SessionState = { ...state, save, ...(state.turn === turn ? { unsaved: false, error: undefined } : {}) };
      try {
        this.write(next); // must succeed before the old file goes
      } catch (err) {
        if (old?.saveId !== save.saveId) rmSync(this.path(sessionId, save.saveId), { force: true });
        throw err;
      }
      this.states.set(sessionId, next);
      if (old && old.saveId !== save.saveId) rmSync(this.path(sessionId, old.saveId), { force: true });
      return save;
    } finally {
      await file.close();
      rmSync(tmp, { force: true });
    }
  }

  /** The desktop holds the save: its commits are left out from now on, and the file goes. False for any but the current one. */
  confirm(sessionId: string, rawSaveId: unknown): boolean {
    const saveId = validateFileId(rawSaveId, 'saveId');
    const save = this.states.get(sessionId)?.save;
    if (save?.saveId !== saveId) return false;
    const state = this.update(sessionId, (s) => {
      s.have.unshift(...[save.checkpointSha, save.branchSha, save.conversationSha].filter((sha) => sha !== undefined));
      s.save = undefined;
    });
    rmSync(this.path(sessionId, saveId), { force: true });
    if (state.purged) this.remove(sessionId);
    return true;
  }

  /** Forgets the session, its save included. */
  remove(sessionId: string): void {
    this.states.delete(sessionId);
    rmSync(join(this.dir, sessionId), { recursive: true, force: true });
  }

  /** save.fetch: a save from `offset`. One that is replaced meanwhile is still sent to its end. */
  fetch(sessionId: string, rawSaveId: unknown, rawOffset: unknown): ExecHandle {
    const saveId = validateFileId(rawSaveId, 'opArgs.saveId');
    const offset = validateOffset(rawOffset ?? 0, 'opArgs.offset');
    let fd: number;
    try {
      fd = openSync(this.path(sessionId, saveId), 'r');
    } catch {
      return opHandle(async () => MISSING_SAVE_EXIT);
    }
    if (offset > fstatSync(fd).size) {
      closeSync(fd);
      throw new DaemonError('bad_request', 'opArgs.offset is past the end of the save');
    }
    return opHandle(async (io) => {
      const file = createReadStream('', { fd, start: offset });
      io.signal.addEventListener('abort', () => file.destroy(), { once: true });
      await new Promise<void>((resolve, reject) => {
        file.once('error', reject).once('close', resolve);
        file.pipe(io.stdout, { end: false });
      });
      return 0;
    });
  }

  /** The workspace bundle inside a save written from `manifest`. */
  workspaceBundle(sessionId: string, saveId: string, manifest: SaveManifest): Readable {
    const start = manifestLine(manifest).length;
    return createReadStream('', { fd: openSync(this.path(sessionId, saveId), 'r'), start, end: start + manifest.workspaceBytes - 1 });
  }

  /** Bytes of all save files. */
  bytes(): number {
    return this.all().reduce((n, s) => n + (s.save?.bytes ?? 0), 0);
  }

  private path(sessionId: string, saveId: string): string {
    return join(this.dir, sessionId, `${saveId}.save`);
  }

  private read(sessionId: string): SessionState | null {
    const dir = join(this.dir, sessionId);
    try {
      const raw = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as Partial<SessionState>;
      const state: SessionState = { ...raw, sessionId, turn: raw.turn ?? 0, have: raw.have ?? [] };
      if (state.save && !statSync(this.path(sessionId, state.save.saveId), { throwIfNoEntry: false })) {
        this.log.error(`session ${sessionId}: its save file is gone`, { sessionId, saveId: state.save.saveId });
        state.save = undefined;
      }
      return state;
    } catch (err) {
      this.log.error(`session ${sessionId}: its state cannot be read; its files are left as they are: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
      try {
        renameSync(join(dir, STATE_FILE), join(dir, UNREADABLE_STATE));
      } catch {
        // there is none
      }
      return null;
    }
  }

  private write(state: SessionState): void {
    const dir = join(this.dir, state.sessionId);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `tmp-${randomUUID()}`);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(dir, STATE_FILE));
    syncDir(dir);
  }
}

/** The first line of a save file. */
function manifestLine(manifest: SaveManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest)}\n`);
}
