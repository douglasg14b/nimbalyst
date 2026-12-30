// @vitest-environment node
/**
 * The desktop's side of runner sessions that the turn host drives, against the real
 * control server, daemon and host with a scripted Claude (packages/runner-host). The app
 * around it is a small one: a real database, a prompt queue in memory, and a screen that
 * writes down what it is told.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlClient } from '@nimbalyst/runner/client';
import type { AskAnswer, Wakeup } from '@nimbalyst/runner/protocol';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type { ClaudeScript, ScriptedClaude } from '../../../../../../../runner/src/daemon/__tests__/scriptedClaude';
import type { TransferRig } from '../../../../../../../runner/src/daemon/__tests__/transferRig';
import { CONFIG, giveProject, project, startHostRig, until } from '../../../../../../../runner-host/src/__tests__/hostRig';
import { SQLiteDatabase } from '../../../../database/sqlite/SQLiteDatabase';
import { createSQLiteStoreAdapter } from '../../../../database/sqlite/SQLiteStoreAdapter';
import { createPGLiteSessionStore } from '../../../PGLiteSessionStore';
import { answerHostedForm, setHostedSessions } from '../hostedAccess';
import { HostedLogStore } from '../hostedLogStore';
import { HostedSessions } from '../HostedSessions';
import { createMadeSession } from '../madeSessions';
import { RunnerLink } from '../RunnerLink';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));

interface Row {
  sessionId: string;
  id: string;
  text: string;
  state: 'pending' | 'taken' | 'completed' | 'failed';
  error?: string;
}

/** What an app keeps while it is closed. */
interface Disk {
  db: SQLiteDatabase;
  rows: Row[];
  session: { title: string; mode: string; providerSessionId: string | null };
}

const SESSION = 's1';
const cleanups: Array<() => Promise<void> | void> = [];
let disk: Disk;
let repo: ReturnType<typeof giveProject>;

