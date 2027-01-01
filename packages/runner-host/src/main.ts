// The turn host's entry point. The runner's daemon starts it (turnHost.ts) and talks
// to it over IPC; without that channel it has nothing to do and ends.
//
// Env: HOST_DIR is where it keeps what it knows, UPLOADS_DIR where desktops put files. Nothing
// else of the daemon's environment comes along.
// Stdout: log records as JSON lines. Never session content, never a token.
import { join } from 'node:path';

import { createLogger, errorMessage, jsonLineSink } from '@nimbalyst/runner/log';
import type { DaemonToHost, HostToDaemon } from '@nimbalyst/runner/host-ipc';
import { DEFAULT_ENV_ALLOWLIST, pickEnv, withTokens, type MadeSession } from '@nimbalyst/runner/protocol';

import { Attachments } from './attachments.ts';
import { Browsers } from './browser.ts';
import { Children } from './children.ts';
import { Clients, page, pageSize, RequestError, type Handlers } from './clients.ts';
import { DaemonLink } from './daemonLink.ts';
import { HostDb, type SessionState } from './db.ts';
import { Journal } from './journal.ts';
import { setUpProvider } from './provider.ts';
import { toolServers } from './tools/index.ts';
import { ShownImages } from './tools/shownImages.ts';
import { Turns } from './turns.ts';

/** How long the host keeps what a desktop has already copied: a second desktop may still want it. */
const KEEP_LOG_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 1000;

const logger = createLogger({ sink: jsonLineSink({ service: 'turn-host' }) });
// The provider writes prompts and tool inputs to the console, which has no place in a runner's log.
for (const method of ['log', 'info', 'debug', 'warn', 'error', 'trace'] as const) console[method] = () => {};

const { HOST_DIR: dir, UPLOADS_DIR: uploads } = process.env;
if (!process.send || !dir || !uploads) {
  logger.error('the turn host is started by the runner daemon');
  process.exit(2);
}

const post = (msg: HostToDaemon): void => void process.send!(msg, undefined, {}, () => {});
const db = new HostDb(dir);
const journal = new Journal(db);

const link = new DaemonLink(post, {
  clientOpen: (id) => clients.open(id),
  clientData: (id, data) => clients.data(id, data),
  clientClose: (id) => clients.close(id),
  sessionGone: (sessionId) => void turns.remove(sessionId).then(() => {
    const { origin } = db.session(sessionId) ?? {};
    db.removeSession(sessionId);
    if (origin) turns.report(origin.createdBy); // which may have waited for it
  }),
  park: (sessionId) => void turns.park(sessionId).then((parked) => post({ type: 'session.parked', sessionId, parked })),
  stop: () => {
    turns.shutDown();
    post({ type: 'stopped' });
  },
});

