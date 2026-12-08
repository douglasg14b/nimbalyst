// End-to-end check of port forwarding (README "Ports") against its own sim:
//
//   node sim/up.mjs --ports          (project nim-runner-ports, port 8789; never the other sims)
//   node sim/e2e-ports.mjs [--keep]  --keep leaves the session and its servers running
//
// Starts servers inside a session's dev container the way an agent would (detached,
// one bound to ::1 only), then drives the desktop's SessionPortTunnel through the
// control server: session.ports, HTTP to localhost, a 5 MiB download and an 8 MiB
// upload checked by sha256, 50 parallel connections, server-sent events, an HTTP
// upgrade echoed both ways (what an HMR WebSocket needs), a slow reader, a port
// nobody listens on, the idle close, and the kill when the desktop goes away.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlClient, SessionPortTunnel } from '../src/client/index.ts';

const simDir = dirname(fileURLToPath(import.meta.url));
const SIM = { port: 8789, secrets: '.secrets-ports', runnerId: 'sim-ports-runner-1', runnerContainer: 'nim-runner-ports-runner-1' };
const SESSION = 'e2e-ports';
const keep = process.argv.includes('--keep');
const t0 = Date.now();
const log = (tag, ...rest) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s ${tag}]`, ...rest);
const results = {};
const failures = [];
function check(name, ok, detail) {
  results[name] = ok ? 'ok' : `FAILED ${detail ?? ''}`.trim();
  log(ok ? 'ok' : 'FAIL', name, detail ?? '');
  if (!ok) failures.push(name);
}

const clientToken = readFileSync(join(simDir, SIM.secrets, 'client.token'), 'utf8').trim();
const newClient = async () => {
  const c = new ControlClient({ requestTimeoutMs: 20 * 60_000 });
  await c.connect(`ws://localhost:${SIM.port}`, clientToken);
  return c;
};
let client = await newClient();

/** Runs `script` with sh inside the session's dev container, as its user. */
function devExec(script, { detach = false, input } = {}) {
  const inner = `H=$(docker ps -q --filter label=nimbalyst.session=${SESSION}); D=$(docker exec $H docker ps -q --filter label=nimbalyst.devcontainer=1); exec docker exec ${input ? '-i' : ''} $H docker exec ${detach ? '-d' : ''} ${input ? '-i' : ''} $D sh -c "$1"`;
  return execFileSync('docker', ['exec', ...(input ? ['-i'] : []), SIM.runnerContainer, 'sh', '-c', inner, 'sh', script], { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 }).trim();
}

const SERVER = `
const http = require('http');
const crypto = require('crypto');
const big = crypto.randomBytes(5 * 1024 * 1024);
const bigSha = crypto.createHash('sha256').update(big).digest('hex');
const app = http.createServer((q, r) => {
  if (q.url === '/big') { r.setHeader('x-sha256', bigSha); r.end(big); return; }
  if (q.url === '/sse') {
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0;
    const t = setInterval(() => { r.write('data: ' + i++ + '\\n\\n'); if (i === 5) { clearInterval(t); r.end(); } }, 100);
    return;
  }
  if (q.method === 'POST') {
    const h = crypto.createHash('sha256'); let n = 0;
    q.on('data', (d) => { h.update(d); n += d.length; });
    q.on('end', () => r.end(JSON.stringify({ n, sha256: h.digest('hex') })));
    return;
  }
  r.setHeader('content-type', 'text/html');
  r.end('<!doctype html><title>runner preview</title><h1 id="title">Hello from the runner</h1>');
});
app.on('upgrade', (req, sock) => {
  sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: echo\\r\\nConnection: Upgrade\\r\\n\\r\\n');
  sock.pipe(sock);
});
app.listen(5173, '::1');
http.createServer((q, r) => r.end('any-interface')).listen(3000, '0.0.0.0');
`;

function get(port, path, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host: `localhost:${port}` } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, timeoutMs = 30_000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(250);
  }
}
const openChannel = () => client.openProcess({ runnerId: SIM.runnerId, sessionId: SESSION, op: 'port.forward' });

