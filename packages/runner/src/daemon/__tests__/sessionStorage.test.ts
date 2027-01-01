// @vitest-environment node
// What a session leaves behind and what a desktop sends, on the runner's system
// disk, and what the daemon does when the session storage is full. Real git and
// real files behind a stand-in docker (localDocker.ts).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ChannelOp, ChannelOpArgs, RunnerToControl, SaveInfo, SaveManifest } from '../../protocol/messages.ts';
import { encodeDataFrame } from '../../protocol/frames.ts';
import { BAD_BLOB_EXIT, MISSING_SAVE_EXIT, NEWEST_REF } from '../../protocol/transfer.ts';
import { runCommand } from '../command.ts';
import { RunnerDaemon, type RunnerDaemonOptions } from '../daemon.ts';
import { DiskRepair } from '../diskRepair.ts';
import { DockerOps } from '../ops.ts';
import { ProcessManager } from '../processManager.ts';
import { SessionSaver } from '../sessionSaver.ts';
import { parseUsage } from '../sessionUsage.ts';
import { SpaceWatch } from '../spaceWatch.ts';
import { BlobStore } from '../transfer/blobs.ts';
import { SaveFiles } from '../transfer/saveFiles.ts';
import { FakeBackend, FakeStore, waitUntil } from './fakes.ts';
import { writeLocalDocker } from './localDocker.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nim-storage-'));
  cleanups.push(() => {
    spawnSync('chmod', ['-R', 'u+w', dir]);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
  cwd, stdio: 'pipe', encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x.invalid' },
}).trim();
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** The daemon on `dir`, without a control server: messages go in and out directly. */
async function startDaemon(dir: string, store = new FakeStore(), options: Partial<RunnerDaemonOptions> = {}) {
  const docker = existsSync(join(dir, 'docker')) ? join(dir, 'docker') : writeLocalDocker(dir);
  const sent: RunnerToControl[] = [];
  const data = new Map<number, Buffer[]>();
  const link = { congested: false };
  const send = (msg: RunnerToControl): void => void sent.push(msg);
  const backend = new FakeBackend();
  const processes = new ProcessManager({
    backend,
    sink: {
      send,
      sendData: (channelId, _stream, payload) => void data.set(channelId, [...(data.get(channelId) ?? []), payload]),
      congested: () => link.congested,
    },
    replayBufferBytes: 1024 * 1024,
    detachedTtlMs: 60_000,
    onClaudeExit: (sessionId) => saver.ended(sessionId),
  });
  const saves = new SaveFiles({ dir: join(dir, 'data', 'saves') });
  saves.init();
  const blobs = new BlobStore({ dir: join(dir, 'data', 'blobs') });
  await blobs.init();
  cleanups.push(() => blobs.stop());
  const ops = new DockerOps({ run: runCommand, docker, helperImage: async () => 'image', saves, blobs, onConversationRestored: (sessionId, commit) => saver.restored(sessionId, commit) });
  const saver = new SessionSaver({ run: runCommand, docker, files: saves, store, hasClaude: (id) => processes.hasClaude(id), repos: ops.repos, send });
  saver.init();
  const daemon = new RunnerDaemon({ store, processes, saver, saves, ops, send, name: 'r', daemonVersion: '1', uploadBytes: () => blobs.bytes(), ...options });

  let ids = 0;
  async function next<T extends RunnerToControl['type']>(type: T, pred: (m: Extract<RunnerToControl, { type: T }>) => boolean = () => true) {
    const find = () => sent.find((m): m is Extract<RunnerToControl, { type: T }> => m.type === type && pred(m as Extract<RunnerToControl, { type: T }>));
    await waitUntil(() => find() !== undefined, 15_000);
    return find()!;
  }
  async function rpc<T = Record<string, unknown>>(method: string, params: unknown): Promise<T> {
    const id = `rpc-${++ids}`;
    daemon.handleMessage({ type: 'rpc', id, method: method as never, params });
    const r = await next('rpc_result', (m) => m.id === id);
    if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.result as T;
  }
  function open(op: ChannelOp, sessionId: string, opArgs: ChannelOpArgs): number {
    const channelId = ++ids;
    daemon.handleMessage({ type: 'open', channelId, sessionId, op, opArgs, args: [], env: {} });
    return channelId;
  }
  const received = (channelId: number): Buffer => Buffer.concat(data.get(channelId) ?? []);
  const exit = (channelId: number) => next('exit', (m) => m.channelId === channelId);
  const stdin = (channelId: number, payload: Buffer): void => daemon.handleBinary(encodeDataFrame(channelId, 0, payload));
  /** Starts Claude for a turn. */
  async function claude(sessionId: string, turn: number, have: string[] = []): Promise<string> {
    const channelId = ++ids;
    daemon.handleMessage({ type: 'open', channelId, sessionId, args: [], env: {}, turn, have });
    return (await next('opened', (m) => m.channelId === channelId)).processId;
  }
  /** Claude ends; resolves with what the runner reports of the turn's save. */
  async function endTurn(processId: string, turn: number) {
    backend.handle(processId).exit(0);
    return next('save', (m) => m.turn === turn);
  }
  async function fetchSave(sessionId: string, save: SaveInfo): Promise<Buffer> {
    const channelId = open('save.fetch', sessionId, { saveId: save.saveId, offset: 0 });
    expect(await exit(channelId)).toMatchObject({ code: 0 });
    return received(channelId);
  }
  return { dir, store, backend, processes, saves, blobs, saver, daemon, sent, link, next, rpc, open, received, exit, stdin, claude, endTurn, fetchSave };
}
type Daemon = Awaited<ReturnType<typeof startDaemon>>;

/** A desktop's repository, its commit in the runner's store, and a session cloned from there with a conversation. */
async function startSession(options: Partial<RunnerDaemonOptions> = {}) {
  const d = await startDaemon(tempDir(), undefined, options);
  const desktop = join(d.dir, 'desktop');
  mkdirSync(desktop);
  git(desktop, 'init', '-q', '-b', 'main');
  writeFileSync(join(desktop, 'a.txt'), 'base\n');
  git(desktop, 'add', '.');
  git(desktop, 'commit', '-q', '-m', 'base');
  const base = git(desktop, 'rev-parse', 'HEAD');
  const mirror = join(d.dir, 'nim-mirrors', `${base}.git`);
  git(d.dir, 'clone', '-q', '--bare', desktop, mirror);
  const ws = join(d.dir, 'ws-s1');
  git(d.dir, 'clone', '-q', mirror, ws);
  git(ws, 'checkout', '-q', '-b', 'runner/s1');
  git(ws, 'config', 'nimbalyst.branch', 'runner/s1');
  const conversation = join(d.dir, 'home-ctr-s1', 'projects', '-workspaces-s1');
  mkdirSync(conversation, { recursive: true });
  await d.rpc('session.create', { sessionId: 's1', setup: { repo: { repoId: base, baseSha: base, branch: 'runner/s1' } } });
  const commit = (name: string, text: string): string => {
    writeFileSync(join(ws, name), text);
    git(ws, 'add', name);
    git(ws, 'commit', '-q', '-m', name);
    return git(ws, 'rev-parse', 'HEAD');
  };
  return { ...d, desktop, mirror, base, ws, conversation, commit };
}

