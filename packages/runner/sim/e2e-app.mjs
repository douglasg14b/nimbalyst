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
/** The dev container has a network of its own, so the API runs in it. Claude tries again until it is there. */
const startApiIn = (id) => until(`the dev container of ${id}`, () => {
  try {
    inDev(id, '-i', ['sh', '-c', 'cat > /tmp/fakeApi.mjs'], readFileSync(join(simDir, 'fakeApi.mjs')));
    inDev(id, '-d', ['node', '/tmp/fakeApi.mjs', String(API_PORT)]);
    return true;
  } catch {
    return false;
  }
}, 10 * 60_000);
/** The sessions that have a VM on the runner. */
const onRunner = () => execFileSync('docker', ['exec', RUNNER.container, 'docker', 'ps', '--filter', 'name=nim-host-', '--format', '{{.Names}}'], { encoding: 'utf8' })
  .split('\n').filter(Boolean).map((name) => name.slice('nim-host-'.length));

let sessionId;
let childId;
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
  await startApiIn(sessionId);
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

  // The agent starts another session and looks at its own dev server, and the app is closed again.
  const others = new Set(onRunner());
  const plan = {
    start: [
      ['Bash', { command: `node -e "require('http').createServer((_, res) => res.end('<!doctype html><meta charset=utf-8><title>Shop</title><body style=font-family:sans-serif;background:#fde68a><h1>The shop is open 🎉</h1><button>Buy</button>')).listen(5199, '127.0.0.1')" >/dev/null 2>&1 & sleep 1`, description: 'Start the dev server' }],
      ['mcp__nimbalyst-browser__browser_open_session', { url: 'http://localhost:5199/' }],
      ['mcp__nimbalyst-browser__browser_screenshot', { label: 'Start page' }],
      ['mcp__nimbalyst-host__spawn_session', { title: 'Beside it', prompt: 'RUN 1 echo made beside it', reporting: 'final' }],
    ],
    updates: 1,
    then: [],
  };
  await invoke('ai:sendMessage', `COORDINATE ${JSON.stringify(plan)}`, undefined, sessionId, project);
  await until('the turn on the runner', async () => new Set((await transcript(sessionId)).match(/toolu_[a-z0-9]+/g)).size > 6);
  await app.close();
  childId = await until('a session of the agent', () => onRunner().find((id) => !others.has(id)), 5 * 60_000);
  await startApiIn(childId);
  await sleep(10_000);
  await startApp();
  const child = await until('the session in the list', async () => (await invoke('sessions:list', project)).sessions.find(({ id }) => id === childId));
  check('a session that the agent started while the app was closed is in the list', child.title === 'Beside it', child.title);
  await until("the other session's transcript", async () => (await transcript(childId)).includes('made beside it') && (await transcript(childId)).includes('finished'));
  await until('the update about it', async () => (await transcript(sessionId)).includes('[Child Session Update]'));
  check('the screenshot is in the transcript', times(await transcript(sessionId), 'iVBORw0KGgo') === 1);
  await page.locator('[data-mode="agent"]').click();
  // The app opens where it was left, and its session and the new one are tabs beside each other.
  await page.locator('.session-tab', { hasText: 'Beside it' }).click();
  await sleep(1_000);
  await page.screenshot({ path: join(dir, 'child.png') });
  await page.locator('.session-tab').first().click();
  const picture = page.locator('.editor-screenshot-widget img');
  await picture.waitFor({ timeout: 10_000 }).catch(() => {});
  check('and shown there', await picture.count() === 1);
  await picture.scrollIntoViewIfNeeded();
  await sleep(500);
  await page.screenshot({ path: join(dir, 'screenshot.png') });
  await app.evaluate(({ Menu }) => {
    const items = (menu) => menu.items.flatMap((item) => [item, ...(item.submenu ? items(item.submenu) : [])]);
    items(Menu.getApplicationMenu()).find(({ label }) => /^(Settings|Preferences)/.test(label)).click();
  });
  await page.getByTestId('settings-route-runners').click();
  const tools = page.getByTestId('runners-tools-browser');
  await tools.scrollIntoViewIfNeeded();
  await sleep(500);
  await page.screenshot({ path: join(dir, 'settings.png') });
  await page.locator('[data-mode="agent"]').click();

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
  for (const id of [childId, sessionId]) if (id) await invoke('sessions:delete', id).catch(() => {});
  await sleep(2_000);
  await app?.close().catch(() => {});
}
if (failures.length > 0) {
  log('FAIL', `kept ${dir}`);
  process.exit(1);
}
if (process.argv.includes('--keep')) log('kept', dir);
else rmSync(dir, { recursive: true, force: true });