try {
  const tc = Date.now();
  const info = await client.rpc(SIM.runnerId, 'session.create', { sessionId: SESSION });
  log('session', `${SESSION} ready in ${((Date.now() - tc) / 1000).toFixed(1)} s, dev container ${info.containerId.slice(0, 12)}`);

  devExec('cat > /tmp/nim-e2e-server.js', { input: SERVER });
  devExec('nohup setsid node /tmp/nim-e2e-server.js > /tmp/nim-e2e-server.log 2>&1 < /dev/null &', { detach: true });

  const listed = await until('the servers to listen', async () => {
    const { ports } = await client.rpc(SIM.runnerId, 'session.ports', { sessionId: SESSION });
    return ports.some((p) => p.port === 5173) && ports.some((p) => p.port === 3000) ? ports : null;
  });
  log('ports', JSON.stringify(listed));
  const p5173 = listed.find((p) => p.port === 5173);
  check('session.ports lists the ::1-only server with its process', p5173.address === '::1' && p5173.process === 'node nim-e2e-server.js', JSON.stringify(p5173));
  check('session.ports lists the 0.0.0.0 server', listed.some((p) => p.port === 3000 && p.address === '0.0.0.0'));

  const tunnel = new SessionPortTunnel({ openChannel, hosts: ['127.0.0.1', '::1'] });
  const problems = [];
  tunnel.on('problem', (p) => problems.push(p));
  const fwd = await tunnel.forward(5173);
  log('forward', JSON.stringify(fwd));

  let t = Date.now();
  const page = await get(fwd.localPort, '/');
  const firstMs = Date.now() - t;
  check('the page loads through the tunnel (first request opens the channel)', page.status === 200 && page.body.toString().includes('Hello from the runner'), `${firstMs} ms`);
  results.firstRequestMs = firstMs;

  const times = [];
  for (let i = 0; i < 20; i++) {
    t = Date.now();
    await get(fwd.localPort, '/');
    times.push(Date.now() - t);
  }
  times.sort((a, b) => a - b);
  results.newConnectionMs = { p50: times[10], max: times[19] };
  log('latency', `new connection + request on the open channel: p50 ${times[10]} ms, max ${times[19]} ms`);

  t = Date.now();
  const big = await get(fwd.localPort, '/big');
  const bigMs = Date.now() - t;
  check('a 5 MiB download arrives intact', big.body.length === 5 * 1024 * 1024 && sha(big.body) === big.headers['x-sha256'], `${bigMs} ms, ${(5 / (bigMs / 1000)).toFixed(1)} MiB/s`);
  results.downloadMiBps = +(5 / (bigMs / 1000)).toFixed(1);

  const upload = randomBytes(8 * 1024 * 1024);
  t = Date.now();
  const posted = JSON.parse((await get(fwd.localPort, '/upload', { method: 'POST', body: upload })).body.toString());
  check('an 8 MiB upload arrives intact', posted.n === upload.length && posted.sha256 === sha(upload), `${Date.now() - t} ms`);

  t = Date.now();
  const many = await Promise.all([...Array(50).keys()].map(() => get(fwd.localPort, '/')));
  check('50 parallel connections all answer', many.every((r) => r.status === 200 && r.body.toString().includes('Hello')), `${Date.now() - t} ms`);

  const sse = (await get(fwd.localPort, '/sse')).body.toString();
  check('server-sent events stream through', sse === [0, 1, 2, 3, 4].map((i) => `data: ${i}\n\n`).join(''), JSON.stringify(sse));

  const echoed = await new Promise((resolve, reject) => {
    const s = net.connect({ port: fwd.localPort, host: '127.0.0.1' });
    let buf = '';
    let upgraded = false;
    s.on('error', reject);
    s.on('data', (d) => {
      buf += d;
      if (!upgraded && buf.includes('\r\n\r\n')) {
        upgraded = buf.startsWith('HTTP/1.1 101');
        buf = buf.slice(buf.indexOf('\r\n\r\n') + 4);
        s.write('ping-1');
        setTimeout(() => s.write('ping-2'), 200);
      }
      if (buf === 'ping-1ping-2') { s.end(); resolve({ upgraded, buf }); }
    });
    s.write(`GET /hmr HTTP/1.1\r\nHost: localhost:${fwd.localPort}\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n`);
  });
  check('an upgraded connection carries bytes both ways (HMR WebSocket shape)', echoed.upgraded && echoed.buf === 'ping-1ping-2');

  // Slow reader: take 64 KiB, stall 3 s (flow control holds the rest on the runner), then read the rest.
  const slow = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: fwd.localPort, path: '/big', agent: false }, (res) => {
      const chunks = [];
      let n = 0;
      let paused = false;
      res.on('data', (d) => {
        chunks.push(d);
        n += d.length;
        if (!paused && n >= 64 * 1024) {
          paused = true;
          res.pause();
          setTimeout(() => res.resume(), 3000);
        }
      });
      res.on('end', () => resolve({ body: Buffer.concat(chunks), sha: res.headers['x-sha256'] }));
    });
    req.on('error', reject);
  });
  check('a reader that stalls for 3 s still gets the whole download', slow.body.length === 5 * 1024 * 1024 && sha(slow.body) === slow.sha);

  const fwd3000 = await tunnel.forward(3000);
  check('a second port on the same channel', (await get(fwd3000.localPort, '/')).body.toString() === 'any-interface');

  const fwdDead = await tunnel.forward(4999);
  const dead = await get(fwdDead.localPort, '/').then(() => 'answered', (e) => e.code ?? e.message);
  await until('the problem event', () => problems.some((p) => p.remotePort === 4999));
  check('a port nobody listens on fails the local connection and reports why', dead !== 'answered' && problems.some((p) => /ECONNREFUSED/.test(p.message)), `${dead}; ${JSON.stringify(problems.at(-1))}`);

  // The idle-stop policy counts a session's open channels and live processes; both must see the forward.
  const state = await (await fetch(`http://localhost:${SIM.port}/v1/state`, { headers: { authorization: `Bearer ${clientToken}` } })).json();
  const onRunner = await client.rpc(SIM.runnerId, 'session.get', { sessionId: SESSION });
  check('the open forward counts as an open channel and a live process (no idle stop under it)', state.sessions.openChannels >= 1 && onRunner.processes.length === 1, JSON.stringify({ openChannels: state.sessions.openChannels, processes: onRunner.processes.length }));
  tunnel.dispose();

  // Idle close: with no connections the channel closes after emptyMs, and the runner process ends.
  const idle = new SessionPortTunnel({ openChannel, hosts: ['127.0.0.1'], emptyMs: 3000 });
  const fwdIdle = await idle.forward(5173, 0);
  await get(fwdIdle.localPort, '/');
  check('the idle tunnel channel closes by itself', await until('the idle close', () => !idle.channelOpen, 15_000).then(() => true, () => false));
  const procsAfterIdle = await until('the forward process to end', async () => {
    const s = await client.rpc(SIM.runnerId, 'session.get', { sessionId: SESSION });
    return s.processes.length === 0 ? s.processes : null;
  }, 15_000).then(() => 0, () => -1);
  check('no process is left on the runner after the idle close', procsAfterIdle === 0);
  idle.dispose();

  // The desktop goes away mid-connection: the runner kills the forward (a TCP stream cannot resume).
  const gone = new SessionPortTunnel({ openChannel, hosts: ['127.0.0.1'] });
  const fwdGone = await gone.forward(5173, 0);
  const held = net.connect({ port: fwdGone.localPort, host: '127.0.0.1' });
  held.on('error', () => {});
  held.write(`GET /hmr HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n`);
  await until('the held connection to open on the runner', async () => {
    const s = await client.rpc(SIM.runnerId, 'session.get', { sessionId: SESSION });
    return s.processes.length > 0;
  });
  // Port mux helpers running in the session host (the node process whose last argument is nim-mux).
  const helperCount = () => execFileSync('docker', ['exec', SIM.runnerContainer, 'sh', '-c',
    `H=$(docker ps -q --filter label=nimbalyst.session=${SESSION}); docker exec $H sh -c 'for p in /proc/[0-9]*; do tr "\\000" " " < $p/cmdline 2>/dev/null; echo; done' | grep -c " nim-mux $" || true`,
  ], { encoding: 'utf8' }).trim();
  const helpersBefore = helperCount();
  await client.close();
  client = await newClient();
  const left = await until('the runner to kill the detached forward', async () => {
    const s = await client.rpc(SIM.runnerId, 'session.get', { sessionId: SESSION });
    return s.processes.length === 0 ? 'none' : null;
  }, 20_000).then((v) => v, () => 'still running');
  check('the runner kills the forward when the desktop goes away', left === 'none');
  // Killing the daemon's local `docker exec` must also end the helper inside the session host.
  const helpersAfter = await until('the helper to exit in the session host', () => (helperCount() === '0' ? '0' : null), 15_000)
    .then((v) => v, () => helperCount());
  check('the port mux helper runs in the session host while forwarding, and is gone after the detach', helpersBefore === '1' && helpersAfter === '0', `before ${helpersBefore}, after ${helpersAfter}`);
  held.destroy();
  gone.dispose();
} catch (err) {
  check('run', false, err?.stack ?? String(err));
} finally {
  if (!keep) {
    try {
      await client.rpc(SIM.runnerId, 'session.purge', { sessionId: SESSION });
      log('cleanup', `purged ${SESSION}`);
    } catch (err) {
      log('cleanup', `purge failed: ${err.message}`);
    }
  }
  await client.close();
  console.log(JSON.stringify(results, null, 2));
  console.log(failures.length ? `FAILED: ${failures.join(', ')}` : 'ALL PASSED');
  process.exit(failures.length ? 1 : 0);
}