/** Takes a save file apart and fetches its bundles, as the desktop does. */
function unpack(desktop: string, file: Buffer) {
  const line = file.indexOf(0x0a);
  const manifest = JSON.parse(file.subarray(0, line).toString('utf8')) as SaveManifest;
  const at = line + 1;
  expect(file.length).toBe(at + manifest.workspaceBytes + manifest.conversationBytes);
  const store = join(desktop, '..', 'conversations.git');
  if (!existsSync(store)) git(desktop, 'init', '-q', '--bare', store);
  const bundle = join(desktop, '..', 'incoming.bundle');
  if (manifest.workspaceBytes > 0) {
    writeFileSync(bundle, file.subarray(at, at + manifest.workspaceBytes));
    git(desktop, 'fetch', '-q', bundle, '+refs/heads/*:refs/heads/*', '+refs/nimbalyst/*:refs/nimbalyst/*');
  }
  if (manifest.conversationBytes > 0) {
    writeFileSync(bundle, file.subarray(at + manifest.workspaceBytes));
    git(store, 'fetch', '-q', bundle, `+${NEWEST_REF}:${NEWEST_REF}`);
  }
  const show = (what: string) => git(desktop, 'show', `${manifest.checkpointSha}:${what}`);
  const said = (name: string) => git(store, 'show', `${manifest.conversationSha}:-workspaces-s1/${name}`);
  return { manifest, show, said };
}

