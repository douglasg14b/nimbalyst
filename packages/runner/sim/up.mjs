// Generates local-only tokens for the simulation (once) and starts it.
//   node sim/up.mjs            build + start (compose.yaml, project nim-runner-sim, port 8787)
//   node sim/up.mjs --no-build start only
//   node sim/up.mjs --bases    the revision 4 sim (compose.bases.yaml, project nim-runner-bases,
//                              port 8788, secrets in sim/.secrets-bases/)
// Prints nothing secret. The desktop-side token is in <secrets>/client.token.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const simDir = dirname(fileURLToPath(import.meta.url));
const bases = process.argv.includes('--bases');
const sim = bases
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

const args = ['compose', '-f', join(simDir, sim.compose), 'up', '-d'];
if (!process.argv.includes('--no-build')) args.push('--build');
execFileSync('docker', args, { stdio: 'inherit' });
console.log(`[sim] control server on ws://localhost:${sim.port}/v1/connect, runner ${sim.runnerId}`);
