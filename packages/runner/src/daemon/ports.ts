// Ports of a session's dev container (README "Ports"): `session.ports` lists the
// TCP ports something listens on, and the `port.forward` channel op carries
// many TCP connections to them over one channel (the port mux, framing in
// src/protocol/portMux.ts).
//
// Both run with the session host's node inside the dev container's network
// namespace, so a dev server bound to localhost only is reachable, the dev
// container needs no tools of its own, and a forward can only ever reach
// loopback inside that namespace: never the runner, its network or another
// session.
import type { ListeningPort } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import { DaemonError } from './errors.ts';
import type { ExecHandle, ExecTarget } from './exec.ts';
import { opHandle, pipeChild } from './transfer/helper.ts';

/**
 * Plain CommonJS for `node -e <script> <mode> ...` in the session host (no
 * modules beyond node's own, any node the session host image carries). Modes:
 *
 * - `nim-mux`: the port mux. Frames on stdin and stdout are
 *   `[u8 type][u32 streamId][u32 length][payload]`, big-endian (src/protocol/portMux.ts
 *   has the same constants for the desktop side):
 *   1 OPEN (payload u16 port; the desktop allocates stream ids), 2 OPENED,
 *   3 DATA, 4 CREDIT (u32 bytes the sender may now send on the stream),
 *   5 RESET (utf8 reason; the stream is gone), 6 FIN (no more DATA from the sender).
 *   Each side may send at most WINDOW bytes of DATA per stream before credit
 *   comes back; credit is returned only once the bytes reached the socket, so
 *   a slow reader holds at most a window per stream in flight. OPEN connects to
 *   127.0.0.1:<port>, else [::1]:<port>. Stdin ending closes every stream and
 *   exits 0; a malformed frame exits 2.
 * - `nim-ports <pid> [procRoot]`: a JSON array of ListeningPort for the network
 *   namespace of <pid> (LISTEN sockets in net/tcp and net/tcp6), sorted by port,
 *   each with the short name of the process holding it when found among the
 *   processes in the same namespace.
 */
