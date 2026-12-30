// Generates local-only tokens for the simulation (once) and starts it.
//   node sim/up.mjs            build + start (compose.yaml, project nim-runner-sim, port 8787)
//   node sim/up.mjs --no-build start only
//   node sim/up.mjs --bases    the sim for prebuilt environments (compose.bases.yaml, project nim-runner-bases,
//                              port 8788, secrets in sim/.secrets-bases/)
//   node sim/up.mjs --ports    a third copy of it for sim/e2e-ports.mjs (project nim-runner-ports,
//                              port 8789, secrets in sim/.secrets-ports/)
//   node sim/up.mjs --cache    the Docker Hub cache sim for sim/e2e-docker-cache.mjs (compose.cache.yaml,
//                              project nim-runner-cache, port 8790, secrets in sim/.secrets-cache/)
// Prints nothing secret. The desktop-side token is in <secrets>/client.token.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildHost } from '../../runner-host/build.mjs';

const simDir = dirname(fileURLToPath(import.meta.url));
const ports = process.argv.includes('--ports');
const cache = process.argv.includes('--cache');
const bases = ports || cache || process.argv.includes('--bases');
const sim = cache
  ? { compose: 'compose.cache.yaml', secrets: '.secrets-cache', runnerId: 'sim-cache-runner-1', port: 8790 }
  : ports
  ? { compose: 'compose.bases.yaml', project: 'nim-runner-ports', secrets: '.secrets-ports', runnerId: 'sim-ports-runner-1', port: 8789 }
  : bases
    ? { compose: 'compose.bases.yaml', secrets: '.secrets-bases', runnerId: 'sim-bases-runner-1', port: 8788 }
    : { compose: 'compose.yaml', secrets: '.secrets', runnerId: 'sim-runner-1', port: 8787 };
const secrets = join(simDir, sim.secrets);
const controlConfigPath = join(secrets, 'control.json');

if (!existsSync(controlConfigPath)) {
  mkdirSync(secrets, { recursive: true });
  const clientToken = randomBytes(24).toString('base64url');
  const runnerToken = randomBytes(24).toString('base64url');
  writeFileSync(controlConfigPath, JSON.stringify({
    port: 8787,
    clientTokens: [clientToken],
    runnerTokens: { [runnerToken]: { runnerId: sim.runnerId } },
    // The bases e2e calls session.create directly through the rpc passthrough; a cold dev container takes minutes.
    ...(bases ? { rpcTimeoutMs: 40 * 60_000 } : {}),
  }, null, 2));
  writeFileSync(join(secrets, 'runner.env'), `RUNNER_TOKEN=${runnerToken}\n`);
  writeFileSync(join(secrets, 'client.token'), clientToken);
  console.log(`[sim] generated tokens in sim/${sim.secrets}/`);
}

const args = ['compose', ...(sim.project ? ['-p', sim.project] : []), '-f', join(simDir, sim.compose), 'up', '-d'];
if (!process.argv.includes('--no-build')) {
  await buildHost();
  args.push('--build');
}
const env = sim.project ? { ...process.env, SIM_PORT: String(sim.port), SIM_SECRETS: sim.secrets, SIM_RUNNER_NAME: sim.runnerId } : process.env;
execFileSync('docker', args, { stdio: 'inherit', env });
console.log(`[sim] control server on ws://localhost:${sim.port}/v1/connect, runner ${sim.runnerId}`);
