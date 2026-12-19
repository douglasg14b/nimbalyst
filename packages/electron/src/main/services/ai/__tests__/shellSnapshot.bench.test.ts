// @vitest-environment node
// TEMPORARY measurement bench for #2198. Delete before commit.
// Run: NIMBALYST_SHELL_BENCH=1 NIMBALYST_SHELL_BENCH_LABEL=before npx vitest run src/main/services/ai/__tests__/shellSnapshot.bench.test.ts
import { describe, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { ShellFileAttribution } from '../ShellFileAttribution';
import { prepareShellCheckoutBaseline } from '../ShellCheckoutBaseline';
import { contentFingerprint } from '../../../file/knownFileWrites';
import { isClearlyReadOnlyShellCommand } from '../shellReadOnlyCommand';

// NIMBALYST_SHELL_BENCH_NO_SKIP=1 measures B and A alone, without the read-only skip.
const READ_ONLY_SKIP = !process.env.NIMBALYST_SHELL_BENCH_NO_SKIP;

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const SIZES = (process.env.NIMBALYST_SHELL_BENCH_SIZES ?? '1,13,102').split(',').map(Number);
const LABEL = process.env.NIMBALYST_SHELL_BENCH_LABEL ?? 'run';
const FIXTURES = path.join(os.tmpdir(), 'nim-shell-bench-v1');

type Step = { kind: 'read-only' | 'write' | 'no-op' | 'commit'; command: string };
const SEQUENCE: Step[] = [
  ...Array.from({ length: 20 }, (_, i): Step => ({ kind: 'read-only', command: i % 2 ? `grep -rn "export" src/file${i}.ts` : `cat src/file${i}.ts | head -20` })),
  ...Array.from({ length: 5 }, (_, i): Step => ({ kind: 'write', command: `sed -i 's/one/two/' src/file${i}.ts` })),
  ...Array.from({ length: 5 }, (): Step => ({ kind: 'no-op', command: 'pnpm test' })),
  { kind: 'commit', command: 'git commit -am "bench"' },
  ...Array.from({ length: 5 }, (_, i): Step => ({ kind: 'read-only', command: `ls src && cat src/file${i}.ts` })),
];

const gitSync = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

async function fixture(worktrees: number): Promise<string> {
  const root = path.join(FIXTURES, `n${worktrees}`);
  if (!existsSync(path.join(root, '.git'))) {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    gitSync(root, 'init', '-q', '-b', 'main');
    gitSync(root, 'config', 'user.email', 'bench@example.invalid');
    gitSync(root, 'config', 'user.name', 'Bench');
    for (let i = 0; i < 60; i++) writeFileSync(path.join(root, 'src', `file${i}.ts`), `export const one = ${i};\n`);
    writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
    gitSync(root, 'add', '.');
    gitSync(root, 'commit', '-qm', 'fixture');
    for (let i = 1; i < worktrees; i++) gitSync(root, 'worktree', 'add', '-q', '-b', `wt-${i}`, `.claude/worktrees/wt-${i}`);
  }
  // Reset to the same starting state every run: two dirty tracked files and one untracked file.
  gitSync(root, 'reset', '-q', '--hard', 'HEAD');
  gitSync(root, 'clean', '-fdq', '--', 'src');
  writeFileSync(path.join(root, 'src', 'file50.ts'), 'export const one = "dirty";\n');
  writeFileSync(path.join(root, 'src', 'file51.ts'), 'export const one = "dirty";\n');
  writeFileSync(path.join(root, 'src', 'untracked.ts'), 'export const u = 1;\n');
  return fs.realpath(root);
}

describe.skipIf(!process.env.NIMBALYST_SHELL_BENCH)('pre-Bash snapshot bench (#2198)', () => {
  it('counts git launches per Bash call', { timeout: 30 * 60_000 }, async () => {
    const realExec = vi.mocked(execFile).getMockImplementation()!;
    let launches = 0;
    vi.mocked(execFile).mockImplementation(((...args: Parameters<typeof execFile>) => {
      if (args[0] === 'git') launches++;
      return (realExec as (...a: unknown[]) => ReturnType<typeof execFile>)(...args);
    }) as typeof execFile);

    const results: Record<string, unknown>[] = [];
    for (const n of SIZES) {
      const root = await fixture(n);
      let emit!: (file: string) => void;
      let outcome = 'none';
      const service = new ShellFileAttribution({
        subscribe: async (_ws, changed) => { emit = changed; return () => {}; },
        prepareCheckout: async (ws, cache) => {
          const start = Date.now();
          try {
            const value = await prepareShellCheckoutBaseline(ws, cache);
            const roots = (value as { roots?: { snapshotted: number; reused: number } } | undefined)?.roots;
            outcome = Date.now() - start > 1250 ? 'late' : roots && roots.snapshotted === roots.reused && roots.reused > 0 ? 'reused' : 'completed';
            return value;
          } catch (error) {
            outcome = /budget exhausted|timed out/.test(String(error)) ? 'timeout' : 'failed';
            throw error;
          }
        },
        read: async file => ({ fingerprint: contentFingerprint(await fs.readFile(file)), modifiedAt: Date.now() }),
        knownWrite: () => false, otherSessions: () => [], persist: async () => 'persisted' as const, settleMs: 0,
      });
      const generation = await service.register('bench', root);
      const perKind = new Map<string, { calls: number; preLaunches: number; postLaunches: number; preMs: number[]; outcomes: Map<string, number> }>();
      for (const [index, step] of SEQUENCE.entries()) {
        const id = `t${index}`;
        outcome = 'skipped';
        const before = launches;
        const start = Date.now();
        await (service.pre as (...a: unknown[]) => Promise<void>)(generation, id, 'Bash', {}, { readOnly: READ_ONLY_SKIP && isClearlyReadOnlyShellCommand(step.command) });
        const preMs = Date.now() - start;
        const afterPre = launches;
        if (step.kind === 'write') {
          const file = path.join(root, 'src', `file${index % 5}.ts`);
          await fs.writeFile(file, `export const two = ${index}; // ${Date.now()}\n`);
          emit(file);
        } else if (step.kind === 'commit') {
          gitSync(root, 'commit', '-qam', 'bench', '--allow-empty');
        }
        await service.completed(generation, id);
        // A capture still running after the pre hook gave up keeps launching; let it settle before the next call.
        await new Promise(resolve => setTimeout(resolve, 1500));
        const row = perKind.get(step.kind) ?? { calls: 0, preLaunches: 0, postLaunches: 0, preMs: [] as number[], outcomes: new Map<string, number>() };
        row.calls++;
        row.preLaunches += afterPre - before;
        row.postLaunches += launches - afterPre;
        row.preMs.push(preMs);
        row.outcomes.set(outcome, (row.outcomes.get(outcome) ?? 0) + 1);
        perKind.set(step.kind, row);
      }
      await service.release(generation);
      for (const [kind, row] of perKind) {
        const sorted = [...row.preMs].sort((a, b) => a - b);
        results.push({
          label: LABEL, worktrees: n, kind, calls: row.calls,
          launchesPerCall: +((row.preLaunches + row.postLaunches) / row.calls).toFixed(1),
          preLaunchesPerCall: +(row.preLaunches / row.calls).toFixed(1),
          medianPreMs: sorted[Math.floor(sorted.length / 2)],
          outcomes: Object.fromEntries(row.outcomes),
        });
      }
    }
    vi.mocked(execFile).mockImplementation(realExec);
    console.table(results.map(r => ({ ...r, outcomes: JSON.stringify(r.outcomes) })));
    writeFileSync(path.join(os.tmpdir(), `nim-shell-bench-${LABEL}.json`), JSON.stringify(results, null, 2));
  });
});