export const PORT_HELPER_SCRIPT = String.raw`
const fs = require('fs');
const net = require('net');
const [mode, a, b] = process.argv.slice(1);

const OPEN = 1, OPENED = 2, DATA = 3, CREDIT = 4, RESET = 5, FIN = 6;
const WINDOW = 256 * 1024, MAX_FRAME = 64 * 1024, MAX_STREAMS = 256;

function mux() {
  const streams = new Map();
  const send = (type, id, payload) => {
    const head = Buffer.alloc(9);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(id, 1);
    head.writeUInt32BE(payload ? payload.length : 0, 5);
    process.stdout.write(payload && payload.length ? Buffer.concat([head, payload]) : head);
  };
  const u32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32BE(n, 0); return x; };
  const reset = (st, reason) => {
    if (st.gone) return;
    st.gone = true;
    streams.delete(st.id);
    send(RESET, st.id, Buffer.from(String(reason).slice(0, 200)));
    if (st.sock) st.sock.destroy();
  };
  const settle = (st) => {
    if (!st.gone && st.finSent && st.finRecv && st.closed) { st.gone = true; streams.delete(st.id); }
  };
  const flush = (st) => {
    while (st.pending.length > 0 && st.credit > 0) {
      const buf = st.pending[0];
      const n = Math.min(buf.length, st.credit, MAX_FRAME);
      send(DATA, st.id, buf.subarray(0, n));
      st.credit -= n;
      if (n === buf.length) st.pending.shift(); else st.pending[0] = buf.subarray(n);
    }
    if (st.pending.length > 0) return;
    if (st.ended && !st.finSent) { st.finSent = true; send(FIN, st.id); settle(st); }
    if (st.sock && st.sock.isPaused()) st.sock.resume();
  };
  const wire = (st, sock) => {
    st.sock = sock;
    sock.setNoDelay(true);
    sock.on('data', (d) => { st.pending.push(d); flush(st); if (st.pending.length > 0) sock.pause(); });
    sock.on('end', () => { st.ended = true; flush(st); });
    sock.on('error', (e) => reset(st, e.message));
    sock.on('close', (hadError) => {
      st.closed = true;
      // Both directions ended: what is still pending for credit is flushed, then FIN, then settle.
      if (!hadError && st.ended && st.finRecv) settle(st);
      else reset(st, 'connection closed');
    });
  };
  const open = (id, port) => {
    if (streams.has(id) || streams.size >= MAX_STREAMS || !(port >= 1 && port <= 65535)) {
      send(RESET, id, Buffer.from(streams.has(id) ? 'stream id in use' : streams.size >= MAX_STREAMS ? 'too many connections' : 'bad port'));
      return;
    }
    const st = { id, sock: null, credit: WINDOW, pending: [], ended: false, finSent: false, finRecv: false, closed: false, gone: false };
    streams.set(id, st);
    const hosts = ['127.0.0.1', '::1'];
    const attempt = (i) => {
      const sock = net.connect({ port, host: hosts[i], allowHalfOpen: true });
      const failed = (e) => {
        if (st.gone) return;
        if (i + 1 < hosts.length) return attempt(i + 1);
        st.gone = true;
        streams.delete(id);
        send(RESET, id, Buffer.from('port ' + port + ': ' + e.message));
      };
      sock.once('error', failed);
      sock.once('connect', () => {
        sock.off('error', failed);
        if (st.gone) { sock.destroy(); return; }
        wire(st, sock);
        send(OPENED, id);
      });
    };
    attempt(0);
  };
  const frame = (type, id, payload) => {
    if (type === OPEN) { if (payload.length === 2) open(id, payload.readUInt16BE(0)); return; }
    const st = streams.get(id);
    if (!st || !st.sock) {
      if (st && type === RESET) { st.gone = true; streams.delete(id); }
      return;
    }
    if (type === DATA) {
      if (st.finRecv) return reset(st, 'data after fin');
      const n = payload.length;
      st.sock.write(payload, () => { if (!st.gone) send(CREDIT, id, u32(n)); });
    } else if (type === CREDIT) {
      if (payload.length === 4) { st.credit += payload.readUInt32BE(0); flush(st); }
    } else if (type === FIN) {
      st.finRecv = true;
      st.sock.end();
      settle(st);
    } else if (type === RESET) {
      st.gone = true;
      streams.delete(id);
      st.sock.destroy();
    }
  };
  let buf = Buffer.alloc(0);
  process.stdin.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 9) {
      const len = buf.readUInt32BE(5);
      if (len > MAX_FRAME) { process.stderr.write('port mux: frame of ' + len + ' bytes\n'); process.exit(2); }
      if (buf.length < 9 + len) break;
      frame(buf.readUInt8(0), buf.readUInt32BE(1), buf.subarray(9, 9 + len));
      buf = buf.subarray(9 + len);
    }
  });
  process.stdin.on('end', () => {
    for (const st of streams.values()) if (st.sock) st.sock.destroy();
    process.exit(0);
  });
}

function word(hex) {
  return hex.match(/../g).reverse().join('');
}
function address(hex) {
  if (hex.length === 8) return word(hex).match(/../g).map((x) => parseInt(x, 16)).join('.');
  const full = [0, 8, 16, 24].map((i) => word(hex.slice(i, i + 8))).join('');
  if (/^0{20}ffff/i.test(full)) return address(hex.slice(24));
  const joined = full.match(/.{4}/g).map((g) => parseInt(g, 16).toString(16)).join(':');
  if (joined === '0:0:0:0:0:0:0:0') return '::';
  if (joined === '0:0:0:0:0:0:0:1') return '::1';
  return joined;
}
// Program name and first non-flag argument, by basename: "node vite", never a full command line.
function processName(proc, pid) {
  let argv = [];
  try { argv = fs.readFileSync(proc + '/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean); } catch {}
  const base = (s) => s.split('/').pop();
  if (argv.length === 0) {
    try { return fs.readFileSync(proc + '/' + pid + '/comm', 'utf8').trim().slice(0, 40) || undefined; } catch { return undefined; }
  }
  const parts = [base(argv[0])];
  if (argv[1] && !argv[1].startsWith('-')) parts.push(base(argv[1]));
  return parts.join(' ').slice(0, 60);
}
function ports(pid, proc) {
  const out = [];
  const seen = new Set();
  const byInode = new Map();
  for (const file of ['tcp', 'tcp6']) {
    let text = '';
    try { text = fs.readFileSync(proc + '/' + pid + '/net/' + file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== '0A') continue;
      const [hexAddr, hexPort] = f[1].split(':');
      const entry = { port: parseInt(hexPort, 16), address: address(hexAddr) };
      const key = entry.address + ' ' + entry.port;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
      if (f[9] !== '0') byInode.set(f[9], entry);
    }
  }
  let ns = null;
  try { ns = fs.readlinkSync(proc + '/' + pid + '/ns/net'); } catch {}
  if (ns && byInode.size > 0) {
    for (const p of fs.readdirSync(proc)) {
      if (!/^\d+$/.test(p)) continue;
      try {
        if (fs.readlinkSync(proc + '/' + p + '/ns/net') !== ns) continue;
        for (const fd of fs.readdirSync(proc + '/' + p + '/fd')) {
          let link = '';
          try { link = fs.readlinkSync(proc + '/' + p + '/fd/' + fd); } catch { continue; }
          const m = /^socket:\[(\d+)\]$/.exec(link);
          const entry = m && byInode.get(m[1]);
          if (entry && !entry.process) {
            const name = processName(proc, p);
            if (name) entry.process = name;
          }
        }
      } catch {}
    }
  }
  out.sort((x, y) => x.port - y.port || x.address.localeCompare(y.address));
  process.stdout.write(JSON.stringify(out));
}

if (mode === 'nim-mux') mux();
else if (mode === 'nim-ports') ports(a, b || '/proc');
`;

