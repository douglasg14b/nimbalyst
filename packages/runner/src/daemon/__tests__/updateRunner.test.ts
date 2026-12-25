// @vitest-environment node
// installer/update-runner.sh as a whole, on folders in place of its fixed paths, with real
// signatures and stand-ins for root, the downloads, systemd and the installer.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RunnerUpdateStatus } from '../../protocol/messages.ts';

const script = readFileSync(new URL('../../../installer/update-runner.sh', import.meta.url), 'utf8');
const BASE = 'http://localhost/releases';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A runner on 1.0.0 whose daemon runs `running` processes, and a signed release `latest`. */
function runner({ running = 0, latest = '1.1.0', idleWait = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nim-update-'));
  dirs.push(root);
  const at = (...parts: string[]) => join(root, ...parts);
  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(join(at(path), '..'), { recursive: true });
    writeFileSync(at(path), text);
    chmodSync(at(path), mode);
  };
  const setHook = (name: 'on-upgrade' | 'on-restart' | 'on-check', commands: string) => write(name, commands);
  const hook = (name: string) => `if [ -f "${root}/${name}" ]; then . "${root}/${name}"; fi\n`;

  /** What the daemon writes; shell, so that a stand-in can write it too. */
  const daemon = (version: string, processes: number, connected = true) =>
    `printf '{"version":"%s","connected":%s,"runningProcesses":%s,"activeRpcs":0,"updatedAt":"%s"}' "${version}" ${connected} ${processes} "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${root}/run/status.json"\n`;
  mkdirSync(at('run'));
  execFileSync('sh', ['-c', daemon('1.0.0', running)]);

  const release = (dir: string, version: string) => {
    write(join(dir, 'VERSION'), `${version}\n`);
    write(join(dir, 'installer', 'install-runner.sh'), `#!/bin/sh\necho "upgrade ${version}" >> "${root}/events"\n${hook('on-upgrade')}`, 0o755);
  };
  release('opt/releases/1.0.0', '1.0.0');
  symlinkSync(at('opt/releases/1.0.0'), at('opt/current'));

  const name = `nimbalyst-runner-${latest}`;
  release(join('build', name), latest);
  mkdirSync(at('published'));
  execFileSync('tar', ['-czf', at('published', `${name}.tar.gz`), '-C', at('build'), name]);
  const bundle = readFileSync(at('published', `${name}.tar.gz`));
  write('published/runner-manifest.json', JSON.stringify({
    version: latest,
    bundle: { name: `${name}.tar.gz`, url: `${BASE}/runner-v${latest}/${name}.tar.gz`, sha256: createHash('sha256').update(bundle).digest('hex'), size: bundle.length },
  }));
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', at('key')]);
  execFileSync('ssh-keygen', ['-Y', 'sign', '-f', at('key'), '-n', 'nimbalyst-runner-release', at('published/runner-manifest.json')], { stdio: 'pipe' });
  write('etc/release-signers', `runner-release ${readFileSync(at('key.pub'), 'utf8')}`);
  write('etc/runner.env', `STATUS_FILE=${at('run/status.json')}\n`);

  write('bin/id', '#!/bin/sh\necho 0\n', 0o755);
  write('bin/curl', `#!/bin/bash
for url; do :; done
while [ "$1" != -o ]; do shift; done
echo "fetch \${url##*/}" >> "${root}/events"
[ "\${url##*.}" != sig ] || { ${hook('on-check')} :; }
cp "${root}/published/\${url##*/}" "$2"
`, 0o755);
  write('bin/systemctl', `#!/bin/sh
version="$(cat "${root}/opt/current/VERSION")"
echo "$1 $version" >> "${root}/events"
${daemon('$version', 0, true)}${hook('on-restart')}`, 0o755);
  write('update-runner.sh', script.replaceAll('/opt/nimbalyst-runner', at('opt')).replaceAll('/etc/nimbalyst-runner', at('etc')).replaceAll('/var/lib/nimbalyst-runner/update', at('update')), 0o755);

  return {
    at, setHook, daemon,
    askForce: () => write('update/force', ''),
    forceCommand: `: > "${root}/update/force"\n`,
    run: () => {
      rmSync(at('events'), { force: true });
      const r = spawnSync(at('update-runner.sh'), {
        encoding: 'utf8',
        env: {
          PATH: `${at('bin')}:${process.env.PATH}`, NIMBALYST_RUNNER_RELEASE_BASE: BASE,
          NIMBALYST_RUNNER_UPDATE_HEALTH_TIMEOUT: '2', NIMBALYST_RUNNER_UPDATE_IDLE_WAIT: String(idleWait), NIMBALYST_RUNNER_UPDATE_POLL: '1',
        },
      });
      const events = existsSync(at('events')) ? readFileSync(at('events'), 'utf8').trim().split('\n') : [];
      return { code: r.status, out: r.stdout + r.stderr, did: events.filter((e) => !e.startsWith('fetch')), fetched: events.filter((e) => e.startsWith('fetch')).length, events };
    },
    status: () => JSON.parse(readFileSync(at('update/status.json'), 'utf8')) as RunnerUpdateStatus,
    current: () => basename(readlinkSync(at('opt/current'))),
    forced: () => existsSync(at('update/force')),
  };
}