describe.skipIf(process.platform === 'win32')('saves', () => {
  it.skipIf(process.getuid?.() === 0)('holds the commits, uncommitted files and conversation of a turn, also from a read-only disk, and writes nothing there', async () => {
    const s = await startSession();
    const claude = await s.claude('s1', 1, ['f'.repeat(40)]); // a commit the runner does not have is skipped
    const head = s.commit('b.txt', 'committed\n');
    writeFileSync(join(s.ws, 'a.txt'), 'changed\n');
    writeFileSync(join(s.ws, 'new.txt'), 'untracked\r\n');
    writeFileSync(join(s.conversation, 'c.jsonl'), '{"said":1}\r\n');
    writeFileSync(join(s.conversation, '.gitattributes'), '* text\n');
    const listing = () => [s.ws, join(s.dir, 'home-ctr-s1')].map((dir) => execFileSync('find', [dir, '-printf', '%p %s\n'], { encoding: 'utf8' }));
    for (const dir of [s.ws, join(s.dir, 'home-ctr-s1')]) execFileSync('chmod', ['-R', 'a-w', dir]);
    const before = listing();

    const report = await s.endTurn(claude, 1);
    expect(report.error).toBeUndefined();
    expect(listing()).toEqual(before);

    const file = await s.fetchSave('s1', report.save!);
    expect(sha256(file)).toBe(report.save!.saveId);
    expect(file.length).toBe(report.save!.bytes);
    const { manifest, show, said } = unpack(s.desktop, file);
    expect(manifest).toMatchObject({ version: 1, sessionId: 's1', turn: 1, repoId: s.base, branch: 'runner/s1', branchSha: head });
    expect(git(s.desktop, 'rev-parse', 'refs/heads/runner/s1', 'refs/nimbalyst/checkpoints/s1').split('\n')).toEqual([head, manifest.checkpointSha]);
    expect([show('a.txt'), show('b.txt'), show('new.txt')]).toEqual(['changed', 'committed', 'untracked']);
    // Byte for byte, whatever the attributes in it say.
    expect(git(join(s.dir, 'conversations.git'), 'cat-file', '-s', `${manifest.conversationSha}:-workspaces-s1/c.jsonl`)).toBe('12');
    expect(said('c.jsonl')).toBe('{"said":1}');
    // A rebuilt session is cloned from the runner's own store.
    await waitUntil(() => spawnSync('git', ['-C', s.mirror, 'cat-file', '-e', `${manifest.checkpointSha}^{commit}`]).status === 0, 10_000);
  }, 30_000);

  it('contains the commits that a session made on the runner started at, unless the desktop has them', async () => {
    const s = await startSession();
    const start = s.commit('plan.txt', 'plan\n');
    git(s.ws, 'push', '-q', s.mirror, 'runner/s1');
    const ws = join(s.dir, 'ws-s2');
    git(s.dir, 'clone', '-q', s.mirror, ws);
    git(ws, 'checkout', '-q', '-b', 'runner/s2', start);
    git(ws, 'config', 'nimbalyst.branch', 'runner/s2');
    mkdirSync(join(s.dir, 'home-ctr-s2', 'projects'), { recursive: true });
    s.daemon.hosted.make('s2', { sessionId: 's1', branch: 'runner/s2' });
    await s.rpc('session.create', { sessionId: 's2', setup: { repo: { repoId: s.base, baseSha: start, branch: 'runner/s2' } } });

    const { save } = await s.rpc<{ save: SaveInfo }>('session.save', { sessionId: 's2', turn: 1 });
    const file = await s.fetchSave('s2', save);
    expect(file.toString('latin1')).toContain(`-${s.base}`); // the desktop has that one
    expect(unpack(s.desktop, file).show('plan.txt')).toBe('plan');
  }, 30_000);

  it('contains every turn since the last confirmed save, and leaves out what the desktop then has', async () => {
    const s = await startSession();
    s.commit('one.txt', '1\n');
    writeFileSync(join(s.conversation, 'c.jsonl'), 'turn 1\n');
    const first = (await s.endTurn(await s.claude('s1', 1), 1)).save!;
    const two = s.commit('two.txt', '2\n');
    writeFileSync(join(s.ws, 'loose.txt'), randomBytes(50_000));
    writeFileSync(join(s.conversation, 'c.jsonl'), 'turn 1\nturn 2\n');
    const second = (await s.endTurn(await s.claude('s1', 2), 2)).save!;

    // Never fetched, and replaced: the second one has it all.
    const gone = s.open('save.fetch', 's1', { saveId: first.saveId, offset: 0 });
    expect(await s.exit(gone)).toMatchObject({ code: MISSING_SAVE_EXIT });
    expect(await s.rpc('session.saveCopied', { sessionId: 's1', saveId: first.saveId })).toEqual({ dropped: false });
    const got = unpack(s.desktop, await s.fetchSave('s1', second));
    expect([got.show('one.txt'), got.show('two.txt')]).toEqual(['1', '2']);
    expect(got.manifest.branchSha).toBe(two);

    expect(await s.rpc('session.saveCopied', { sessionId: 's1', saveId: second.saveId })).toEqual({ dropped: true });
    expect(readdirSync(join(s.dir, 'data', 'saves', 's1'))).toEqual(['state.json']);
    writeFileSync(join(s.conversation, 'c.jsonl'), 'turn 1\nturn 2\nturn 3\n');
    const third = (await s.endTurn(await s.claude('s1', 3), 3)).save!;
    const file = await s.fetchSave('s1', third);
    expect(file.length).toBeLessThan(5000); // neither loose.txt again, nor the conversation so far
    const last = unpack(s.desktop, file);
    expect(last.manifest.branchSha).toBe(two);
    expect(last.said('c.jsonl')).toBe('turn 1\nturn 2\nturn 3');
    expect(git(s.desktop, 'cat-file', '-s', `${last.manifest.checkpointSha}:loose.txt`)).toBe('50000');

    // A desktop that lost what it had confirmed gets everything again, in place of the save it cannot use.
    const { save: whole } = await s.rpc('session.save', { sessionId: 's1', turn: 3, full: true }) as { save: SaveInfo };
    expect(whole.saveId).not.toBe(third.saveId);
    const all = await s.fetchSave('s1', whole);
    expect(all.length).toBeGreaterThan(50_000);
    expect(readdirSync(join(s.dir, 'data', 'saves', 's1'))).toHaveLength(2);
  }, 30_000);

  it('writes a complete save when asked for one, also while a normal one is being written', async () => {
    const s = await startSession();
    writeFileSync(join(s.ws, 'loose.txt'), randomBytes(50_000));
    const { save } = await s.endTurn(await s.claude('s1', 1), 1);
    await s.rpc('session.saveCopied', { sessionId: 's1', saveId: save!.saveId });
    const claude = await s.claude('s1', 2);
    s.backend.handle(claude).exit(0);
    await s.next('exit', (m) => m.processId === claude);
    expect(s.saver.isSaving('s1')).toBe(true);
    const { save: whole } = await s.rpc<{ save: SaveInfo }>('session.save', { sessionId: 's1', turn: 2, full: true });
    expect(whole.bytes).toBeGreaterThan(50_000);
  }, 30_000);

  it('leaves no save file behind that its state could not name', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 's1', 'state.json'), { recursive: true }); // cannot be replaced by a file
    const manifest = { turn: 1, workspaceBytes: 0, conversationBytes: 0 } as SaveManifest;
    const nothing = async function* (): AsyncGenerator<Buffer> {};
    await expect(new SaveFiles({ dir }).store('s1', { manifest, bundles: [nothing(), nothing()] })).rejects.toThrow();
    expect(readdirSync(join(dir, 's1')).filter((name) => name.endsWith('.save'))).toEqual([]);
  });

  it('keeps the previous save when a later one fails, says why, and saves when asked again', async () => {
    const s = await startSession();
    const first = (await s.endTurn(await s.claude('s1', 1), 1)).save!;
    renameSync(join(s.ws, '.git'), join(s.dir, 'hidden'));
    const failed = await s.endTurn(await s.claude('s1', 2), 2);
    expect(failed).toMatchObject({ turn: 2, error: expect.stringMatching(/no repository/) });
    expect((await s.daemon.inventory()).sessions[0]).toMatchObject({ sessionId: 's1', save: first, saveError: { turn: 2, message: failed.error } });
    expect((await s.fetchSave('s1', first)).length).toBe(first.bytes);
    // Its disks are now the only place that has turn 2.
    await expect(s.rpc('session.purge', { sessionId: 's1', keepSave: true })).rejects.toMatchObject({ code: 'bad_request' });
    expect(s.store.lifecycle).not.toContain('purge:s1');

    renameSync(join(s.dir, 'hidden'), join(s.ws, '.git'));
    await s.rpc('session.stop', { sessionId: 's1' });
    const { save } = await s.rpc<{ save: SaveInfo }>('session.save', { sessionId: 's1', turn: 2 });
    expect(s.store.lifecycle).toEqual(['stop:s1', 'start:s1']);
    expect(save.turn).toBe(2);
    expect((await s.daemon.inventory()).sessions[0]).toMatchObject({ save });
    expect((await s.daemon.inventory()).sessions[0].saveError).toBeUndefined();
    expect(await s.rpc('session.save', { sessionId: 's1', turn: 2 })).toEqual({ save });
    expect(await s.claude('s1', 3)).toBeTruthy();
    await expect(s.rpc('session.save', { sessionId: 's1', turn: 3 })).rejects.toMatchObject({ code: 'bad_request' });
  }, 30_000);

  it('saves a slimmed session, also after a failed try, and ends the host it started for that', async () => {
    const s = await startSession();
    renameSync(join(s.ws, '.git'), join(s.dir, 'hidden'));
    await s.endTurn(await s.claude('s1', 1), 1);
    await s.rpc('session.stop', { sessionId: 's1' });
    await s.rpc('session.slim', { sessionId: 's1' });
    s.store.lifecycle.length = 0;
    await expect(s.rpc('session.save', { sessionId: 's1', turn: 1 })).rejects.toThrow(/no repository/);
    renameSync(join(s.dir, 'hidden'), join(s.ws, '.git'));
    const [{ save }, again] = await Promise.all([1, 1].map((turn) => s.rpc<{ save: SaveInfo }>('session.save', { sessionId: 's1', turn })));
    expect(save.turn).toBe(1);
    expect(again.save).toEqual(save);
    expect(s.store.lifecycle.filter((step) => step.startsWith('endSaveHost'))).toHaveLength(2); // the failed try, and one for both saves
    expect(s.store.host('s1')).toBeNull();
    // Saved, so it may be freed.
    await s.rpc('session.purge', { sessionId: 's1', keepSave: true });
  }, 30_000);

  it('reports no failure for a turn whose work the running next turn will save', async () => {
    const s = await startSession();
    const first = await s.claude('s1', 1);
    renameSync(join(s.ws, '.git'), join(s.dir, 'hidden'));
    s.backend.handle(first).exit(0);
    await s.next('exit');
    const second = await s.claude('s1', 2);
    await waitUntil(() => !s.saver.isSaving('s1'));
    expect((await s.daemon.inventory()).sessions[0].saveError).toBeUndefined();
    expect(s.sent.some((m) => m.type === 'save')).toBe(false);
    renameSync(join(s.dir, 'hidden'), join(s.ws, '.git'));
    expect((await s.endTurn(second, 2)).save).toBeDefined();
  }, 30_000);

  it('a stop waits for the save of the turn it ends; an eviction leaves the save, a deletion does not', async () => {
    const s = await startSession();
    const claude = await s.claude('s1', 1);
    s.commit('late.txt', 'x\n');
    await s.rpc('session.stop', { sessionId: 's1' });
    expect(s.sent.findIndex((m) => m.type === 'save' && !!m.save)).toBeLessThan(s.sent.findIndex((m) => m.type === 'rpc_result' && m.ok && 'stopped' in (m.result as object)));
    expect(s.sent.some((m) => m.type === 'exit' && m.processId === claude)).toBe(true);
    const { save } = await s.next('save');

    await s.rpc('session.purge', { sessionId: 's1', keepSave: true });
    expect((await s.daemon.inventory()).sessions).toEqual([{ sessionId: 's1', hostState: 'absent', bytes: { ws: 0, home: 0, docker: 0 }, processes: 0, save }]);
    expect((await s.daemon.inventory()).system).toMatchObject({ saves: save!.bytes });
    expect(unpack(s.desktop, await s.fetchSave('s1', save!)).show('late.txt')).toBe('x');
    // Nothing is left of an evicted session once the desktop has its save.
    await s.rpc('session.saveCopied', { sessionId: 's1', saveId: save!.saveId });
    expect(readdirSync(join(s.dir, 'data', 'saves'))).toEqual([]);

    await s.rpc('session.create', { sessionId: 's1', setup: { repo: { repoId: s.base, baseSha: s.base, branch: 'runner/s1' } } });
    await s.claude('s1', 2);
    const saves = s.sent.filter((m) => m.type === 'save').length;
    await s.rpc('session.purge', { sessionId: 's1' });
    expect(s.sent.filter((m) => m.type === 'save')).toHaveLength(saves);
    expect(readdirSync(join(s.dir, 'data', 'saves'))).toEqual([]);
  }, 30_000);

  it('a restarted daemon knows that the turn it was running is not saved, and never drops files it cannot place', async () => {
    const s = await startSession();
    const first = (await s.endTurn(await s.claude('s1', 1), 1)).save!;
    await s.claude('s1', 2);
    const files = join(s.dir, 'data', 'saves', 's1');
    writeFileSync(join(files, 'tmp-half'), 'x');

    const restarted = await startDaemon(s.dir, s.store);
    expect(readdirSync(files).sort()).toEqual([`${first.saveId}.save`, 'state.json']);
    expect((await restarted.daemon.inventory()).sessions[0]).toMatchObject({ save: first, saveError: { turn: 2, message: expect.stringMatching(/restarted/) } });
    expect((await restarted.rpc<{ save: SaveInfo }>('session.save', { sessionId: 's1', turn: 2 })).save.turn).toBe(2);

    const [save] = readdirSync(files).filter((name) => name.endsWith('.save'));
    writeFileSync(join(files, 'state.json'), '{"turn":');
    await startDaemon(s.dir, s.store);
    await startDaemon(s.dir, s.store);
    expect(readdirSync(files)).toContain(save);
  }, 30_000);

  it('a VM that dies during a turn ends its process and leaves the turn unsaved, with the reason', async () => {
    const s = await startSession();
    const claude = await s.claude('s1', 1);
    s.store.records.get('s1')!.state = 'stopped';
    // `docker exec` never returns.
    expect((await s.daemon.inventory()).sessions[0]).toMatchObject({ hostState: 'stopped', processes: 0 });
    expect(await s.next('exit')).toMatchObject({ processId: claude, code: null, signal: 'SIGKILL' });
    expect(await s.next('save')).toMatchObject({ turn: 1, error: expect.stringMatching(/VM stopped/) });
    expect(s.daemon.hello()).toMatchObject({ processes: [] });
  }, 30_000);

  it('sends the rest of a save after the connection dropped halfway', async () => {
    const s = await startSession();
    writeFileSync(join(s.ws, 'big.bin'), randomBytes(600_000));
    const save = (await s.endTurn(await s.claude('s1', 1), 1)).save!;
    s.link.congested = true; // the reader waits after its first piece
    const dropped = s.open('save.fetch', 's1', { saveId: save.saveId, offset: 0 });
    await waitUntil(() => s.received(dropped).length > 0);
    s.daemon.handleDisconnect();
    await s.next('exit', (m) => m.signal === 'SIGKILL');
    s.link.congested = false;
    const first = s.received(dropped);
    expect(first.length).toBeLessThan(save.bytes);

    const rest = s.open('save.fetch', 's1', { saveId: save.saveId, offset: first.length });
    expect(await s.exit(rest)).toMatchObject({ code: 0 });
    expect(sha256(Buffer.concat([first, s.received(rest)]))).toBe(save.saveId);
    s.open('save.fetch', 's1', { saveId: save.saveId, offset: save.bytes + 1 });
    expect(await s.next('open_failed')).toMatchObject({ error: { code: 'bad_request' } });
  }, 30_000);

  it('restores a conversation from an upload, and leaves it out of the next save', async () => {
    const s = await startSession();
    writeFileSync(join(s.conversation, 'c.jsonl'), `${randomBytes(20_000).toString('hex')}\n`);
    const save = (await s.endTurn(await s.claude('s1', 1), 1)).save!;
    const file = await s.fetchSave('s1', save);
    const { manifest } = unpack(s.desktop, file);
    const bundle = file.subarray(file.length - manifest.conversationBytes);

    // The session is made again: nothing of its session host is left.
    for (const dir of ['home-ctr-s1', 'host-ctr-s1', 'data/saves/s1']) rmSync(join(s.dir, dir), { recursive: true });
    const again = await startDaemon(s.dir, s.store);
    await again.rpc('session.create', { sessionId: 's1', setup: { repo: { repoId: s.base, baseSha: s.base, branch: 'runner/s1' } } });
    const put = again.open('blob.put', 's1', { blobId: sha256(bundle), offset: 0, size: bundle.length });
    again.stdin(put, bundle);
    expect(await again.exit(put)).toMatchObject({ code: 0 });
    const restore = again.open('conversation.restore', 's1', { blobId: sha256(bundle), commit: manifest.conversationSha });
    expect(await again.exit(restore)).toMatchObject({ code: 0 });
    expect(readFileSync(join(s.conversation, 'c.jsonl')).length).toBe(40_001);
    expect(await again.rpc('blob.have', { blobId: sha256(bundle) })).toEqual({ bytes: 0 });
    const next = unpack(s.desktop, await again.fetchSave('s1', (await again.endTurn(await again.claude('s1', 2), 2)).save!));
    expect(next.manifest).toMatchObject({ conversationSha: manifest.conversationSha, conversationBytes: 0 });
  }, 30_000);
});

