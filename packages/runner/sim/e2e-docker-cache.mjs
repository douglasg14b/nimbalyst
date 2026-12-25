// End-to-end check of the Docker Hub cache (README "Docker Hub cache") against its own sim:
//
//   node sim/up.mjs --cache               (project nim-runner-cache, port 8790; never the other sims)
//   node sim/e2e-docker-cache.mjs [--keep] --keep leaves the sessions and the sim running
//
// Session A's repo has a docker-in-docker dev container: its /etc/docker/daemon.json and
// `docker info` must name the mirror (through the session host's relay), and a Docker Hub
// pull in it must go through the runner's mirror. Session B (same repo, a fresh VM) pulls
// the same image from the warm cache. Then the runner is recreated with a cap below the
// cache's size so the daemon evicts the oldest blobs; a later pull in B must still work
// (the mirror fetches the missing blobs again). Session D's dev container has no dockerd:
// it starts as before. A postCreateCommand runs exactly once in A and D, also across a
// stop and restart. At the end everything is purged and the sim project is taken down.
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlClient } from '../src/client/index.ts';

const execFileAsync = promisify(execFile);
const simDir = dirname(fileURLToPath(import.meta.url));
const SIM = { port: 8790, secrets: '.secrets-cache', runnerId: 'sim-cache-runner-1', runner: 'nim-runner-cache-runner-1', compose: join(simDir, 'compose.cache.yaml') };
const A = 'e2e-cache-a';
const B = 'e2e-cache-b';
const D = 'e2e-cache-d';
const IMAGE = 'postgres:17-alpine';
const VOLUME_DIR = '/var/lib/docker/volumes/nim-registry-mirror/_data';
const BLOBS = `${VOLUME_DIR}/docker/registry/v2/blobs/sha256`;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, timeoutMs = 120_000, everyMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(everyMs);
  }
}

const clientToken = readFileSync(join(simDir, SIM.secrets, 'client.token'), 'utf8').trim();
const newClient = async () => {
  const c = new ControlClient({ requestTimeoutMs: 40 * 60_000 });
  await c.connect(`ws://localhost:${SIM.port}`, clientToken);
  return c;
};
let client = await newClient();

