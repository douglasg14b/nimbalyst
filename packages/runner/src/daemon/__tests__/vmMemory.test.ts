// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { VmMemory, type SessionVm } from '../vmMemory.ts';

const GIB = 1024 ** 3;
const KB_PER_GIB = 1024 ** 2;

/** Session VMs as /proc and their own kernels show them. Sizes in GiB. */
function rig(vms: Record<string, { held: number; used?: number; limit?: number; givesBack?: boolean }>, free = 50) {
  let now = Date.parse('2026-12-27T10:00:00.000Z');
  const state = { free, since: '2026-12-27T09:00:00.000Z', dropped: [] as string[], rooms: 0 };
  const ids = () => Object.keys(vms);
  const memory = new VmMemory({
    vms: async () => ids().map((id): SessionVm => ({
      sessionId: id, containerId: `host-${id}`, startedAt: state.since, givesBack: vms[id].givesBack ?? true,
      limitBytes: (vms[id].limit ?? 12) * GIB, minReservedBytes: 6 * GIB,
    })),
    space: async () => ({ totalBytes: 100 * GIB, freeBytes: state.free * GIB }),
    listPids: async () => ['self', '1', ...ids().map((_, i) => String(100 + i))],
    readFile: async (path) => {
      const [, , pid, file] = path.split('/');
      const id = ids()[Number(pid) - 100];
      if (!id) return file === 'comm' ? 'systemd\n' : '';
      if (file === 'comm') return 'qemu-system-x86\n';
      if (file === 'cmdline') return `qemu-system-x86_64\0-name\0sandbox-host-${id},debug-threads=on\0`;
      return `VmRSS:\t ${vms[id].held * KB_PER_GIB} kB\n`;
    },
    meminfo: async (containerId) => {
      const { used, limit = 12 } = vms[containerId.replace('host-', '')];
      return used === undefined ? null : `MemTotal: ${limit * KB_PER_GIB} kB\nMemAvailable: ${(limit - used) * KB_PER_GIB} kB\n`;
    },
    dropCache: async (containerId) => {
      const vm = vms[containerId.replace('host-', '')];
      state.dropped.push(containerId);
      vm.held = vm.used!;
    },
    onRoom: () => { state.rooms++; },
    settleMs: 0,
    now: () => now,
  });
  return { memory, state, vms, advance: (ms: number) => { now += ms; } };
}

describe('memory of session VMs', () => {
  it('measures what each VM holds and what its programs use, with peak and average over the run', async () => {
    const r = rig({ a: { held: 4, used: 2 }, b: { held: 3 } });
    await r.memory.sample();
    Object.assign(r.vms.a, { held: 8, used: 6 });
    await r.memory.sample();
    Object.assign(r.vms.a, { held: 6, used: 1 });
    await r.memory.sample();
    expect(r.memory.session('a')).toEqual({
      since: r.state.since, at: '2026-12-27T10:00:00.000Z', readings: 3, limitBytes: 12 * GIB,
      heldBytes: 6 * GIB, peakHeldBytes: 8 * GIB, avgHeldBytes: 6 * GIB,
      usedBytes: 1 * GIB, peakUsedBytes: 6 * GIB, avgUsedBytes: 3 * GIB,
    });
    // One whose kernel does not answer has no such number, and counts with all it holds in the sum.
    expect(r.memory.session('b')?.usedBytes).toBeUndefined();
    expect(r.memory.total()).toEqual({ totalBytes: 100 * GIB, freeBytes: 50 * GIB, heldBytes: 9 * GIB, usedBytes: 4 * GIB, reservedBytes: 12 * GIB, limitBytes: 24 * GIB });
  });

  it('keeps the numbers of an ended VM for the control server, and starts anew when the session gets another', async () => {
    const r = rig({ a: { held: 4, used: 2 } });
    await r.memory.sample();
    const { a } = r.vms;
    delete r.vms.a;
    await r.memory.sample();
    expect(r.memory.session('a')?.peakHeldBytes).toBe(4 * GIB);
    expect(r.memory.held('a')).toBeUndefined();
    expect(r.memory.total()?.heldBytes).toBe(0);
    r.vms.a = { ...a, held: 1 };
    r.state.since = '2026-12-27T10:05:00.000Z';
    await r.memory.sample();
    expect(r.memory.session('a')).toMatchObject({ since: r.state.since, readings: 1, peakHeldBytes: 1 * GIB });
    delete r.vms.a;
    await r.memory.sample();
    r.advance(11 * 60_000);
    await r.memory.sample();
    expect(r.memory.session('a')).toBeUndefined();
  });

  it('makes room with the file caches of VMs that give memory back, not again right away, and says so once there is room', async () => {
    const r = rig({ cached: { held: 9, used: 3 }, busy: { held: 9, used: 8.5 }, old: { held: 9, used: 3, givesBack: false } });
    await r.memory.sample();
    await r.memory.makeRoom();
    expect(r.state.dropped).toEqual(['host-cached']);
    expect(r.state.rooms).toBe(1);
    expect(r.memory.held('cached')).toBe(3 * GIB);
    r.vms.cached.held = 9;
    await r.memory.sample();
    await r.memory.makeRoom();
    expect(r.memory.cacheDrops).toBe(1);
    r.advance(3 * 60_000);
    await r.memory.makeRoom();
    expect(r.memory.cacheDrops).toBe(2);
  });

  it('leaves the files of a VM alone when dropping them would not lower what is set aside for it', async () => {
    const r = rig({ small: { held: 5, used: 2 }, large: { held: 9, used: 3 } });
    await r.memory.sample();
    expect(r.memory.total()?.reservedBytes).toBe(15 * GIB);
    await r.memory.makeRoom(true);
    expect(r.state.dropped).toEqual(['host-large']);
    expect(r.memory.total()?.reservedBytes).toBe(12 * GIB);
  });
});
