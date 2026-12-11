/**
 * Ports of a runner session (inside the header chip's popover): what listens in
 * the session's dev container, what is forwarded to this computer's localhost,
 * and the controls to open, forward and stop. Forwards come from the
 * `runner:ports` push (sessionPortForwardsAtom); the listening ports are read
 * from main while the panel is open.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { sessionPortForwardsAtom, sessionPortProblemAtom, type RunnerSessionForward } from '../../store/atoms/runners';

interface ListeningPort {
  port: number;
  address: string;
  process?: string;
}

type ListResult =
  | { success: true; running: boolean; ports: ListeningPort[] }
  | { success: false; error: string; running: false; ports: [] };

const POLL_MS = 3000;

function boundTo(address: string): string {
  if (address === '127.0.0.1' || address === '::1') return 'localhost only';
  if (address === '0.0.0.0' || address === '::') return 'all interfaces';
  return address;
}

const buttonClass = 'runner-ports-button inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.6875rem] text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)] disabled:opacity-50 cursor-pointer';

export function RunnerPortsPanel({ sessionId }: { sessionId: string }) {
  const forwards = useAtomValue(sessionPortForwardsAtom(sessionId));
  const problem = useAtomValue(sessionPortProblemAtom(sessionId));
  const [listed, setListed] = useState<ListResult | null>(null);
  const [busyPort, setBusyPort] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualPort, setManualPort] = useState('');

  const refresh = useCallback(async () => {
    try {
      setListed(await window.electronAPI.invoke('runner:ports:list', { sessionId }));
    } catch (e) {
      setListed({ success: false, error: (e as Error).message, running: false, ports: [] });
    }
  }, [sessionId]);

  // The next read starts only after the previous one answered (a slow runner can take seconds), so reads never pile up.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(() => void loop(), POLL_MS);
    };
    void loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  const forward = useCallback(async (port: number, open: boolean) => {
    setBusyPort(port);
    setError(null);
    try {
      const result = await window.electronAPI.invoke('runner:ports:forward', { sessionId, port, open });
      if (!result?.success) setError(result?.error ?? 'Could not forward the port.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyPort(null);
    }
  }, [sessionId]);

  const stop = useCallback(async (port: number) => {
    setError(null);
    try {
      await window.electronAPI.invoke('runner:ports:stop', { sessionId, port });
    } catch (e) {
      setError((e as Error).message);
    }
  }, [sessionId]);

  const copy = useCallback((url: string) => {
    void navigator.clipboard.writeText(url).catch(() => setError('Could not copy the URL.'));
  }, []);

  const forwarded = new Set(forwards.map((f) => f.remotePort));
  const listening = (listed?.ports ?? []).filter((p, i, all) => all.findIndex((q) => q.port === p.port) === i);
  const notForwarded = listening.filter((p) => !forwarded.has(p.port));
  const manual = Number(manualPort);
  const manualValid = Number.isInteger(manual) && manual >= 1 && manual <= 65535;

  return (
    <div className="runner-ports-panel flex flex-col gap-2 text-xs select-text" data-testid="runner-ports-panel">
      <div className="runner-ports-section">
        <div className="runner-ports-section-label text-[0.625rem] uppercase tracking-wide text-[var(--nim-text-faint)] mb-1">Forwarded to this computer</div>
        {forwards.length === 0 ? (
          <div className="runner-ports-empty text-[var(--nim-text-muted)]">Nothing yet. Forward a port below, or ask the agent to share its dev server.</div>
        ) : forwards.map((f: RunnerSessionForward) => (
          <div key={f.remotePort} className="runner-ports-forward flex items-center gap-2 py-0.5" data-testid="runner-ports-forward">
            <span className="runner-ports-forward-port font-medium text-[var(--nim-text)]">{f.remotePort}</span>
            <MaterialSymbol icon="arrow_forward" size={12} />
            <span className="runner-ports-forward-url text-[var(--nim-text-muted)] truncate flex-1" title={f.url}>localhost:{f.localPort}</span>
            {f.connections > 0 ? <span className="runner-ports-forward-connections text-[0.625rem] text-[var(--nim-text-faint)]">{f.connections} open</span> : null}
            <button type="button" className={buttonClass} onClick={() => void forward(f.remotePort, true)} title={`Open ${f.url} in your browser`}>Open</button>
            <button type="button" className={buttonClass} onClick={() => copy(f.url)} title="Copy the URL">Copy</button>
            <button type="button" className={buttonClass} onClick={() => void stop(f.remotePort)} title="Stop forwarding this port">Stop</button>
          </div>
        ))}
      </div>

      <div className="runner-ports-section">
        <div className="runner-ports-section-label text-[0.625rem] uppercase tracking-wide text-[var(--nim-text-faint)] mb-1">Listening in the dev container</div>
        {listed === null ? (
          <div className="runner-ports-empty text-[var(--nim-text-muted)]">Reading...</div>
        ) : !listed.success ? (
          <div className="runner-ports-error text-[var(--nim-error)]">{listed.error}</div>
        ) : !listed.running ? (
          <div className="runner-ports-empty text-[var(--nim-text-muted)]">The session's VM is not running. It starts again with the next message.</div>
        ) : notForwarded.length === 0 ? (
          <div className="runner-ports-empty text-[var(--nim-text-muted)]">{listening.length === 0 ? 'Nothing listens on a TCP port.' : 'Every listening port is forwarded.'}</div>
        ) : notForwarded.map((p) => (
          <div key={p.port} className="runner-ports-listening flex items-center gap-2 py-0.5" data-testid="runner-ports-listening">
            <span className="runner-ports-listening-port font-medium text-[var(--nim-text)]">{p.port}</span>
            <span className="runner-ports-listening-detail text-[var(--nim-text-muted)] truncate flex-1">{[p.process, boundTo(p.address)].filter(Boolean).join(' - ')}</span>
            <button type="button" className={buttonClass} disabled={busyPort === p.port} onClick={() => void forward(p.port, true)}>Forward and open</button>
          </div>
        ))}
      </div>

      <form
        className="runner-ports-manual flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (manualValid) void forward(manual, false).then(() => setManualPort(''));
        }}
      >
        <input
          className="runner-ports-manual-input w-24 px-1.5 py-0.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)]"
          inputMode="numeric"
          placeholder="Port"
          value={manualPort}
          onChange={(e) => setManualPort(e.target.value.replace(/[^0-9]/g, '').slice(0, 5))}
          aria-label="Port to forward"
        />
        <button type="submit" className={buttonClass} disabled={!manualValid || busyPort === manual}>Forward</button>
      </form>

      {error ? <div className="runner-ports-error text-[var(--nim-error)]">{error}</div> : null}
      {problem ? (
        <div className="runner-ports-problem text-[var(--nim-warning)]" title={problem.at}>
          {problem.remotePort ? `Port ${problem.remotePort}: ` : ''}{problem.message}
        </div>
      ) : null}
      <div className="runner-ports-foot text-[0.625rem] leading-snug text-[var(--nim-text-faint)]">
        Only this computer can reach a forwarded port (localhost). Forwards end when the session is archived, and the connection to the runner closes after a while without traffic; the next request reopens it.
      </div>
    </div>
  );
}