// Async: a long pull must not block the event loop, or the control server drops the client (no pong).
const sh = async (script) => (await execFileAsync('docker', ['exec', SIM.runner, 'sh', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
/** Runs `script` as root in a session's dev container. */
const devExec = (sid, script) => sh(`D=$(docker exec nim-host-${sid} docker ps -q --filter label=nimbalyst.devcontainer=1); exec docker exec nim-host-${sid} docker exec $D sh -c '${script.replace(/'/g, `'\\''`)}'`);
/** Every blob in the mirror's volume (the runner's engine keeps it at VOLUME_DIR), oldest first by when it was cached. */
const blobList = async () => (await sh(`for f in ${BLOBS}/*/*/data; do [ -f "$f" ] && stat -c '%.9Y %s %n' "$f"; done; true`)).split('\n').filter(Boolean).map((l) => {
  const [mtime, size, path] = l.split(' ');
  return { digest: path.split('/').at(-2), bytes: Number(size), mtime: Number(mtime) };
}).sort((a, b) => a.mtime - b.mtime || a.digest.localeCompare(b.digest));
/** digest -> bytes */
const mirrorBlobs = async () => new Map((await blobList()).map((b) => [b.digest, b.bytes]));
const mirrorLog = (since) => sh(`docker logs --since ${since} nim-registry-mirror 2>&1`);
/**
 * The mirror's "response completed" records for blobs of library/<repo>. `host` is the
 * address the client dialled (a dev container's dockerd dials the relay); the remote
 * address is docker-proxy's, the same for every session.
 */
const blobGets = (logText, repo = 'postgres') => logText.split('\n').filter((l) => l.includes('msg="response completed"') && l.includes('http.request.method=GET')).flatMap((l) => {
  const digest = new RegExp(`http\\.request\\.uri="/v2/library/${repo}/blobs/sha256:([0-9a-f]{64})[^"]*"`).exec(l)?.[1];
  return digest ? [{ digest, host: /http\.request\.host="([^"]+)"/.exec(l)?.[1], status: /http\.response\.status=(\d+)/.exec(l)?.[1] }] : [];
});
const digests = (gets) => [...new Set(gets.map((g) => g.digest))].sort();
const nowIso = () => sh('date -u +%Y-%m-%dT%H:%M:%SZ');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function runOp(sessionId, op, opArgs, input) {
  const proc = client.openProcess({ runnerId: SIM.runnerId, sessionId, op, opArgs });
  let stderr = '';
  proc.stdout.resume();
  proc.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((res, rej) => { proc.once('exit', (code, signal) => res({ code, signal })); proc.once('error', rej); });
  proc.stdin.end(input);
  const { code, signal } = await exited;
  if (code !== 0) throw new Error(`${op} ended with ${code ?? signal}: ${stderr.trim()}`);
}
const repos = [];
/** A temp repo with this devcontainer.json, pushed to the runner's mirror. */
async function makeRepo(label, devcontainer) {
  const dir = mkdtempSync(join(tmpdir(), `nim-${label}-`));
  repos.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'e2e@example.invalid');
  git(dir, 'config', 'user.name', 'e2e');
  mkdirSync(join(dir, '.devcontainer'));
  writeFileSync(join(dir, '.devcontainer', 'devcontainer.json'), JSON.stringify(devcontainer, null, 2));
  writeFileSync(join(dir, 'README.md'), `${label} ${randomBytes(4).toString('hex')}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', label);
  const commit = git(dir, 'rev-parse', 'HEAD');
  const repoId = git(dir, 'rev-list', '--max-parents=0', 'HEAD');
  git(dir, 'update-ref', `refs/nimbalyst/bases/${label}`, commit);
  git(dir, 'bundle', 'create', '-q', 'push.bundle', `refs/nimbalyst/bases/${label}`);
  const bundle = readFileSync(join(dir, 'push.bundle'));
  const blobId = createHash('sha256').update(bundle).digest('hex');
  await runOp(`e2e-cache-${label}`, 'blob.put', { blobId, offset: 0, size: bundle.length }, bundle);
  await runOp(`e2e-cache-${label}`, 'git.push', { repoId, blobId }, Buffer.alloc(0));
  return { repoId, commit };
}
async function create(sid, repo, branch) {
  const started = Date.now();
  const params = { sessionId: sid, setup: { repo: { repoId: repo.repoId, baseSha: repo.commit, branch } } };
  try {
    await client.rpc(SIM.runnerId, 'session.create', params);
  } catch (err) {
    // The sim's nested VMs resolve through public DNS, which now and then fails a lookup (ghcr.io for the feature).
    if (!/EAI_AGAIN/.test(err.message)) throw err;
    log('session', `${sid}: transient DNS failure, creating again: ${err.message.split('\n')[0]}`);
    results.dnsRetries = (results.dnsRetries ?? 0) + 1;
    await sleep(10_000);
    await client.rpc(SIM.runnerId, 'session.create', params);
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  log('session', `${sid} ready in ${seconds} s`);
  return seconds;
}
/** Recreates the sim runner with this environment and waits until it is back online. */
async function reconfigure(env) {
  log('sim', `recreate the runner with ${JSON.stringify(env)}`);
  execFileSync('docker', ['compose', '-f', SIM.compose, 'up', '-d'], { stdio: 'ignore', env: { ...process.env, ...env } });
  await client.close();
  client = await until('the control server', () => newClient(), 60_000, 2000);
  await until('the runner online', async () => (await client.listRunners()).some((r) => r.runnerId === SIM.runnerId && r.online), 180_000, 2000);
}
const pull = async (sid) => {
  const started = Date.now();
  await devExec(sid, `docker pull -q ${IMAGE}`);
  return Date.now() - started;
};
/** host:port of the relay a session's dev container dials: the session VM's address on the dev container's network. */
const relayOf = async (sid) => `${await sh(`docker exec nim-host-${sid} docker inspect --format '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' $(docker exec nim-host-${sid} docker ps -q --filter label=nimbalyst.devcontainer=1)`)}:47500`;

const dind = {
  name: 'e2e-docker-cache',
  image: 'mcr.microsoft.com/devcontainers/base:bookworm',
  features: { 'ghcr.io/devcontainers/features/docker-in-docker:2': {} },
  postCreateCommand: 'echo "postCreate $NIMBALYST_RUNNER" | sudo tee -a /var/tmp/nim-post-create >/dev/null',
};
const plain = { name: 'e2e-no-dockerd', image: 'alpine:3', postCreateCommand: 'echo "postCreate $NIMBALYST_RUNNER" >> /var/tmp/nim-post-create' };

try {
  // Right after `up.mjs --cache` the runner may still be starting, and its nested network may not resolve yet.
  await until('the runner online', async () => (await client.listRunners()).some((r) => r.runnerId === SIM.runnerId && r.online), 180_000, 2000);
  await until('DNS on the runner\'s engine', async () => (await sh('docker run --rm --entrypoint nslookup registry:2 ghcr.io >/dev/null 2>&1 && echo ok || true')) === 'ok', 180_000, 3000);
  for (const sid of [A, B, D]) await client.rpc(SIM.runnerId, 'session.purge', { sessionId: sid }).catch(() => undefined);
  // A cold cache, so session A's pull really goes to Docker Hub.
  await sh(`docker stop nim-registry-mirror >/dev/null && rm -rf ${VOLUME_DIR}/* && docker start nim-registry-mirror >/dev/null`);
  const mirror = await sh('docker inspect --format \'{{range .HostConfig.PortBindings}}{{range .}}{{.HostIp}}:{{.HostPort}}{{end}}{{end}}\' nim-registry-mirror');
  log('mirror', `nim-registry-mirror on ${mirror}`);

  const repo = await makeRepo('dind', dind);
  results.createSecondsA = await create(A, repo, 'runner/cache-a');

  // The dev container's own dockerd uses the mirror through the session host's relay.
  const daemonJson = JSON.parse(await devExec(A, 'cat /etc/docker/daemon.json'));
  const relayA = await relayOf(A);
  check('A: daemon.json names the mirror (the relay at the dev container\'s gateway) and marks it insecure', daemonJson['registry-mirrors']?.includes(`http://${relayA}`) && daemonJson['insecure-registries']?.includes(relayA), JSON.stringify(daemonJson));
  const mirrors = JSON.parse(await devExec(A, "docker info --format '{{json .RegistryConfig.Mirrors}}'"));
  check('A: docker info in the dev container lists the mirror', mirrors.some((m) => m.replace(/\/$/, '') === `http://${relayA}`), JSON.stringify(mirrors));
  const ownBridge = await devExec(A, "ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' || true");
  results.devContainerBridge = ownBridge;
  log('net', `dev container's own docker0 ${ownBridge}, runner mirror ${mirror}, relay ${relayA}`);

  let since = await nowIso();
  results.pullColdMs = await pull(A);
  const coldGets = blobGets(await mirrorLog(since));
  const afterA = await mirrorBlobs();
  check('A: the pull went through the relay to the runner\'s mirror (blob GETs for the relay\'s address, answered 200, now cached)',
    coldGets.length > 0 && coldGets.every((g) => g.status === '200' && g.host === relayA) && coldGets.every((g) => afterA.has(g.digest)),
    `${digests(coldGets).length} blobs requested via ${[...new Set(coldGets.map((g) => g.host))].join(',')}, ${afterA.size} blobs cached`);
  results.pulledBlobs = digests(coldGets).length;

  results.createSecondsB = await create(B, repo, 'runner/cache-b');
  const relayB = await relayOf(B);
  since = await nowIso();
  results.pullCachedMs = await pull(B);
  const warmGets = blobGets(await mirrorLog(since));
  const afterB = await mirrorBlobs();
  check('B: the same pull in a fresh session was served by the mirror from its cache (same blobs, none new)',
    JSON.stringify(digests(warmGets)) === JSON.stringify(digests(coldGets)) && warmGets.every((g) => g.status === '200' && g.host === relayB) && afterB.size === afterA.size,
    `${digests(warmGets).length} blobs requested via ${[...new Set(warmGets.map((g) => g.host))].join(',')}, ${afterB.size} blobs cached`);
  log('timing', `${IMAGE}: cold ${results.pullColdMs} ms, cached ${results.pullCachedMs} ms`);

  // A dev container without dockerd starts as before; postCreateCommand runs exactly once.
  const plainRepo = await makeRepo('plain', plain);
  since = await nowIso();
  results.createSecondsD = await create(D, plainRepo, 'runner/cache-d');
  // Reported, not asserted: the session VM's own dockerd pulls D's image (alpine:3) through the mirror too.
  const alpineGets = blobGets(await mirrorLog(since), 'alpine');
  results.alpineBlobsViaMirror = alpineGets.map((g) => `${g.digest.slice(0, 12)} ${g.status} via ${g.host}`);
  log('alpine', `session VM dockerd pulled alpine:3 blobs through the mirror: ${JSON.stringify(results.alpineBlobsViaMirror)}`);
  check('D: a dev container without dockerd starts, and gets no daemon.json', (await devExec(D, 'test -e /etc/docker/daemon.json && echo yes || echo no')) === 'no');
  for (const sid of [A, D]) {
    const ran = await devExec(sid, 'cat /var/tmp/nim-post-create');
    check(`${sid === A ? 'A' : 'D'}: postCreateCommand ran exactly once, with NIMBALYST_RUNNER=1`, ran === 'postCreate 1', JSON.stringify(ran));
  }
  await client.rpc(SIM.runnerId, 'session.stop', { sessionId: D });
  await create(D, plainRepo, 'runner/cache-d');
  check('D: still once after a stop and restart', (await devExec(D, 'cat /var/tmp/nim-post-create')) === 'postCreate 1');

  // Eviction: a cap of exactly the newer half's bytes, so the daemon must evict exactly the older half (oldest first) and stop there.
  const listed = await blobList();
  const keepFrom = Math.floor(listed.length / 2);
  const expectedEvicted = listed.slice(0, keepFrom).map((b) => b.digest).sort();
  const total = listed.reduce((n, b) => n + b.bytes, 0);
  const capBytes = listed.slice(keepFrom).reduce((n, b) => n + b.bytes, 0);
  const capGb = (capBytes / 1e9).toFixed(9);
  since = await nowIso();
  await reconfigure({ REGISTRY_CACHE_MAX_GB: capGb, REGISTRY_CACHE_INTERVAL_MS: '5000' });
  // The daemon logs to the sim runner container's stdout, on this machine's engine.
  const daemonLog = async () => (await execFileAsync('docker', ['logs', '--since', since, SIM.runner], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;
  const evictedLine = await until('the eviction log line', async () => (await daemonLog()).split('\n').find((l) => l.includes('registry cache: evicted')), 120_000, 2000);
  const afterEviction = await mirrorBlobs();
  const evicted = listed.map((b) => b.digest).filter((d) => !afterEviction.has(d)).sort();
  const left = [...afterEviction.values()].reduce((n, b) => n + b, 0);
  log('evict', evictedLine);
  check('the daemon evicted exactly the older half (oldest first), stopped at the cap, and logged it (over_cap)',
    JSON.stringify(evicted) === JSON.stringify(expectedEvicted) && left === capBytes && /\(over_cap\)/.test(evictedLine) && evictedLine.includes(`freedBytes=${total - capBytes}`),
    `${evicted.length} of ${listed.length} blobs evicted (expected ${expectedEvicted.length}), ${total} -> ${left} bytes, cap ${capBytes} bytes`);
  results.eviction = { blobsBefore: listed.length, blobsEvicted: evicted.length, bytesBefore: total, bytesAfter: left, capBytes, log: evictedLine.replace(/^\S+ /, '') };
  const running = await sh('docker inspect --format {{.State.Running}} nim-registry-mirror');
  check('the mirror runs again after the eviction', running === 'true');

  // Back to the default cap, then pull again in B after removing the image: the mirror refetches.
  await reconfigure({ REGISTRY_CACHE_MAX_GB: '30', REGISTRY_CACHE_INTERVAL_MS: '3600000' });
  await create(B, repo, 'runner/cache-b');
  const bMirrors = JSON.parse(await devExec(B, "docker info --format '{{json .RegistryConfig.Mirrors}}'"));
  check('B: after its VM restarted, the dev container\'s dockerd still uses the mirror', bMirrors.length === 1 && bMirrors[0].includes(':47500'), JSON.stringify(bMirrors));
  await devExec(B, `docker rmi -f ${IMAGE} >/dev/null`);
  since = await nowIso();
  results.pullAfterEvictionMs = await pull(B);
  const refetched = blobGets(await mirrorLog(since));
  const afterRefetch = await mirrorBlobs();
  const evictedPulled = evicted.filter((d) => refetched.some((g) => g.digest === d));
  check('B: a pull after the eviction works through the mirror, which fetched the evicted blobs again',
    evictedPulled.length > 0 && refetched.every((g) => g.status === '200') && evictedPulled.every((d) => afterRefetch.has(d)),
    `${evictedPulled.length} evicted blobs requested again, all back in the cache: ${evictedPulled.every((d) => afterRefetch.has(d))}`);
} catch (err) {
  check('run', false, err?.stack ?? String(err));
} finally {
  if (!keep) {
    for (const sid of [A, B, D]) {
      try {
        await client.rpc(SIM.runnerId, 'session.purge', { sessionId: sid });
        log('cleanup', `purged ${sid}`);
      } catch (err) {
        log('cleanup', `purge ${sid} failed: ${err.message}`);
      }
    }
  }
  await client.close();
  for (const dir of repos) rmSync(dir, { recursive: true, force: true });
  if (!keep) {
    execFileSync('docker', ['compose', '-f', SIM.compose, 'down', '-v'], { stdio: 'ignore' });
    log('cleanup', 'took the nim-runner-cache project down (containers and volumes)');
  }
  console.log(JSON.stringify(results, null, 2));
  console.log(failures.length ? `FAILED: ${failures.join(', ')}` : 'ALL PASSED');
  process.exit(failures.length ? 1 : 0);
}