describe.skipIf(process.platform === 'win32')('uploads', () => {
  const put = (d: Daemon, blobId: string, offset: number, size: number) => d.open('blob.put', 's1', { blobId, offset, size });

  it('goes on where a dropped upload stopped, also after a daemon restart, and git.push takes the file from there', async () => {
    const dir = tempDir();
    const d = await startDaemon(dir);
    const repo = join(dir, 'desktop');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'big.bin'), randomBytes(300_000));
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    git(repo, 'bundle', 'create', '-q', join(dir, 'up.bundle'), 'main');
    const root = git(repo, 'rev-parse', 'HEAD');
    const file = readFileSync(join(dir, 'up.bundle'));
    const blobId = sha256(file);

    const first = put(d, blobId, 0, file.length);
    d.stdin(first, file.subarray(0, 100_000));
    d.daemon.handleDisconnect();
    await d.next('exit');
    expect(await d.rpc('blob.have', { blobId })).toEqual({ bytes: 100_000 });
    d.open('git.push', 's1', { repoId: root, blobId });
    expect(await d.next('open_failed')).toMatchObject({ error: { code: 'not_found' } });

    const restarted = await startDaemon(dir);
    expect(await restarted.rpc('blob.have', { blobId })).toEqual({ bytes: 100_000 });
    const second = put(restarted, blobId, 100_000, file.length);
    restarted.stdin(second, file.subarray(100_000));
    expect(await restarted.exit(second)).toMatchObject({ code: 0 });
    const push = restarted.open('git.push', 's1', { repoId: root, blobId });
    expect(await restarted.exit(push)).toMatchObject({ code: 0 });
    expect(git(join(dir, 'nim-mirrors', `${root}.git`), 'rev-parse', 'main')).toBe(root);
    expect(await restarted.rpc('blob.have', { blobId })).toEqual({ bytes: 0 });
  }, 30_000);

  it('two channels that send the same file, or a wrong one, never leave a broken file', async () => {
    const d = await startDaemon(tempDir());
    const file = randomBytes(90_000);
    const blobId = sha256(file);
    const a = put(d, blobId, 0, file.length);
    d.stdin(a, file.subarray(0, 40_000));
    await waitUntil(() => d.blobs !== undefined && existsSync(join(d.dir, 'data', 'blobs', `${blobId}.part`)) && statSync(join(d.dir, 'data', 'blobs', `${blobId}.part`)).size === 40_000);
    const b = put(d, blobId, 10_000, file.length);
    d.stdin(b, file.subarray(10_000, 70_000));
    d.stdin(a, file.subarray(40_000, 60_000));
    d.stdin(b, file.subarray(70_000));
    d.stdin(a, file.subarray(60_000));
    expect((await d.exit(a)).code).toBe(0);
    expect((await d.exit(b)).code, d.received(b).toString()).toBe(0);
    expect(sha256(readFileSync(join(d.dir, 'data', 'blobs', blobId)))).toBe(blobId);

    const wrong = put(d, 'ab'.repeat(32), 0, 10);
    d.stdin(wrong, Buffer.alloc(10));
    expect(await d.exit(wrong)).toMatchObject({ code: BAD_BLOB_EXIT });
    expect(await d.rpc('blob.have', { blobId: 'ab'.repeat(32) })).toEqual({ bytes: 0 });
    await expect(d.rpc('blob.have', { blobId: '../saves/s1/state.json' })).rejects.toMatchObject({ code: 'bad_request' });
  }, 30_000);

  it('removes only files nothing has written to for a day', async () => {
    const dir = tempDir();
    const blobs = new BlobStore({ dir });
    const [old, recent] = ['1'.repeat(64), '2'.repeat(64)];
    for (const name of [old, `${recent}.part`]) writeFileSync(join(dir, name), 'x');
    const yesterday = Date.now() / 1000 - 25 * 3600;
    utimesSync(join(dir, old), yesterday, yesterday);
    await blobs.sweep();
    expect(readdirSync(dir)).toEqual([`${recent}.part`]);
  });
});

