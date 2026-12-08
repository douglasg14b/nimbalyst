// A real dev server through a port forward, in a real browser (README "Ports"):
// Vite in a session's dev container, started detached the way an agent would,
// forwarded with SessionPortTunnel and loaded in headless Chromium. A CSS edit
// must repaint the page without a reload (the HMR WebSocket rides the tunnel),
// and an index.html edit must reload it.
//
//   node sim/up.mjs --ports, then node sim/e2e-ports-vite.mjs [--keep] [--shots <dir>]
// Needs network in the dev container (npm install vite) and a Playwright Chromium.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ControlClient, SessionPortTunnel } from '../src/client/index.ts';

const simDir = dirname(fileURLToPath(import.meta.url));
const SIM = { port: 8789, secrets: '.secrets-ports', runnerId: 'sim-ports-runner-1', runnerContainer: 'nim-runner-ports-runner-1' };
const SESSION = 'e2e-ports-vite';
const keep = process.argv.includes('--keep');
const shotsArg = process.argv.indexOf('--shots');
const shots = shotsArg > 0 ? process.argv[shotsArg + 1] : join(tmpdir(), 'nim-e2e-ports-vite');
mkdirSync(shots, { recursive: true });
const t0 = Date.now();
const log = (tag, ...rest) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s ${tag}]`, ...rest);
const failures = [];
const check = (name, ok, detail) => { log(ok ? 'ok' : 'FAIL', name, detail ?? ''); if (!ok) failures.push(name); };

const client = new ControlClient({ requestTimeoutMs: 20 * 60_000 });
await client.connect(`ws://localhost:${SIM.port}`, readFileSync(join(simDir, SIM.secrets, 'client.token'), 'utf8').trim());

function devExec(script, { detach = false, input } = {}) {
  const inner = `H=$(docker ps -q --filter label=nimbalyst.session=${SESSION}); D=$(docker exec $H docker ps -q --filter label=nimbalyst.devcontainer=1); exec docker exec ${input ? '-i' : ''} $H docker exec ${detach ? '-d' : ''} ${input ? '-i' : ''} -w /tmp $D sh -c "$1"`;
  return execFileSync('docker', ['exec', ...(input ? ['-i'] : []), SIM.runnerContainer, 'sh', '-c', inner, 'sh', script], { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 }).trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The newest Chromium Playwright already downloaded (its own pinned build may be missing); undefined lets Playwright pick. */
function installedChromium() {
  const root = join(process.env.LOCALAPPDATA ?? join(homedir(), '.cache'), 'ms-playwright');
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])) : [];
  for (const d of dirs) {
    for (const exe of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux64/chrome', 'chrome-linux/chrome']) {
      if (existsSync(join(root, d, exe))) return join(root, d, exe);
    }
  }
  return undefined;
}

let browser;
let tunnel;
try {
  await client.rpc(SIM.runnerId, 'session.create', { sessionId: SESSION });
  log('session', 'ready');
  devExec('mkdir -p /tmp/app');
  devExec('cat > /tmp/app/package.json', { input: JSON.stringify({ name: 'app', private: true, type: 'module', devDependencies: { vite: '^7' } }) });
  devExec('cat > /tmp/app/index.html', { input: '<!doctype html><html><head><title>runner vite</title><link rel="stylesheet" href="/style.css"></head><body><h1 id="title">Before</h1><script type="module" src="/main.js"></script></body></html>' });
  devExec('cat > /tmp/app/style.css', { input: 'h1 { color: rgb(200, 0, 0); }\n' });
  devExec('cat > /tmp/app/main.js', { input: 'import "./style.css";\nwindow.__loadedAt = window.__loadedAt ?? Math.random();\n' });
  const ti = Date.now();
  devExec('cd /tmp/app && npm install --no-audit --no-fund --loglevel=error');
  log('npm', `vite installed in ${((Date.now() - ti) / 1000).toFixed(1)} s`);
  devExec('cd /tmp/app && nohup setsid npx vite --port 5173 --strictPort > /tmp/vite.log 2>&1 < /dev/null &', { detach: true });

  let listed = null;
  for (let i = 0; i < 60 && !listed; i++) {
    const { ports } = await client.rpc(SIM.runnerId, 'session.ports', { sessionId: SESSION });
    listed = ports.find((p) => p.port === 5173) ?? null;
    if (!listed) await sleep(500);
  }
  check('Vite listens in the dev container', !!listed, JSON.stringify(listed));

  tunnel = new SessionPortTunnel({ openChannel: () => client.openProcess({ runnerId: SIM.runnerId, sessionId: SESSION, op: 'port.forward' }) });
  const fwd = await tunnel.forward(5173);
  log('forward', fwd.url);

  browser = await chromium.launch({ headless: true, ...(installedChromium() ? { executablePath: installedChromium() } : {}) });
  const page = await browser.newPage();
  const tl = Date.now();
  await page.goto(fwd.url, { waitUntil: 'networkidle' });
  log('browser', `loaded in ${Date.now() - tl} ms`);
  const color = () => page.$eval('#title', (el) => getComputedStyle(el).color);
  check('the page renders through the tunnel', (await page.textContent('#title')) === 'Before' && (await color()) === 'rgb(200, 0, 0)', await color());
  await page.screenshot({ path: join(shots, '1-loaded.png') });
  const loadedAt = await page.evaluate(() => window.__loadedAt);

  devExec("sed -i 's/rgb(200, 0, 0)/rgb(0, 120, 0)/' /tmp/app/style.css");
  await page.waitForFunction(() => getComputedStyle(document.getElementById('title')).color === 'rgb(0, 120, 0)', null, { timeout: 15_000 }).catch(() => {});
  const sameLoad = (await page.evaluate(() => window.__loadedAt)) === loadedAt;
  check('a CSS edit repaints without a reload (HMR WebSocket through the tunnel)', (await color()) === 'rgb(0, 120, 0)' && sameLoad, `${await color()}, same page load: ${sameLoad}`);
  await page.screenshot({ path: join(shots, '2-css-hot-updated.png') });

  devExec("sed -i 's/>Before</>After</' /tmp/app/index.html");
  await page.waitForFunction(() => document.getElementById('title')?.textContent === 'After', null, { timeout: 15_000 }).catch(() => {});
  check('an index.html edit reloads the page with the change', (await page.textContent('#title')) === 'After');
  await page.screenshot({ path: join(shots, '3-html-reloaded.png') });
  log('shots', shots);
} catch (err) {
  check('run', false, err?.stack ?? String(err));
  try { log('vite.log', devExec('tail -n 30 /tmp/vite.log')); } catch {}
} finally {
  await browser?.close().catch(() => {});
  tunnel?.dispose();
  if (!keep) await client.rpc(SIM.runnerId, 'session.purge', { sessionId: SESSION }).then(() => log('cleanup', `purged ${SESSION}`), (e) => log('cleanup', e.message));
  await client.close();
  console.log(failures.length ? `FAILED: ${failures.join(', ')}` : 'ALL PASSED');
  process.exit(failures.length ? 1 : 0);
}