const tools = spawnSync('sh', ['-c', 'command -v bash jq flock ssh-keygen tar sha256sum']).status === 0;

describe.skipIf(process.platform !== 'linux' || !tools)('update-runner.sh', { timeout: 30_000 }, () => {
  it('installs a newer release while the runner is idle, and says so', () => {
    const r = runner();
    r.setHook('on-check', `cp "${r.at('update/status.json')}" "${r.at('checking.json')}"\n`);
    const ran = r.run();
    expect(ran, ran.out).toMatchObject({ code: 0, did: ['upgrade 1.1.0', 'restart 1.1.0'] });
    expect(JSON.parse(readFileSync(r.at('checking.json'), 'utf8'))).toMatchObject({ state: 'checking' });
    expect(r.status()).toEqual({ state: 'updated', message: 'Updated to version 1.1.0.', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), version: '1.1.0' });
    expect(r.current()).toBe('1.1.0');

    expect(r.run()).toMatchObject({ code: 0, did: [] });
    expect(r.status()).toMatchObject({ state: 'current', message: 'Version 1.1.0 is the newest.', version: '1.1.0' });
  });

  it('waits while something runs; a request to not wait downloads and verifies first, then goes ahead, and is used up', () => {
    const r = runner({ running: 2 });
    expect(r.run()).toMatchObject({ code: 0, did: [] });
    expect(r.status()).toMatchObject({ state: 'waiting', message: 'Version 1.1.0 is ready and is installed once nothing runs (2 processes are running).', version: '1.1.0' });
    expect(r.current()).toBe('1.0.0');

    r.askForce();
    // The new version finds the runner busy again right before the restart.
    r.setHook('on-upgrade', r.daemon('1.0.0', 1));
    const ran = r.run();
    expect(ran, ran.out).toMatchObject({ code: 0, did: ['upgrade 1.1.0', 'restart 1.1.0'] });
    expect(ran.events[0]).toBe('fetch runner-manifest.json');
    expect(r.status()).toMatchObject({ state: 'updated' });
    expect(r.forced()).toBe(false);
  });

  it('takes a request that arrives while it waits for the restart, or that another run left it with', () => {
    const r = runner({ idleWait: 60 });
    r.setHook('on-upgrade', `${r.daemon('1.0.0', 1)}(sleep 1; ${r.forceCommand}) >/dev/null 2>&1 &\n`);
    const ran = r.run();
    expect(ran, ran.out).toMatchObject({ code: 0, did: ['upgrade 1.1.0', 'restart 1.1.0'] });

    const pending = runner();
    pending.setHook('on-upgrade', pending.daemon('1.0.0', 1));
    expect(pending.run()).toMatchObject({ code: 0, did: ['upgrade 1.1.0'] });
    expect(pending.status()).toMatchObject({ state: 'waiting', message: 'Version 1.1.0 is ready and is installed once nothing runs (1 process is running).' });
    pending.askForce();
    expect(pending.run()).toMatchObject({ code: 0, did: ['restart 1.1.0'], fetched: 0 });
    expect([r.forced(), pending.forced()]).toEqual([false, false]);
  });

  it('uses a request up when there is nothing to install, and runs again for one that arrives at its end', () => {
    const r = runner({ latest: '1.0.0', running: 1 });
    r.askForce();
    expect(r.run()).toMatchObject({ code: 0, did: [], fetched: 2 });
    expect(r.forced()).toBe(false);
    expect(r.status()).toMatchObject({ state: 'current', version: '1.0.0' });

    const late = runner();
    late.setHook('on-restart', late.forceCommand);
    const ran = late.run();
    expect(ran, ran.out).toMatchObject({ code: 0, did: ['upgrade 1.1.0', 'restart 1.1.0'], fetched: 5 });
    expect(late.forced()).toBe(false);
    expect(late.status()).toMatchObject({ state: 'current' });
  });

  it('goes back when the new version does not connect, says why, and does not try it again, also when asked to not wait', () => {
    const r = runner({ running: 1 });
    r.askForce();
    r.setHook('on-restart', `if [ "$version" = 1.1.0 ]; then ${r.daemon('1.1.0', 0, false)} fi\n`);
    const ran = r.run();
    expect(ran, ran.out).toMatchObject({ code: 1, did: ['upgrade 1.1.0', 'restart 1.1.0', 'upgrade 1.0.0', 'restart 1.0.0'] });
    expect(r.current()).toBe('1.0.0');
    expect(r.status()).toMatchObject({ state: 'failed', message: 'Version 1.1.0 did not connect to the control server, so the runner is back on 1.0.0.', version: '1.1.0' });

    r.askForce();
    expect(r.run()).toMatchObject({ code: 0, did: [] });
    expect(r.status()).toMatchObject({ state: 'current', message: 'Version 1.1.0 did not work on this runner before, so it stays on 1.0.0 until there is a newer one.' });
    expect(r.forced()).toBe(false);
  });

  it('interrupts nothing for a release it cannot verify, and reports the reason', () => {
    const unsigned = runner({ running: 1 });
    unsigned.askForce();
    writeFileSync(unsigned.at('published/runner-manifest.json'), '{"version":"6.6.6"}');
    expect(unsigned.run()).toMatchObject({ code: 1, did: [] });
    expect(unsigned.status()).toMatchObject({ state: 'failed', message: 'The update failed: the release manifest is not signed by the pinned release key; refusing it.' });

    const swapped = runner({ running: 1 });
    swapped.askForce();
    const bundle = swapped.at('published/nimbalyst-runner-1.1.0.tar.gz');
    writeFileSync(bundle, Buffer.alloc(statSync(bundle).size));
    expect(swapped.run()).toMatchObject({ code: 1, did: [] });
    expect(swapped.status()).toMatchObject({ state: 'failed', message: expect.stringMatching(/sha256 does not match/) });
    expect([unsigned.forced(), swapped.forced()]).toEqual([false, false]);

    // A command that fails without a word of its own.
    const broken = runner();
    writeFileSync(broken.at('bin/tar'), '#!/bin/sh\n[ "$1" = -tzf ] || exit 1\n', { mode: 0o755 });
    expect(broken.run()).toMatchObject({ code: 1, did: [] });
    expect(broken.status()).toMatchObject({ state: 'failed', message: expect.stringMatching(/journalctl/) });
  });
});