describe('an almost full session storage', () => {
  async function watched() {
    const store = new FakeStore();
    for (const sessionId of ['s1', 's2']) await store.create({ sessionId });
    const events: string[] = [];
    const space = { total: 60e9, free: 10e9 };
    const saving = new Set<string>();
    const make = () => new SpaceWatch({ store, space: async () => space, skip: (id) => saving.has(id), send: (m) => m.type === 'event' && events.push(m.kind), report: () => events.push('inventory') });
    return { store, events, space, saving, make, watch: make() };
  }

  it('pauses the running sessions but not one being saved, and resumes them only once there is clearly space', async () => {
    const w = await watched();
    await w.watch.tick();
    expect(w.store.lifecycle).toEqual([]);
    w.space.free = 1.9e9;
    w.saving.add('s2');
    await w.watch.tick();
    expect(w.store.paused()).toEqual(['s1']);
    expect(w.watch.paused).toBe(true);
    expect(w.events).toEqual(['storage.paused', 'inventory']);
    w.saving.clear(); // saved: it waits like the others
    w.space.free = 5e9;
    await w.watch.tick();
    expect(w.store.paused()).toEqual(['s1', 's2']);
    w.space.free = 6.1e9;
    await w.watch.tick();
    expect(w.store.paused()).toEqual([]);
    expect(w.watch.paused).toBe(false);
    expect(w.events).toEqual(['storage.paused', 'inventory', 'storage.resumed', 'inventory']);
  });

  it('reports the pause once it worked, and tries again to resume a session that stayed paused', async () => {
    const w = await watched();
    const { pauseRunning, resumePaused } = w.store;
    w.space.free = 1e9;
    w.store.pauseRunning = async () => { throw new Error('docker ps failed'); };
    await w.watch.tick();
    expect(w.events).toEqual([]);
    w.store.pauseRunning = pauseRunning;
    await w.watch.tick();
    expect(w.events).toEqual(['storage.paused', 'inventory']);

    w.space.free = 20e9;
    w.store.resumePaused = async () => void (w.store.records.get('s1')!.paused = false);
    await w.watch.tick();
    expect(w.store.paused()).toEqual(['s2']);
    w.store.resumePaused = resumePaused;
    await w.watch.tick();
    expect(w.store.paused()).toEqual([]);
    expect(w.events.filter((kind) => kind === 'storage.resumed')).toHaveLength(1);
  });

  it('a restarted daemon resumes what the last one paused', async () => {
    const w = await watched();
    w.space.free = 1e9;
    await w.watch.tick();
    w.space.free = 20e9;
    const restarted = w.make();
    restarted.start();
    cleanups.push(() => restarted.stop());
    await waitUntil(() => w.store.paused().length === 0);
    await waitUntil(() => w.events.at(-1) === 'inventory' && w.events.includes('storage.resumed'));
  });

  it('a paused session is alive: a client may reattach, a new turn is refused with the reason, and a stop resumes it first', async () => {
    const s = await startSession();
    const claude = await s.claude('s1', 1);
    s.store.records.get('s1')!.paused = true;
    expect((await s.daemon.inventory()).sessions[0]).toMatchObject({ hostState: 'running', processes: 1 });
    s.daemon.handleMessage({ type: 'open', channelId: 90, sessionId: 's1', args: [], env: {}, attachProcessId: claude });
    await s.next('opened', (m) => m.channelId === 90);
    s.daemon.handleMessage({ type: 'open', channelId: 91, sessionId: 's1', args: [], env: {}, turn: 2 });
    expect(await s.next('open_failed')).toMatchObject({ channelId: 91, error: { code: 'runner_full' } });
    await s.rpc('session.stop', { sessionId: 's1' });
    expect(s.store.lifecycle).toEqual(['start:s1', 'stop:s1']);
    expect((await s.next('save')).save).toBeDefined();
  }, 30_000);

  it('restarts the VM of a session whose disk went read-only once there is space and nothing runs in it', async () => {
    const store = new FakeStore();
    await store.create({ sessionId: 's1' });
    const sent: RunnerToControl[] = [];
    const now = { readOnly: true, space: false, idle: true };
    const repair = new DiskRepair({
      // The disk with the Claude files is one of those looked at.
      run: async (_cmd, args) => ({ code: 0, stdout: now.readOnly && args.includes('/nim/claude-home') ? '/nim/claude-home\n' : '', stderr: '' }),
      store: { host: (id) => store.host(id), restart: async (id) => (now.readOnly = false, store.restart(id)) },
      hasSpace: () => now.space, isIdle: () => now.idle, send: (m) => void sent.push(m),
    });
    await repair.check('s1');
    now.space = true;
    now.idle = false;
    await repair.repairWaiting();
    expect(store.lifecycle).toEqual([]);
    now.idle = true;
    await repair.repairWaiting();
    await repair.repairWaiting();
    expect(store.lifecycle).toEqual(['restart:s1']);
    expect(sent).toEqual([{ type: 'event', sessionId: 's1', kind: 'session.repaired' }]);

    // Still read-only afterwards: reported, and not tried in circles.
    const stuck = new DiskRepair({ run: async () => ({ code: 0, stdout: '/workspaces\n', stderr: '' }), store, hasSpace: () => true, isIdle: () => true, send: (m) => void sent.push(m) });
    await stuck.check('s1');
    await stuck.repairWaiting();
    expect(sent.slice(1)).toEqual([{ type: 'event', sessionId: 's1', kind: 'session.repair_failed', detail: { error: expect.stringMatching(/still read-only/) } }]);

    // Its VM stopped before the restart: nothing was repaired, so nothing is reported.
    const gone = new DiskRepair({ run: async () => ({ code: 0, stdout: '/workspaces\n', stderr: '' }), store: { host: (id) => store.host(id), restart: async () => false }, hasSpace: () => true, isIdle: () => true, send: (m) => void sent.push(m) });
    await gone.check('s1');
    expect(sent).toHaveLength(2);
  });
});

