import { useCallback, useEffect, useRef, useState } from 'react';
import { api, isStandaloneMode, type WarpStatus } from '../api';

function statusText(s: WarpStatus | null): { text: string; ok: boolean } {
  if (!s) return { text: 'Checking WARP status…', ok: false };
  if (s.warpRegion && s.warpRegion !== 'auto') {
    return { text: `${s.warpRegion} proxy: ${s.routeState} (no fallback) · WARP tunnel ${s.running ? 'on' : 'off'}`, ok: s.routeState === 'working' };
  }
  if (s.running) return { text: `Tunnel connected at ${s.socksUrl}`, ok: true };
  if (s.paired) return { text: 'Paired — WARP device ready, tap Connect to start the tunnel.', ok: false };
  return { text: 'Not paired yet — a WARP device is registered automatically on first connect.', ok: false };
}

export function WarpSection(): JSX.Element {
  const standalone = isStandaloneMode();
  const [status, setStatus] = useState<WarpStatus | null>(
    standalone ? { running: false, paired: false, socksUrl: '' } : null
  );
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [message, setMessage] = useState('');
  const alive = useRef(true);

  const refresh = useCallback((): void => {
    if (isStandaloneMode()) return;
    api.warp.status().then((s) => { if (alive.current) setStatus(s); }).catch(() => undefined);
  }, []);

  useEffect(() => {
    alive.current = true;
    if (standalone) return () => { alive.current = false; };
    refresh();
    const onWarp = (ev: Event): void => {
      const data = (ev as CustomEvent<WarpStatus>).detail;
      if (alive.current && data && typeof data.running === 'boolean') {
        setStatus((prev) => ({ ...(prev ?? { socksUrl: 'socks5://127.0.0.1:40000', paired: true }), ...data }));
      }
    };
    window.addEventListener('easyplay:warp', onWarp);
    const timer = window.setInterval(refresh, 5000);
    return () => {
      alive.current = false;
      window.removeEventListener('easyplay:warp', onWarp);
      window.clearInterval(timer);
    };
  }, [refresh, standalone]);

  const toggle = async (): Promise<void> => {
    if (busy) return;
    const stopping = Boolean(status?.running);
    setBusy(stopping ? 'stop' : 'start');
    setMessage('');
    try {
      const s = stopping ? await api.warp.stop() : await api.warp.start();
      if (!alive.current) return;
      setStatus(s);
      setMessage(stopping ? 'WARP tunnel stopped.' : 'WARP tunnel is up.');
    } catch (err) {
      if (alive.current) setMessage((err as Error).message || 'WARP request failed.');
    } finally {
      if (alive.current) {
        setBusy(null);
        refresh();
      }
    }
  };

  const st = statusText(status);
  return (
    <section className="panel">
      <h2 style={{ margin: '0 0 6px', fontSize: 20 }}>Cloudflare WARP</h2>
      <p className="muted small" style={{ margin: '10px 0 0', lineHeight: 1.5 }}>
        One-tap WARP tunnel — traffic routes through a local SOCKS5 proxy. No account needed.
      </p>
      <button
        className="primary"
        data-nav
        style={{ fontSize: 17, padding: '12px 28px', marginTop: 10 }}
        onClick={() => void toggle()}
        disabled={busy !== null}
      >
        {busy === 'start' ? 'Connecting…' : busy === 'stop' ? 'Disconnecting…' : status?.running ? 'Disconnect' : 'Connect'}
      </button>
      <p className="muted" style={{ margin: '10px 0 0' }}>
        Status: {st.ok ? <span style={{ color: 'var(--ok)' }}>{st.text}</span> : st.text}
        {message && <> — {message}</>}
      </p>
      <p className="muted small" style={{ margin: '10px 0 0', lineHeight: 1.5 }}>
        In Connection, choose WARP default and clear the general proxy to use this tunnel for server requests.
        The site browser has its own WARP setting.
      </p>
    </section>
  );
}