beforeEach(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hosted-sessions-'));
  const db = new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '../../../../database/sqlite/schemas'), sampleRate: 0 });
  await db.initialize();
  await db.query('INSERT INTO ai_sessions (id, provider, workspace_id, title) VALUES ($1, $2, $3, $4)', [SESSION, 'claude-code', '/projects/one', 'one']);
  AISessionsRepository.setStore(createPGLiteSessionStore(createSQLiteStoreAdapter(db)));
  disk = { db, rows: [], session: { title: 'one', mode: 'agent', providerSessionId: null } };
  cleanups.push(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(claude: ClaudeScript): Promise<TransferRig> {
  const { rig, dir, stop } = await startHostRig(claude);
  cleanups.push(stop);
  repo = giveProject(rig, dir);
  return rig;
}

class App {
  /** What the user was told, one line each. */
  readonly told: string[] = [];
  readonly client = new ControlClient({ reconnectMinMs: 20, reconnectMaxMs: 100 });
  readonly hosted: HostedSessions<Row>;
  /** Resolves before the session counts as up. */
  preparation: Promise<void> = Promise.resolve();
  usage = 0;
  wakeup: Wakeup | null = null;

  constructor(private readonly rig: TransferRig, private readonly known = true) {
    this.hosted = new HostedSessions<Row>({
      connect: async () => {
        await this.client.connect(rig.url, rig.clientToken);
        return this.client;
      },
      adopt: async () => rig.runnerId,
      create: createMadeSession,
      all: async () => {
        const { rows } = await disk.db.query<{ id: string }>('SELECT id FROM ai_sessions', []);
        return this.known ? rows.map(({ id }) => ({ sessionId: id, runnerId: rig.runnerId })) : [];
      },
      configuration: async () => ({ config: CONFIG, projects: [project('/projects/one', { trust: { trusted: true, mode: 'ask' } })] }),
      store: new HostedLogStore(disk.db),
      describe: async (sessionId) => ({
        sessionId, projectPath: '/projects/one', hasBeenNamed: true, model: 'claude-code:haiku', metadata: {}, ...disk.session,
      }),
      prepare: async (sessionId, _signal, configure) => {
        await this.preparation;
        const { session } = await this.client.controlRpc('session.ensure', { sessionId, runnerId: rig.runnerId, ...(sessionId === SESSION ? { repo: { ...repo, branch: 'runner/one' } } : {}) });
        await configure({ config: CONFIG, projects: [project('/projects/one', { trust: { trusted: true, mode: 'ask' } })] });
        return { cwd: session.workspaceDir, plugins: [], notices: [] };
      },
      compose: async (_sessionId, row) => ({ promptId: row.id, text: row.text }),
      outbox: {
        waiting: async (sessionId) => disk.rows.filter((row) => row.sessionId === sessionId && (row.state === 'pending' || row.state === 'taken')),
        take: async (_sessionId, row) => { row.state = 'taken'; },
        release: async (row) => { row.state = 'pending'; },
        started: async (_sessionId, ids) => { for (const row of disk.rows) if (ids.includes(row.id)) row.state = 'completed'; },
        failed: async (row, error) => { Object.assign(row, { state: 'failed', error }); },
      },
      screen: {
        promptShown: async (sessionId, row) => {
          await disk.db.query(
            `INSERT INTO ai_agent_messages (session_id, source, direction, content, provider_message_id, created_at) VALUES ($1, 'claude-code', 'input', $2, $3, $4)`,
            [sessionId, JSON.stringify({ prompt: row.text }), row.id, new Date()],
          );
        },
        promptFailed: async (_sessionId, message) => { this.told.push(`prompt failed: ${message}`); },
        unreachable: async () => { this.told.push('unreachable'); },
        messages: async () => {},
        patched: async (_sessionId, { providerSessionId, mode }) => {
          if (providerSessionId !== undefined) disk.session.providerSessionId = providerSessionId;
          if (mode !== undefined) disk.session.mode = mode;
        },
        wakeup: async (_sessionId, wakeup) => {
          this.wakeup = wakeup;
          this.told.push(wakeup ? `wakes up: ${wakeup.prompt}` : 'no wakeup');
        },
        task: async (_sessionId, task) => { this.told.push(`task: ${task.do}`); },
        starting: () => {},
        used: async (_sessionId, { usage }) => { this.usage += Number(usage?.output_tokens ?? 0); },
        status: async (sessionId, status, end) => {
          this.told.push(`${sessionId === SESSION ? '' : 'another: '}${status}${end ? `: ${end.outcome}${end.summary ? `, ${end.summary}` : ''}` : ''}`);
        },
        asked: async (_sessionId, ask) => { this.told.push(`asked: ${ask.kind}`); },
        answered: async (_sessionId, ask, answer) => { this.told.push(`answered: ${ask.kind} ${answer?.kind ?? 'none'}`); },
      },
      onLive: () => {},
      log: { info: () => {}, warn: () => {}, error: (message) => this.told.push(`error: ${message}`) },
      readyTimeoutMs: 2_000,
      retryMs: 20,
    });
    cleanups.push(() => this.quit());
  }

  async send(id: string, text = id, sessionId = SESSION): Promise<void> {
    disk.rows.push({ sessionId, id, text, state: 'pending' });
    await this.hosted.flush(sessionId);
  }

  async quit(): Promise<void> {
    this.hosted.close();
    await this.client.close();
  }

  answer(answer: AskAnswer): void {
    const session = this.hosted.get(SESSION)!;
    session.answer(session['asks'].keys().next().value!, answer);
  }

  untilTold(line: string, times = 1): Promise<void> {
    return until(`the user is told "${line}", only told ${JSON.stringify(this.told)}`, () => this.told.filter((told) => told === line).length >= times);
  }
}

/** Rows as the transcript shows them: who, and what. */
async function transcript(sessionId = SESSION): Promise<string[]> {
  const { rows } = await disk.db.query<{ direction: string; content: string }>('SELECT direction, content FROM ai_agent_messages WHERE session_id = $1 ORDER BY id', [sessionId]);
  return rows.map(({ direction, content }) => {
    const message = JSON.parse(content);
    const blocks = message.message?.content;
    return `${direction} ${message.prompt ?? (Array.isArray(blocks) ? blocks.map((b: Record<string, unknown>) => b.text ?? b.name ?? b.content ?? b.type).join() : message.type)}`;
  });
}

const count = (lines: string[], text: string): number => lines.filter((line) => line.includes(text)).length;

describe('a turn of a session that the runner drives', () => {
  it('reads the same whether it ended with this computer connected, or with the app closed', async () => {
    let gone = false;
    const rig = await start(async (claude, prompt) => {
      if (prompt === 'away') await until('the app is closed', () => gone);
      await claude.bash('make', { output: `made for ${prompt}` });
      claude.say(`done with ${prompt}`);
    });
    const first = new App(rig);
    await first.hosted.start();
    await first.send('here');
    await first.untilTold('idle: completed, done with here');
    expect(first.told).toEqual(['running', 'idle: completed, done with here']);
    const here = await transcript();

    await first.send('away');
    await until('the runner has the prompt', () => rig.processes().length > 0 && disk.rows[1].state === 'completed');
    const sofar = first.usage;
    await first.quit();
    gone = true;
    await until('the turn is over on the runner', () => rig.processes().length === 0);

    const second = new App(rig);
    await second.hosted.start();
    await second.untilTold('idle: completed, done with away');
    // One piece of news for the whole absence.
    expect(second.told).toEqual(['idle: completed, done with away']);
    const all = await transcript();
    expect(all.slice(0, here.length)).toEqual(here);
    expect(all.slice(here.length).map((line) => line.replaceAll('away', 'here'))).toEqual(here);
    expect([sofar, second.usage]).toEqual([3, 3]);
    expect(disk.rows.map(({ state }) => state)).toEqual(['completed', 'completed']);

    // Nothing is copied or told again.
    await second.quit();
    const third = new App(rig);
    await third.hosted.start();
    await third.hosted.get(SESSION)!.catchUp();
    expect(third.told).toEqual([]);
    expect(third.usage).toBe(0);
    expect(await transcript()).toEqual(all);
  }, 60_000);

  it('is copied to its end before an archived session is given up', async () => {
    let away: (() => void) | undefined;
    const rig = await start(async (claude) => {
      await until('the desktop sleeps', () => away !== undefined);
      claude.say('said while away');
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await until('it runs', () => rig.processes().length > 0);
    away = rig.link.freeze();
    await until('the turn is over on the runner', () => rig.processes().length === 0);
    const finished = app.hosted.finish(SESSION);
    away();
    await finished;
    expect(count(await transcript(), 'said while away')).toBe(1);
    expect(app.hosted.get(SESSION)).toBeNull();
  }, 30_000);

  it('copies an absence that is larger than one message of the connection may be', async () => {
    let away: (() => void) | undefined;
    const rig = await start(async (claude) => {
      await until('the desktop sleeps', () => away !== undefined);
      for (let i = 0; i < 150; i++) await claude.bash(`cat ${i}`, { output: `${i}:${'x'.repeat(60_000)}` });
      claude.say('all read');
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('read');
    await until('it runs', () => rig.processes().length > 0);
    away = rig.link.freeze();
    await until('the turn is over on the runner', () => rig.processes().length === 0, 40_000);
    away();
    await app.untilTold('idle: completed, all read');
    const { rows } = await disk.db.query<{ size: number }>('SELECT length(content) AS size FROM ai_agent_messages', []);
    expect(rows.filter(({ size }) => Number(size) > 60_000)).toHaveLength(150);
  }, 90_000);
});

describe('the prompts of a session', () => {
  it('run in order, and one that is removed here while it waits does not run', async () => {
    const ran: string[] = [];
    let go = false;
    const rig = await start(async (claude, prompt) => {
      ran.push(prompt);
      await until('they may go on', () => go);
      claude.say(prompt);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('one');
    await until('the first runs', () => ran.length === 1);
    await app.send('two');
    await app.send('three');
    await app.send('four');
    await until('they wait on the runner', () => app.hosted.get(SESSION)!['queue'].length === 3);
    disk.rows.splice(1, 1);
    await app.hosted.flush(SESSION);
    await until('the runner knows', () => app.hosted.get(SESSION)!['queue'].join() === 'three,four');
    go = true;
    await app.untilTold('idle: completed, four');
    expect(ran).toEqual(['one', 'three', 'four']);
    // Between queued prompts the session does not rest.
    expect(app.told).toEqual(['running', 'idle: completed, four']);
    expect(count(await transcript(), 'input')).toBe(3);
  }, 30_000);

  it('are kept while the runner cannot be reached, and run once when it is back, also after the app was closed', async () => {
    const ran: string[] = [];
    const rig = await start(async (claude, prompt) => {
      ran.push(prompt);
      claude.say(prompt);
    });
    await rig.stopDaemon();
    const app = new App(rig);
    await app.hosted.start();
    await app.send('one');
    await app.send('two');
    await app.untilTold('unreachable');
    expect(disk.rows.map(({ state }) => state)).toEqual(['pending', 'pending']);
    await app.quit();

    const next = new App(rig);
    await next.hosted.start();
    await rig.startDaemon();
    await next.untilTold('idle: completed, two');
    expect(ran).toEqual(['one', 'two']);
    expect(app.told).toEqual(['unreachable']);
    expect((await transcript()).filter((line) => line.startsWith('input'))).toEqual(['input one', 'input two']);
  }, 60_000);

  it('are not run when the user stops during the preparation, or when that fails', async () => {
    const ran: string[] = [];
    const rig = await start(async (claude, prompt) => {
      ran.push(prompt);
      claude.say(prompt);
    });
    const app = new App(rig);
    await app.hosted.start();
    app.preparation = new Promise(() => {});
    await app.send('stopped');
    await app.untilTold('running');
    expect(app.hosted.get(SESSION)!.stop()).toBe(true);
    await app.untilTold('idle: stopped');

    app.preparation = Promise.reject(new Error('no such branch'));
    app.preparation.catch(() => {});
    await app.send('failed');
    await app.untilTold('idle: failed');
    expect(app.told).toEqual(['running', 'idle: stopped', 'running', 'prompt failed: no such branch', 'idle: failed']);
    expect(disk.rows.map(({ state }) => state)).toEqual(['failed', 'failed']);

    app.preparation = Promise.resolve();
    await app.send('runs');
    await app.untilTold('idle: completed, runs');
    expect(ran).toEqual(['runs']);
  }, 30_000);
});

describe('a wakeup that the runner keeps', () => {
  it('is known here also after the app was closed, can be run at once, and ends with a stop', async () => {
    const rig = await start(async (claude, prompt) => {
      if (prompt !== 'look again') await claude.wakeMeUp(3600, 'look again');
      claude.say(prompt);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('one');
    await app.untilTold('wakes up: look again');
    await app.untilTold('idle: completed, one');
    await app.quit();

    const next = new App(rig);
    await next.hosted.start();
    await until('it is connected', () => next.hosted.get(SESSION)!['logId'] !== null);
    expect(next.told).toEqual([]); // the app has it with the session
    await next.hosted.get(SESSION)!.changeWakeup({ do: 'run', wakeupId: app.wakeup!.wakeupId });
    await next.untilTold('idle: completed, look again');
    expect(next.told).toContain('no wakeup');

    await next.send('two');
    await next.untilTold('idle: completed, two');
    expect(next.told).toContain('wakes up: look again');
    next.hosted.get(SESSION)!.stop();
    await next.untilTold('no wakeup', 2);
  }, 30_000);
});

describe('a changed setting', () => {
  it('is saved also when a runner does not take it now', async () => {
    const app = new App(await start(async (claude) => claude.say('done')));
    await app.hosted.start();
    await until('it is connected', () => [...app.hosted['links'].values()].some((link) => link.isConnected));
    const request = vi.spyOn(RunnerLink.prototype, 'request').mockRejectedValue(new Error('the connection was lost'));
    try {
      await expect(app.hosted.configure()).resolves.toBeUndefined();
      expect(request).toHaveBeenCalledWith('configure', expect.anything());
    } finally {
      request.mockRestore();
    }
  });
});

describe('what an agent asks of this computer', () => {
  it('is done once, in order, also when the app was closed then', async () => {
    let gone = false;
    const rig = await start(async (claude) => {
      await until('the app is closed', () => gone);
      await claude.mcp('nimbalyst-host', 'appearance_set_theme', { theme: 'dark' });
      await claude.mcp('nimbalyst-host', 'send_prompt', { sessionId: 'on the desktop', prompt: 'Have a look' });
      await claude.mcp('nimbalyst-host', 'notify_user', { title: 'Done', body: 'Have a look' });
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await until('the runner has the prompt', () => rig.processes().length > 0 && disk.rows[0].state === 'completed');
    await app.quit();
    gone = true;
    await until('the turn is over on the runner', () => rig.processes().length === 0);

    const next = new App(rig);
    await next.hosted.start();
    await next.untilTold('idle: completed');
    expect(next.told).toEqual(['task: setting', 'task: prompt', 'task: notify', 'idle: completed']);
    await next.quit();
    const third = new App(rig);
    await third.hosted.start();
    await third.hosted.get(SESSION)!.catchUp();
    expect(third.told).toEqual([]);
  }, 30_000);
});

describe('what a turn waits for', () => {
  it('can be a form, whose answer goes to the runner and not to a tool call of this app', async () => {
    let result = '';
    const rig = await start(async (claude) => {
      result = await claude.mcp('nimbalyst', 'PromptForUserInput', { fields: [{ type: 'confirm', id: 'go', label: 'Go?' }] });
    });
    const app = new App(rig);
    setHostedSessions(app.hosted as unknown as Parameters<typeof setHostedSessions>[0]);
    await app.hosted.start();
    await app.send('go');
    await app.untilTold('asked: form');
    const askId = app.hosted.get(SESSION)!['asks'].keys().next().value!;
    expect(answerHostedForm(SESSION, 'another form', { answers: {} })).toBe(false);
    expect(answerHostedForm('another session', askId, { answers: {} })).toBe(false);
    expect(answerHostedForm(SESSION, askId, { answers: { go: true } })).toBe(true);
    await app.untilTold('idle: completed');
    expect(JSON.parse(result).answers).toEqual({ go: true });
    expect(app.told).toContain('answered: form form');
  }, 30_000);

  it('is shown again after the app was closed, and the answer reaches Claude', async () => {
    const rig = await start(async (claude) => {
      const { behavior } = await claude.bash('make', { ask: true });
      claude.say(`it was ${behavior}`);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await app.untilTold('asked: permission');
    await app.quit();

    const next = new App(rig);
    await next.hosted.start();
    await next.untilTold('asked: permission');
    expect(next.told).toEqual(['waiting', 'asked: permission']);
    next.answer({ kind: 'permission', decision: 'allow', scope: 'once' });
    await next.untilTold('idle: completed, it was allow');
    expect(next.told.slice(2)).toEqual(['answered: permission permission', 'running', 'idle: completed, it was allow']);
  }, 30_000);

  it('ends with a stop, also when that was pressed while the runner could not be reached', async () => {
    const rig = await start(async (claude) => {
      await claude.askUser('Which one?', ['a', 'b']);
      claude.say('never');
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await app.untilTold('asked: question');
    const wake = rig.link.freeze();
    expect(app.hosted.get(SESSION)!.stop()).toBe(true);
    wake();
    await app.untilTold('idle: stopped');
    expect(app.told).toEqual(['running', 'waiting', 'asked: question', 'answered: question none', 'idle: stopped']);
  }, 30_000);

  it('gives the runner a change of the session for the prompts that wait, and does not send back what the runner changed', async () => {
    const seen: string[] = [];
    let go = false;
    const rig = await start(async (claude, prompt) => {
      seen.push(claude.args.join(' ').match(/--permission-mode[ =](\w+)/)?.[1] ?? '');
      if (prompt === 'one') await until('the user changed the mode', () => go);
      claude.say(prompt);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('one');
    await until('it runs', () => seen.length === 1 && disk.session.providerSessionId !== null);
    const session = app.hosted.get(SESSION)!;
    await session.changed();
    const before = session['last'];
    await session.changed();
    expect(session['last']).toBe(before);
    disk.session.mode = 'planning';
    await session.changed();
    await app.send('two');
    await until('both are there', () => session['queue'].length === 1);
    go = true;
    await app.untilTold('idle: completed, two');
    expect(seen[1]).not.toBe(seen[0]);
  }, 30_000);
});

describe('sessions that a session started on the runner', () => {
  const spawn = async (claude: ScriptedClaude, args: Record<string, unknown>) => JSON.parse(await claude.mcp('nimbalyst-host', 'spawn_session', args)) as { sessionId: string; branch: string; startsAt: string };
  const parents = async () => {
    const { rows } = await disk.db.query<{ title: string; parent: string; creator: string }>(
      `SELECT s.title, p.title AS parent, c.title AS creator FROM ai_sessions s
       LEFT JOIN ai_sessions p ON p.id = s.parent_session_id LEFT JOIN ai_sessions c ON c.id = s.created_by_session_id WHERE s.id <> $1 ORDER BY s.title`, [SESSION]);
    return rows.map(({ title, parent, creator }) => `${title}: under ${parent}, by ${creator}`);
  };

  it('are sessions of this computer too, also when it was away while all of it happened', async () => {
    let gone = false;
    let part!: Awaited<ReturnType<typeof spawn>>;
    const rig = await start(async (claude, prompt) => {
      if (prompt === 'go') {
        await until('the app is closed', () => gone);
        part = await spawn(claude, { prompt: 'part', title: 'Part' });
      }
      if (prompt === 'part') await spawn(claude, { prompt: 'detail', title: 'Detail' });
      claude.say(`did ${prompt}`);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await until('the runner has the prompt', () => rig.processes().length > 0 && disk.rows[0].state === 'completed');
    await app.quit();
    gone = true;
    await until('all of them are over', () => rig.claudes.length === 3 && rig.processes().length === 0, 20_000);

    const next = new App(rig);
    await next.hosted.start();
    await next.untilTold('another: idle: completed, did detail');
    await next.untilTold('another: idle: completed, did part');
    expect(await parents()).toEqual(['Detail: under Part, by Part', 'Part: under one, by one']);
    expect((await AISessionsRepository.get(part.sessionId))).toMatchObject({
      workspacePath: '/projects/one', model: 'claude-code:haiku', hasBeenNamed: true, providerSessionId: expect.any(String),
      metadata: { runner: { runnerId: rig.runnerId }, runnerHosted: true, runnerSync: { baseSha: part.startsAt, branch: part.branch.replace('nimbalyst/', '') }, notifyParent: false },
    });
    expect(count(await transcript(part.sessionId), 'did part')).toBe(1);

    await next.quit();
    const third = new App(rig);
    await third.hosted.start();
    await third.hosted.get(part.sessionId)!.catchUp();
    expect(third.told).toEqual([]);
    expect(await parents()).toHaveLength(2);
  }, 60_000);

  it('appear here while they work, and take prompts from here', async () => {
    let part = '';
    let seen = false;
    const rig = await start(async (claude, prompt) => {
      if (prompt === 'go') ({ sessionId: part } = await spawn(claude, { prompt: 'part', title: 'Part', besideCaller: true }));
      if (prompt === 'part') await until('it is here', () => seen);
      claude.say(`did ${prompt}`);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await app.untilTold('another: running');
    seen = true;
    await app.untilTold('another: idle: completed, did part');
    expect(await parents()).toEqual(['Part: under null, by one']);

    await app.send('more', 'more', part);
    await app.untilTold('another: idle: completed, did more');
    expect((await transcript(part)).filter((line) => line.startsWith('input'))).toEqual(['input part', 'input more']);
  }, 60_000);

  it('are not added when the one that started them is not here, or when they were here before', async () => {
    let part = '';
    const rig = await start(async (claude, prompt) => {
      if (prompt === 'go') ({ sessionId: part } = await spawn(claude, { prompt: 'part', title: 'Part' }));
      claude.say(`did ${prompt}`);
    });
    const app = new App(rig);
    await app.hosted.start();
    await app.send('go');
    await app.untilTold('another: idle: completed, did part');
    const made = { origin: { createdBy: 'elsewhere', place: 'under', reports: false, branch: 'b', baseSha: 'c' }, projectPath: '/projects/one', title: 'x', hasBeenNamed: true, model: 'm', mode: 'agent', providerSessionId: null, metadata: {} } as const;
    expect(await createMadeSession('new', rig.runnerId, made)).toBe(false);
    expect(await createMadeSession(part, rig.runnerId, { ...made, origin: { ...made.origin, createdBy: SESSION } })).toBe(false);
    expect(await parents()).toHaveLength(1);
  }, 60_000);
});