const readInSession = (sessionId: string, path: string): Promise<Buffer> => link.exec(sessionId, ['cat', '--', path]);
const writeInSession = async (sessionId: string, path: string, data: Buffer): Promise<void> =>
  void await link.exec(sessionId, ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', path], data);

const attachments = new Attachments({ dir: join(dir, 'attachments'), uploads, writeInSession });
const images = new ShownImages(readInSession);
const browsers = new Browsers({ spawn: (sessionId) => link.spawnBrowser(sessionId), readFile: readInSession });

const turns = new Turns({
  journal,
  attachments,
  live: (sessionId, update) => clients.live(sessionId, update),
  link,
  ahead: (sessionId, ahead, waitingSince) => post({ type: 'session.ahead', sessionId, ahead, ...(waitingSince !== undefined ? { waitingSince } : {}) }),
  prepare: (sessionId) => children.collect(sessionId),
  logger,
});

const children = new Children({ journal, turns, link, made: (sessionId) => clients.made(sessionId), logger });

/** Of a session that another one started: what a desktop that does not know it has to know. */
function madeSession({ origin, projectPath, title, hasBeenNamed, model, mode, effortLevel, thinkingMode, providerSessionId, metadata }: SessionState): MadeSession | undefined {
  return origin && { origin, projectPath, title, hasBeenNamed, model, mode, effortLevel, thinkingMode, providerSessionId, metadata };
}

function known(sessionId: string): SessionState {
  const state = db.session(sessionId);
  if (!state) throw new RequestError(`this runner's host does not have session ${sessionId}`);
  return state;
}

const handlers: Handlers = {
  hello: () => ({
    hostId: db.hostId,
    sessions: db.sessions().map((state) => {
      const { sessionId, logId, status, turn, asks, queue, wakeup } = state;
      return {
        sessionId, logId, status, asks, wakeup, promptId: turn?.prompt.promptId ?? null, queue: queue.flatMap(({ promptId, own }) => own ? [] : [promptId]), lastSeq: db.lastSeq(sessionId),
        made: madeSession(state),
      };
    }),
  }),
  configure: ({ config, projects = [] }) => {
    db.transaction(() => {
      if (config) {
        if (db.config().resumeAfterUsageLimit && !config.resumeAfterUsageLimit) turns.cancelResumes();
        db.setConfig(config);
      }
      for (const project of projects) db.setProject(project);
    });
    return {};
  },
  'log.read': ({ sessionId, after, limit }) => {
    const { logId } = known(sessionId);
    const size = pageSize(limit);
    return { logId, ...page(db.read(sessionId, after, size), size) };
  },
  'log.confirm': ({ sessionId, seq }) => {
    db.confirm(sessionId, seq);
    return {};
  },
  'session.create': async ({ commandId, session }) => {
    const done = db.answered<{ logId: string }>(commandId);
    if (done) return done.result;
    await link.request('session.claim', { sessionId: session.sessionId });
    return db.once(commandId, session.sessionId, () => ({ logId: (db.session(session.sessionId) ?? db.createSession(session)).logId }));
  },
  'session.prompt': ({ commandId, sessionId, prompt }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => {
      attachments.keep(sessionId, prompt.attachments);
      turns.prompt(sessionId, prompt);
      return {};
    });
  },
  'session.queue': ({ commandId, sessionId, promptIds }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => {
      turns.setQueue(sessionId, promptIds);
      return {};
    });
  },
  'session.answer': ({ commandId, sessionId, askId, answer }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => ({ accepted: turns.asks.answer(sessionId, askId, answer) }));
  },
  'session.stop': ({ commandId, sessionId, keepQueue }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => ({ stopped: turns.stop(sessionId, keepQueue) }));
  },
  'session.wakeup': ({ commandId, sessionId, action }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => {
      turns.wakeup(sessionId, action);
      return {};
    });
  },
  'session.update': ({ commandId, sessionId, patch, cwd, plugins }) => {
    known(sessionId);
    return db.once(commandId, sessionId, () => {
      journal.write(sessionId, [{ kind: 'session', patch, commandId }], (state) => {
        if (cwd) state.cwd = cwd;
        if (plugins) state.plugins = plugins;
      });
      return {};
    });
  },
};

const clients = new Clients({ write: (clientId, data) => post({ type: 'client.data', clientId, data }), handlers, logger });
journal.onEntries = (sessionId, logId, entries) => {
  clients.entries(sessionId, logId, entries);
  turns.report(sessionId);
  children.heard(sessionId);
};

setUpProvider({
  db,
  journal,
  attachments,
  images,
  turns,
  dir,
  execution: (sessionId) => {
    const state = known(sessionId);
    const { claudeToken, githubToken, settingsEnv } = db.config();
    if (!claudeToken) throw new Error('This is a runner session, but its runner has no Claude token. Add it in Settings > Runners.');
    const { cliEnv, mcpServers } = db.project(state.projectPath);
    return {
      cwd: state.cwd,
      describe: 'the session VM',
      plugins: state.plugins.map((path) => ({ type: 'local' as const, path })),
      ...(state.turn?.prompt.notices?.length ? { notices: state.turn.prompt.notices } : {}),
      mcpServers: () => ({ ...mcpServers, ...toolServers(state, db.config().app, { journal, turns, images, children, browsers, writeInSession }) }),
      recover: turns.recovery(sessionId),
      spawnClaudeCodeProcess: (options) => link.spawnClaude(options, {
        sessionId,
        cwd: state.cwd,
        env: { ...pickEnv(options.env, [...DEFAULT_ENV_ALLOWLIST, ...Object.keys(settingsEnv)]), ...withTokens(cliEnv, claudeToken, githubToken) },
      }),
    };
  },
});

const leave = (): void => {
  db.close();
  process.exit(0);
};
process.on('message', (msg) => {
  if ((msg as DaemonToHost).type === 'exit') leave();
  else link.handle(msg as DaemonToHost);
});
process.on('disconnect', leave);
// The daemon decides when the host ends; a terminal's Ctrl+C reaches both.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {});
process.on('unhandledRejection', (err) => logger.error(`unhandled rejection: ${errorMessage(err)}`, { stack: (err as Error)?.stack }));

setInterval(() => db.prune(Date.now() - KEEP_LOG_MS), PRUNE_INTERVAL_MS).unref();
setInterval(() => turns.tick(), TICK_MS);
post({ type: 'ready' });
logger.info(`turn host started with ${db.sessions().length} sessions`);
turns.start();
children.start();