describe.skipIf(process.platform === 'win32')('a clean stop of the daemon', () => {
  const inventories = (d: Pick<Daemon, 'sent'>) => d.sent.filter((m) => m.type === 'inventory');

  it('names the turns it cuts off before it ends them, saves them, and remembers them until the next turn', async () => {
    const s = await startSession();
    for (const sessionId of ['s2', 's3']) await s.rpc('session.create', { sessionId });
    const claude = await s.claude('s1', 4);
    // The desktop has ended the turn of s2, and killed the one of s3.
    const { channelId } = await s.next('opened', (m) => m.processId === claude);
    await s.claude('s2', 1);
    s.daemon.handleMessage({ type: 'eof', channelId: channelId + 1 });
    s.backend.ignoreTerm = true;
    await s.rpc('process.kill', { processId: await s.claude('s3', 1) });
    s.backend.ignoreTerm = false;
    s.commit('late.txt', 'x\n');

    await s.daemon.stop();
    const [told] = inventories(s);
    expect(told).toMatchObject({ restarting: true, sessions: [{ sessionId: 's1', processes: 1, interruptedTurn: 4 }, { sessionId: 's2' }, { sessionId: 's3' }] });
    expect(told.sessions.map((x) => x.interruptedTurn)).toEqual([4, undefined, undefined]);
    expect(s.sent.indexOf(told)).toBeLessThan(s.sent.findIndex((m) => m.type === 'exit'));
    expect(s.processes.running).toBe(0);
    const { save } = await s.next('save', (m) => m.sessionId === 's1');
    expect(unpack(s.desktop, await startDaemon(s.dir, s.store).then((d) => d.fetchSave('s1', save!))).show('late.txt')).toBe('x');
    // Whatever is reported until the exit says so too, and the VMs stay up.
    expect(await s.daemon.inventory()).toMatchObject({ restarting: true });
    expect(s.store.lifecycle).toEqual([]);

    const restarted = await startDaemon(s.dir, s.store);
    const after = await restarted.daemon.inventory();
    expect(after.sessions[0]).toMatchObject({ sessionId: 's1', save, interruptedTurn: 4 });
    expect(after.restarting).toBeUndefined();
    await restarted.rpc('session.purge', { sessionId: 's1', keepSave: true });
    expect((await restarted.daemon.inventory()).sessions.at(-1)).toMatchObject({ sessionId: 's1', hostState: 'absent', save, interruptedTurn: 4 });
    await restarted.rpc('session.create', { sessionId: 's1' });
    await restarted.claude('s1', 5);
    expect((await restarted.daemon.inventory()).sessions[0].interruptedTurn).toBeUndefined();
  }, 30_000);

  it('takes no new work meanwhile, but a client may reattach', async () => {
    const s = await startSession();
    const claude = await s.claude('s1', 1);
    s.backend.ignoreTerm = true;
    const stopped = s.daemon.stop();
    s.daemon.handleMessage({ type: 'open', channelId: 90, sessionId: 's1', args: [], env: {}, turn: 2 });
    expect(await s.next('open_failed', (m) => m.channelId === 90)).toMatchObject({ error: { code: 'restarting', message: 'the runner is restarting; try again in a moment' } });
    s.daemon.handleMessage({ type: 'open', channelId: 91, sessionId: 's1', op: 'save.fetch', opArgs: { saveId: '0'.repeat(64), offset: 0 }, args: [], env: {} });
    expect(await s.next('open_failed', (m) => m.channelId === 91)).toMatchObject({ error: { code: 'restarting' } });
    for (const method of ['session.create', 'session.save', 'session.stop', 'session.purge', 'base.snapshot']) {
      await expect(s.rpc(method, { sessionId: 's1', turn: 1, baseId: 'b' }), method).rejects.toMatchObject({ code: 'restarting' });
    }
    expect(await s.rpc('session.get', { sessionId: 's1' })).toMatchObject({ sessionId: 's1' });
    s.daemon.handleMessage({ type: 'open', channelId: 92, sessionId: 's1', args: [], env: {}, attachProcessId: claude });
    await s.next('opened', (m) => m.channelId === 92);
    s.backend.handle(claude).exit(0);
    await stopped;
    expect(await s.exit(92)).toMatchObject({ processId: claude });
  }, 30_000);

  it('resumes a session that is paused for lack of space, and keeps it running until its turn is saved', async () => {
    const s = await startSession();
    await s.claude('s1', 1);
    const watch = new SpaceWatch({ store: s.store, space: async () => ({ total: 60e9, free: 1e9 }), skip: (id) => s.daemon.mustRun(id), send: () => {}, report: () => {} });
    await watch.tick();
    expect(s.store.paused()).toEqual(['s1']);
    let done = false;
    const stopped = s.daemon.stop().then(() => { done = true; });
    while (!done) {
      await watch.tick();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await stopped;
    expect((await s.next('save')).save).toBeDefined();
    expect(s.store.lifecycle.slice(0, 2)).toEqual(['pause:s1', 'start:s1']);
  }, 30_000);

  it('is over at once when nothing runs, and waits neither for an inventory nor for a save for ever', async () => {
    const idle = await startDaemon(tempDir());
    await idle.daemon.stop();
    expect(idle.sent).toEqual([expect.objectContaining({ type: 'inventory', restarting: true, sessions: [] })]);

    const s = await startSession({ stopReportMs: 20, stopEndMs: 50 });
    await s.claude('s1', 1);
    s.store.inventory = () => new Promise(() => {});
    s.saver.settled = () => new Promise(() => {});
    await s.daemon.stop();
    expect(inventories(s)).toEqual([]);
    await waitUntil(() => !s.saver.isSaving('s1'), 15_000);
  }, 30_000);

  it('a turn whose save did not finish in time is reported as unsaved and as cut off', async () => {
    const s = await startSession();
    await s.claude('s1', 1);
    s.saver.interrupted('s1');
    const restarted = await startDaemon(s.dir, s.store);
    expect((await restarted.daemon.inventory()).sessions[0]).toMatchObject({ interruptedTurn: 1, saveError: { turn: 1 } });
  }, 30_000);
});

describe.skipIf(spawnSync('sh', ['-c', 'command -v mkfs.ext4 blkid e2fsck']).status !== 0)('the session host\'s disks', () => {
  /** mount_disk from the entrypoint, on images in a folder, up to the mount itself. */
  function mountDisk(dir: string) {
    const script = readFileSync(new URL('../../../docker/session-host-entrypoint.sh', import.meta.url), 'utf8');
    const fn = script.slice(script.indexOf('mount_disk() {'), script.indexOf('mount_disk docker.img')).replace('/nim/disks', dir);
    return spawnSync('sh', ['-c', `set -eu\nmount() { echo "mount $*"; }\n${fn}\nmount_disk ws.img "${dir}/mnt"`], { encoding: 'utf8' });
  }

  it('formats an empty image with a small journal, keeps a formatted one, and never formats one that holds data', () => {
    const dir = tempDir();
    const img = join(dir, 'ws.img');
    writeFileSync(img, '');
    truncateSync(img, 4 * 1024 ** 3);
    expect(mountDisk(dir)).toMatchObject({ status: 0, stdout: expect.stringContaining('formatting') });
    const header = execFileSync('dumpe2fs', ['-h', img], { encoding: 'utf8', stdio: 'pipe' });
    expect(header).toMatch(/(Total journal size|Journal size):\s+64M/);
    const uuid = /UUID:\s+(\S+)/.exec(header)![1];
    expect(mountDisk(dir).stdout).toContain('mount -o loop,discard');
    expect(execFileSync('dumpe2fs', ['-h', img], { encoding: 'utf8', stdio: 'pipe' })).toContain(uuid);

    writeFileSync(img, Buffer.alloc(8192, 'data'));
    expect(mountDisk(dir)).toMatchObject({ status: 1, stderr: expect.stringMatching(/left as it is/) });
    expect(readFileSync(img).equals(Buffer.alloc(8192, 'data'))).toBe(true);
  });

  it('are three, except where Docker mounted a volume with the Claude files; a missing one stops the start; all are unmounted at the end', () => {
    const script = readFileSync(new URL('../../../docker/session-host-entrypoint.sh', import.meta.url), 'utf8');
    const mountAll = script.slice(script.indexOf('mount_disk() {'), script.indexOf('set -- dockerd'));
    const unmountAll = script.split('\n').find((line) => line.includes('umount'))!;
    const start = (images: string[], mounts: string) => {
      const dir = tempDir();
      for (const image of images) {
        writeFileSync(join(dir, image), '');
        truncateSync(join(dir, image), 2 * 1024 ** 3);
      }
      writeFileSync(join(dir, 'mounts'), mounts);
      const local = mountAll.replaceAll('/nim/disks', dir).replaceAll('/proc/mounts', join(dir, 'mounts'));
      return spawnSync('sh', ['-c', `set -eu\nmkdir() { :; }\nmount() { echo "mount \${3##*/} $4"; }\numount() { echo "umount $1"; }\n${local}\n${unmountAll}`], { encoding: 'utf8' });
    };
    const steps = (r: { stdout: string }) => r.stdout.split('\n').filter((line) => /^u?mount /.test(line));
    const root = 'overlay / overlay rw 0 0\n';

    expect(steps(start(['docker.img', 'ws.img', 'home.img'], root))).toEqual([
      'mount docker.img /var/lib/docker', 'mount ws.img /workspaces', 'mount home.img /nim/claude-home',
      'umount /nim/claude-home', 'umount /workspaces', 'umount /var/lib/docker',
    ]);
    expect(start(['docker.img', 'ws.img'], root)).toMatchObject({ status: 1, stderr: expect.stringMatching(/home\.img is missing/) });
    const volume = start(['docker.img', 'ws.img'], `${root}/dev/sda2 /nim/claude-home ext4 rw,relatime 0 0\n`);
    expect(volume.status).toBe(0);
    expect(steps(volume)).toEqual(['mount docker.img /var/lib/docker', 'mount ws.img /workspaces', 'umount /workspaces', 'umount /var/lib/docker']);
  });
});

describe.skipIf(process.platform !== 'linux')('install-runner.sh --store-size', () => {
  const GIB = 1024 ** 3;
  const script = readFileSync(new URL('../../../installer/install-runner.sh', import.meta.url), 'utf8');
  const functions = ['log', 'die'].map((name) => script.split('\n').find((line) => line.startsWith(`${name}() {`))).join('\n')
    + script.slice(script.indexOf('\ngrow_store() {'), script.indexOf('\n}\n', script.indexOf('\ngrow_store() {')) + 3);

  /** grow_store on a sparse image that is said to be mounted, to take `allocated` bytes and to have `free` bytes around it. */
  function grow(size: string, { from = 56, allocated = 56 * GIB, free = 47.7e9, onDevice = false } = {}) {
    const dir = tempDir();
    const image = join(dir, 'store.img');
    writeFileSync(image, '');
    truncateSync(image, from * GIB);
    const r = spawnSync('bash', ['-c', `set -euo pipefail
      findmnt() { echo /dev/loop7; }
      losetup() { case "$1" in -c) echo "losetup $*" ;; *) echo "${onDevice ? '' : image}" ;; esac; }
      xfs_growfs() { echo "xfs_growfs $*" >&2; }
      df() { printf 'Avail\\n%s\\n' ${free}; }
      stat() { case "$*" in *%b*) echo "${allocated} * 1" ;; *) command stat "$@" ;; esac; }
      STORE_DIR=/store STORE_IMAGE="${image}" STORE_SIZE="${size}"
      ${functions}
      grow_store`], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr, gib: statSync(image).size / GIB };
  }
  const resized = (r: { out: string }) => r.out.includes('losetup -c /dev/loop7') && r.out.includes('xfs_growfs /store');

  it('refuses a size that could leave the disk less than 15G, and says which one fits', () => {
    const refused = grow('90G');
    expect(refused).toMatchObject({ status: 1, gib: 56 });
    expect(refused.out).toContain('a disk store of 90G could fill the disk it is on: the image takes 56G now and could take 34G more, the disk has 44G free, and 15G of that must stay free; the largest size that fits is 85G');
    expect(resized(refused)).toBe(false);
    expect(grow('86G').status).toBe(1);
    expect(grow('60G', { free: 10 * GIB }).out).toContain('no larger size fits on this disk');
    // What the sparse image does not take yet counts too.
    expect(grow('85G', { allocated: 20 * GIB }).status).toBe(1);
  });

  it('enlarges the image, its loop device and its file system, and completes an interrupted run', () => {
    const grown = grow('85G');
    expect(grown).toMatchObject({ status: 0, gib: 85 });
    expect(resized(grown)).toBe(true);
    const again = grow('85G', { from: 85 });
    expect(again).toMatchObject({ status: 0, gib: 85 });
    expect(resized(again)).toBe(true);
  });

  it('never shrinks, takes no relative size, and leaves a store on its own device alone', () => {
    expect(grow('40G')).toMatchObject({ status: 0, gib: 56, out: expect.stringContaining('stays at 56G') });
    for (const size of ['+10G', '-10G', 'big']) expect(grow(size)).toMatchObject({ status: 1, gib: 56 });
    const device = grow('60G', { onDevice: true });
    expect(device).toMatchObject({ status: 0, gib: 56, out: expect.stringContaining('--store-size has no effect') });
    expect(resized(device)).toBe(false);
  });

  it('is what resizes: a run without it leaves a mounted store as it is', () => {
    const install = script.slice(script.indexOf('\ninstall_store() {'), script.indexOf('\n}\n', script.indexOf('\ninstall_store() {')) + 3);
    const run = (size: string, upgrade: number) => spawnSync('bash', ['-c', `set -euo pipefail
      mountpoint() { :; }; systemd-escape() { echo store.mount; }; log() { :; }; grow_store() { echo grown; }
      STORE_DIR="${tempDir()}" STORE_DEVICE="" UPGRADE=${upgrade} STORE_SIZE="${size}"
      ${install}
      install_store`], { encoding: 'utf8' });
    expect(run('90G', 0)).toMatchObject({ status: 0, stdout: 'grown\n' });
    expect(run('', 0)).toMatchObject({ status: 0, stdout: '' });
    expect(run('90G', 1)).toMatchObject({ status: 0, stdout: '' });
  });
});

describe('a prebuild with the Claude config', () => {
  /** A desktop's config store on the runner, and an `npm` that logs its installs and fails where it finds `fail-me`. */
  async function configured() {
    const d = await startDaemon(tempDir());
    const calls = join(d.dir, 'npm.log');
    writeFileSync(join(d.dir, 'npm'), `#!/bin/sh\necho "\${PWD##*/}" >> "${calls}"\n[ ! -f fail-me ] || { echo "npm error" >&2; exit 1; }\nmkdir -p node_modules/dep\n`, { mode: 0o755 });
    const desktop = join(d.dir, 'desktop-config');
    git(d.dir, 'init', '-q', '-b', 'main', desktop);
    const store = join(d.dir, 'nim-config', 'desk.git');
    git(d.dir, 'init', '-q', '--bare', store);
    /** Commits these files, replacing all others, and sends them to the runner. */
    const send = (files: Record<string, string>): string => {
      for (const name of ['config', 'memory']) rmSync(join(desktop, name), { recursive: true, force: true });
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(desktop, path, '..'), { recursive: true });
        writeFileSync(join(desktop, path), text);
      }
      git(desktop, 'add', '-A');
      git(desktop, 'commit', '-q', '-m', 'config');
      git(store, 'fetch', '-q', desktop, `+HEAD:${NEWEST_REF}`);
      return git(desktop, 'rev-parse', 'HEAD');
    };
    const home = (sessionId: string) => join(d.dir, `home-ctr-${sessionId}`);
    const apply = async (sessionId: string, commit: string) => {
      const channelId = d.open('config.apply', sessionId, { storeId: 'desk', commit });
      expect(await d.exit(channelId)).toMatchObject({ code: 0 });
      const report = JSON.parse(d.received(channelId).toString('utf8').trim().split('\n').at(-1)!);
      return Object.fromEntries(report.skillDeps.installs.map((i: { dir: string; state: string }) => [i.dir, i.state]));
    };
    const installs = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
    return { ...d, store, send, home, apply, installs };
  }
  const v1 = {
    'config/CLAUDE.md': 'one\n',
    'config/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'no-such-program' }, { type: 'command', command: 'true' }] }] } }),
    'config/skills/good/package-lock.json': '{"v":1}\n',
    'config/skills/kept/package-lock.json': '{"v":1}\n',
    'config/skills/broken/package-lock.json': '{"v":1}\n',
    'config/skills/broken/fail-me': '',
    'memory/project/MEMORY.md': 'of one project\n',
  };

  it('gives its clones the installed skill dependencies and nothing of a session; a clone\'s own config still replaces it', async () => {
    const c = await configured();
    const first = c.send(v1);
    const created = await c.rpc('session.create', { sessionId: 'pb-b1', config: { storeId: 'desk', commit: first } });
    expect(created).toMatchObject({ state: 'running', timings: { claude_config: expect.any(Number) } });
    expect(c.installs().sort()).toEqual(['broken', 'good', 'kept']);
    expect(readdirSync(c.home('pb-b1')).sort()).toEqual(['CLAUDE.md', 'settings.json', 'skills']);
    // The hook that cannot start there is out.
    expect(JSON.parse(readFileSync(join(c.home('pb-b1'), 'settings.json'), 'utf8'))).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } });

    // Cloned from the base: the same config finds its installs there, and tries the failed one again.
    cpSync(c.home('pb-b1'), c.home('s1'), { recursive: true });
    await c.rpc('session.create', { sessionId: 's1' });
    expect(await c.apply('s1', first)).toEqual({ 'skills/broken': 'failed', 'skills/good': 'kept', 'skills/kept': 'kept' });
    expect(c.installs()).toHaveLength(4);

    // A newer config: what it changed is replaced, what it dropped is gone, the rest is kept.
    const second = c.send({ 'config/CLAUDE.md': 'two\n', 'config/skills/good/package-lock.json': '{"v":2}\n', 'config/skills/kept/package-lock.json': '{"v":1}\n' });
    expect(await c.apply('s1', second)).toEqual({ 'skills/good': 'installed', 'skills/kept': 'kept' });
    expect(readFileSync(join(c.home('s1'), 'CLAUDE.md'), 'utf8')).toBe('two\n');
    expect(readdirSync(join(c.home('s1'), 'skills')).sort()).toEqual(['good', 'kept']);

    // The store keeps only the newest config, which a prebuild named an older one gets.
    expect(() => git(c.store, 'cat-file', '-e', `${first}^{tree}`)).toThrow();
    await c.rpc('session.create', { sessionId: 'pb-b2', config: { storeId: 'desk', commit: first } });
    expect(readFileSync(join(c.home('pb-b2'), 'CLAUDE.md'), 'utf8')).toBe('two\n');
  }, 60_000);

  it('is made without it when the runner does not have the config, or cannot copy it', async () => {
    const c = await configured();
    const commit = c.send(v1);
    expect(await c.rpc('session.create', { sessionId: 'pb-b1', config: { storeId: 'other', commit } })).toMatchObject({ state: 'running' });
    writeFileSync(join(c.dir, 'chown'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(await c.rpc('session.create', { sessionId: 'pb-b2', config: { storeId: 'desk', commit } })).toMatchObject({ state: 'running' });
    for (const id of ['pb-b1', 'pb-b2']) expect(readdirSync(c.home(id))).toEqual([]);
    expect(c.installs()).toEqual([]);
  }, 60_000);
});