/** `$1` the dev container; prints its PID in the session host, or exits 4 when it is not running. */
const DEV_PID = 'pid=$(docker inspect -f "{{.State.Pid}}" "$1" 2>/dev/null) && [ "${pid:-0}" -gt 0 ] || { echo "the dev container is not running" >&2; exit 4; }';
/** The mux runs inside the dev container's network namespace; `$2` is the script. */
const MUX_IN_DEV_NETNS = `${DEV_PID}; exec nsenter -t "$pid" -n node -e "$2" nim-mux`;
/** Listing reads /proc of the session host; no namespace switch needed. */
const LIST_IN_HOST = `${DEV_PID}; exec node -e "$2" nim-ports "$pid"`;

/** The `port.forward` op: the port mux for the session's dev container, on this channel's stdin and stdout. */
export function startPortForwardOp(target: ExecTarget, docker = 'docker'): ExecHandle {
  const args = ['exec', '-i', target.hostId, 'sh', '-c', MUX_IN_DEV_NETNS, 'sh', target.containerId, PORT_HELPER_SCRIPT];
  return opHandle((io) => pipeChild(docker, args, io));
}

/** Parses the helper's `nim-ports` output; malformed entries are dropped. */
export function parseListeningPorts(stdout: string): ListeningPort[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim() || '[]');
  } catch {
    throw new DaemonError('internal', `session.ports: unreadable output: ${stdout.slice(0, 200)}`);
  }
  if (!Array.isArray(raw)) return [];
  const out: ListeningPort[] = [];
  for (const item of raw) {
    const r = item as Partial<ListeningPort> | null;
    if (typeof r?.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535 || typeof r.address !== 'string') continue;
    out.push({ port: r.port, address: r.address, ...(typeof r.process === 'string' && r.process ? { process: r.process } : {}) });
  }
  return out;
}

/** session.ports: the TCP ports listening in the session's dev container. */
export async function listListeningPorts(run: CommandRunner, target: ExecTarget, docker = 'docker'): Promise<ListeningPort[]> {
  const r = await run(docker, ['exec', target.hostId, 'sh', '-c', LIST_IN_HOST, 'sh', target.containerId, PORT_HELPER_SCRIPT], { timeoutMs: 30_000 });
  if (r.code === 4) throw new DaemonError('not_found', 'the session\'s dev container is not running');
  if (r.code !== 0) throw new DaemonError('internal', `session.ports failed (exit ${r.code}): ${r.stderr.trim().slice(0, 500)}`);
  return parseListeningPorts(r.stdout);
}
