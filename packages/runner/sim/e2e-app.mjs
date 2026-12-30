// The real desktop app against the running simulation (node sim/up.mjs first): a session on the
// runner goes on while the app is closed, and the app shows all of it when it is back.
//
//   (cd ../electron && ../../node_modules/.bin/electron-vite build && node build/build-worker.js)
//   xvfb-run -a node sim/e2e-app.mjs [--keep]     xvfb: no windows on your screen
//
// The app gets a home, settings and a database of its own in a temporary folder. The model is
// fakeApi.mjs: no token. Screenshots and the app's log stay in that folder when a check fails.
import { _electron } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const simDir = dirname(fileURLToPath(import.meta.url));
const RUNNER = { id: 'sim-runner-1', container: 'nim-runner-sim-runner-1' };
const API_PORT = 8199;
const appMain = join(simDir, '../../electron/out/main/index.js');

const dir = mkdtempSync(join(tmpdir(), 'nim-e2e-app-'));
const home = join(dir, 'home');
const project = join(dir, 'project');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
mkdirSync(project);
writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${API_PORT}` } }));
writeFileSync(join(home, 'claude.token'), 'sk-ant-oat01-simulation');
writeFileSync(join(home, 'github.token'), 'simulation'); // the project has no origin, so nobody is asked with it
writeFileSync(join(home, 'client.token'), readFileSync(join(simDir, '.secrets/client.token'), 'utf8'));
writeFileSync(join(project, 'README.md'), 'A project.\n');
const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=Sim', '-c', 'user.email=sim@example.com', ...args], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('add', 'README.md');
git('commit', '-q', '-m', 'first');

const t0 = Date.now();
const log = (tag, ...rest) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s ${tag}]`, ...rest);
const failures = [];
const check = (name, ok, detail = '') => {
  log(ok ? 'ok' : 'FAIL', name, detail);
  if (!ok) failures.push(name);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, read, timeoutMs = 120_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

let app;
let page;
async function startApp() {
  const { ELECTRON_RUN_AS_NODE, ELECTRON_RENDERER_URL, NODE_PATH, ANTHROPIC_API_KEY, ...env } = process.env;
  app = await _electron.launch({
    args: [appMain, '--workspace', project],
    env: {
      ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TMPDIR: join(dir, 'tmp'), NIMBALYST_USER_DATA_DIR: join(dir, 'data'),
      PLAYWRIGHT: '1', NIMBALYST_PERMISSION_MODE: 'bypass-all', NIMBALYST_DISABLE_ANALYTICS: '1', NIMBALYST_CDP_PORT: '9377',
    },
  });
  app.process().stdout.on('data', (data) => writeFileSync(join(dir, 'app.log'), data, { flag: 'a' }));
  app.process().stderr.on('data', (data) => writeFileSync(join(dir, 'app.log'), data, { flag: 'a' }));
  page = await app.firstWindow();
  await page.waitForFunction(() => !!window.electronAPI);
}
const invoke = (...args) => page.evaluate((all) => window.electronAPI.invoke(...all), args);
/** What the app shows of the session: its messages, as one text. */
const transcript = async (sessionId) => JSON.stringify((await invoke('ai:loadSession', sessionId, project)).messages);
const times = (text, part) => text.split(part).length - 1;
const inDev = (sessionId, flag, command, input) => execFileSync('docker',
  ['exec', '-i', RUNNER.container, 'docker', 'exec', '-i', `nim-host-${sessionId}`, 'docker', 'exec', flag, 'nim-dev', ...command], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'] }).trim();

let sessionId;
try {
  await startApp();
  const saved = await invoke('runner:save-settings', {
    controlUrl: 'ws://localhost:8787', clientTokenFile: join(home, 'client.token'), claudeTokenFile: join(home, 'claude.token'), githubTokenFile: join(home, 'github.token'),
  });
  if (!saved.success) throw new Error(`settings: ${saved.error}`);
  await until('the runner', async () => (await invoke('runner:get-state')).runners?.some((runner) => runner.runnerId === RUNNER.id && runner.online));
  log('app', 'started, the runner is online');

  sessionId = (await invoke('ai:createSession', 'claude-code', undefined, project, 'claude-code:haiku', 'session')).id;
  await invoke('sessions:update-metadata', sessionId, { metadata: { runner: { runnerId: RUNNER.id } } });
  await invoke('ai:sendMessage', 'RUN 6 sleep 3; date +%s%3N >> times.txt', undefined, sessionId, project);
  // The dev container has a network of its own, so the API runs in it. Claude tries again until it is there.
  await until('the dev container', () => {
    try {
      inDev(sessionId, '-i', ['sh', '-c', 'cat > /tmp/fakeApi.mjs'], readFileSync(join(simDir, 'fakeApi.mjs')));
      inDev(sessionId, '-d', ['node', '/tmp/fakeApi.mjs', String(API_PORT)]);
      return true;
    } catch {
      return false;
    }
  }, 10 * 60_000);
  await until('the first tool call', async () => times(await transcript(sessionId), 'times.txt') > 1); // the prompt names it too
  await page.screenshot({ path: join(dir, 'running.png') });

  await app.close();
  const left = Date.now();
  log('app', 'closed in the middle of the turn');
  await sleep(25_000);
  const back = Date.now();
  await startApp();
  const text = await until('the end of the turn in the transcript', async () => {
    const now = await transcript(sessionId);
    return now.includes('finished') ? now : null;
  });
  const during = inDev(sessionId, '-i', ['sh', '-c', 'cat /workspaces/*/times.txt']).split('\n').map(Number).filter((at) => at > left && at < back);
  check('the turn goes on while the app is closed', during.length >= 4, `${during.length} tool calls`);
  check('the app shows every tool call once', new Set(text.match(/toolu_[a-z0-9]+/g)).size === 6, `${new Set(text.match(/toolu_[a-z0-9]+/g)).size} tool calls`);
  check('the prompt is there once', times(text, 'RUN 6') === 1, `${times(text, 'RUN 6')} times`);
  await until('the session to rest', async () => (await invoke('ai:loadSession', sessionId, project)).status !== 'running');

  await invoke('ai:sendMessage', 'COUNT', undefined, sessionId, project);
  // The stand-in for the API counts the tool results of the whole conversation.
  await until('the next prompt to continue the conversation', async () => /"6"/.test(await transcript(sessionId)));

  // Stop, and a prompt that waited behind the stopped one.
  await invoke('ai:sendMessage', 'RUN 50 sleep 1', undefined, sessionId, project);
  await until('the long turn', async () => (await transcript(sessionId)).includes('"sleep 1"'));
  await invoke('ai:createQueuedPrompt', sessionId, 'COUNT never', undefined, undefined);
  const stopped = await invoke('ai:cancelRequest', sessionId);
  await sleep(8_000);
  const calls = times(await transcript(sessionId), '"sleep 1"');
  await sleep(4_000);
  const after = await transcript(sessionId);
  check('Stop ends the turn on the runner, with what waited behind it', stopped.success && times(after, '"sleep 1"') === calls && !after.includes('COUNT never'), `${calls} calls`);
  await page.screenshot({ path: join(dir, 'end.png') });
} catch (error) {
  failures.push(error.message);
  log('FAIL', error.message);
  await page?.screenshot({ path: join(dir, 'failed.png') }).catch(() => {});
} finally {
  if (sessionId) await invoke('sessions:delete', sessionId).catch(() => {});
  await sleep(2_000);
  await app?.close().catch(() => {});
}
if (failures.length > 0) {
  log('FAIL', `kept ${dir}`);
  process.exit(1);
}
if (process.argv.includes('--keep')) log('kept', dir);
else rmSync(dir, { recursive: true, force: true });