describe('session.usage', () => {
  it('sums the well-known heavy folders by name, takes them out of the folders around them, and lists Docker and Claude files', () => {
    const du = (rows: [number, string][]) => rows.map(([kib, path]) => `${kib}\t${path}`);
    const folders = parseUsage([
      '# home', ...du([[900, './skills'], [901, '.']]),
      '# docker', JSON.stringify({ Images: [{ Repository: 'node', Tag: '24', UniqueSize: '2MB' }], Volumes: [{ Name: 'db', Size: '1MB' }], BuildCache: [] }),
      '# heavy', ...du([[500, './a/node_modules'], [700, './b/x/node_modules'], [50, './a/bin']]),
      '# ws', ...du([[600, './a'], [700, './b'], [1300, '.']]),
    ].join('\n'));
    expect(folders).toEqual([
      { part: 'docker', path: 'image node:24', bytes: 2_000_000 },
      { part: 'ws', path: 'node_modules', bytes: 1200 * 1024 },
      { part: 'docker', path: 'volume db', bytes: 1_000_000 },
      { part: 'home', path: 'skills', bytes: 900 * 1024 },
      { part: 'ws', path: 'bin', bytes: 50 * 1024 },
      { part: 'ws', path: 'a', bytes: 50 * 1024 },
    ]);
  });
});
