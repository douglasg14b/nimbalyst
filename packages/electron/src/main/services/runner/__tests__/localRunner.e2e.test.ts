// @vitest-environment node
/**
 * The local runner against this machine's real Docker engine: set up, a session
 * with a real Claude turn, stop and start, then removal with its data. Opt-in,
 * since it creates the real `nimbalyst-local-*` containers and volumes (and
 * removes them at the end) and takes minutes on a cold engine:
 *
 *   NIMBALYST_LOCAL_RUNNER_E2E=1 \
 *   NIMBALYST_LOCAL_RUNNER_CONTROL_IMAGE=<image> NIMBALYST_LOCAL_RUNNER_IMAGE=<image> \
 *   npx vitest run src/main/services/runner/__tests__/localRunner.e2e.test.ts
 *
 * The Claude turn runs only when ~/.nimbalyst-remote-proof/oauth-token exists
 * (read and passed to the CLI's environment, never printed).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ControlClient } from '@nimbalyst/runner/client';
import { connectDockerEngine, dockerEndpoints } from '../local/dockerEngine';
import { LocalRunnerManager } from '../local/localRunner';
import { LOCAL_RUNNER_ID } from '../runnerMetadata';

const enabled = process.env.NIMBALYST_LOCAL_RUNNER_E2E === '1';
const log = (message: string) => console.log(`[local-runner e2e ${new Date().toISOString().slice(11, 19)}] ${message}`);

describe.skipIf(!enabled)('local runner on this machine\'s Docker', () => {
  it('sets up, runs a session, stops, starts and removes', async () => {
    const engine = await connectDockerEngine(dockerEndpoints({
      env: process.env, homedir: os.homedir(), platform: process.platform, readFile: (f) => fs.readFileSync(f, 'utf8'),
    }));
    log(`engine ${engine.label}: ${JSON.stringify(await engine.facts())}`);
    let budgetBytes = 40e9;
    const manager = new LocalRunnerManager({
      engine: async () => engine,
      options: () => ({
        controlImage: process.env.NIMBALYST_LOCAL_RUNNER_CONTROL_IMAGE!,
        runnerImage: process.env.NIMBALYST_LOCAL_RUNNER_IMAGE!,
        budgetBytes,
        registryCache: true,
      }),
      log: { info: log, warn: log, error: log },
    });
    manager.onChange(() => { /* progress is logged by the manager */ });

    try {
      await manager.setUp();
      const status = await manager.status();
      log(`set up: running=${status.running} url=${status.controlUrl}`);
      expect(status).toMatchObject({ setUp: true, running: true, changePending: false });

      const target = (await manager.target({ start: false }))!;
      const client = new ControlClient({ requestTimeoutMs: 40 * 60_000 });
      await client.connect(target.url, target.token);
      const runners = await client.listRunners();
      log(`runners ${JSON.stringify(runners.map((r) => ({ id: r.runnerId, online: r.online, capacity: r.capacity })))}`);
      expect(runners.find((r) => r.runnerId === LOCAL_RUNNER_ID)?.online).toBe(true);

      const sessionId = 'e2e-local-1';
      const started = Date.now();
      // What a turn sends (RunnerService), without a repo: the default dev image. The control server allows 30 min.
      const { session: info } = await client.controlRpc('session.ensure', { sessionId, runnerId: LOCAL_RUNNER_ID }, { timeoutMs: 40 * 60_000 });
      log(`session created in ${Math.round((Date.now() - started) / 1000)} s, cwd ${info.workspaceDir}`);

      const tokenFile = path.join(os.homedir(), '.nimbalyst-remote-proof', 'oauth-token');
      if (fs.existsSync(tokenFile)) {
        const process_ = client.openProcess({
          runnerId: LOCAL_RUNNER_ID,
          sessionId,
          args: ['-p', 'Reply with exactly the text: local-runner-ok', '--output-format', 'text'],
          env: { CLAUDE_CODE_OAUTH_TOKEN: fs.readFileSync(tokenFile, 'utf8').trim() },
          cwd: info.workspaceDir,
        });
        process_.stdin.end();
        let out = '';
        process_.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
        let err = '';
        process_.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
        const code = await new Promise<number | null>((resolve) => process_.once('exit', (c) => resolve(c)));
        log(`claude exited ${code}: ${out.trim().slice(0, 200)}${err ? ` (stderr ${err.trim().slice(0, 300)})` : ''}`);
        if (/usage limit|hit your .*limit/i.test(out)) {
          // The CLI ran in the dev container and reached Claude; the account is out of usage.
          log('the token\'s account is at its usage limit; the CLI reached Claude, the turn did not complete');
        } else {
          expect(code).toBe(0);
          expect(out).toContain('local-runner-ok');
        }
      } else {
        log('no oauth token file; skipping the Claude turn');
      }

      await client.controlRpc('session.purge', { sessionId, reason: 'e2e' });
      await client.close();

      await manager.stop();
      expect(await manager.target({ start: false })).toBeNull();
      const again = await manager.target({ start: true });
      expect(again?.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/connect$/);
      log(`restarted at ${again?.url}`);

      // A raised budget recreates the containers on the next start, and the store grows with it (100G -> 224G).
      const storeTotal = async (target: { url: string; token: string }) => {
        const c = new ControlClient();
        await c.connect(target.url, target.token);
        const store = (await c.controlRpc('state.runners', {})).find((r) => r.runnerId === LOCAL_RUNNER_ID)?.store;
        await c.close();
        return store?.total ?? 0;
      };
      const before = await storeTotal(again!);
      budgetBytes = 120e9;
      expect((await manager.status()).changePending).toBe(true);
      await manager.stop();
      const grown = (await manager.target({ start: true }))!;
      // The runner reports its store with the inventory, which follows the hello.
      let after = 0;
      for (let i = 0; i < 30 && after <= before; i++) {
        after = await storeTotal(grown);
        if (after <= before) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      log(`store ${Math.round(before / 2 ** 30)} GiB -> ${Math.round(after / 2 ** 30)} GiB`);
      expect(after).toBeGreaterThan(before * 2);
    } finally {
      const removed = await manager.remove({ deleteData: true, force: true });
      log(`removed: ${JSON.stringify(removed)}`);
    }
  }, 45 * 60_000);
});
