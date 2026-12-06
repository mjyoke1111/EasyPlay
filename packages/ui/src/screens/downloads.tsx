import { useCallback, useEffect, useRef, useState } from 'react';
import { api, serverBase, isStandaloneMode, nativeAndroidBridge } from '../api';
import { openPlayer, toast } from '../store';
import { t, tt } from '../i18n';
import { IconDownload, IconCheck, IconInfo, IconTrash } from '../icons';
import type { DownloadJob } from '@easyplay/core';

function fmtBytes(n: number): string {
  if (!n) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v > 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v > 100 ? 0 : 1)} ${units[i]}`;
}

export function Downloads(): JSX.Element {
  const standalone = isStandaloneMode();
  const hasNativeDl = Boolean(nativeAndroidBridge()?.hasNativeDownloader?.());
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [connections, setConnections] = useState(4);
  const [ffmpeg, setFfmpeg] = useState<boolean | null>(null);
  const aliveRef = useRef(true);

  const reload = useCallback((): void => {
    void api.downloads.list().then((list) => { if (aliveRef.current) setJobs(list); }).catch(() => undefined);
  }, []);

  const hasActive = jobs.some((j) => j.state === 'running' || j.state === 'queued');

  useEffect(() => {
    aliveRef.current = true;
    reload();
    void api.health().then((h) => { if (aliveRef.current) setFfmpeg(h.ffmpeg !== false); }).catch(() => { if (aliveRef.current) setFfmpeg(false); });
    void api.settings.get().then((s) => { if (aliveRef.current) setConnections(Number(s.downloadConnections ?? 4)); }).catch(() => undefined);
    return () => { aliveRef.current = false; };
  }, [reload]);

  useEffect(() => {
    if (standalone && !hasNativeDl) return;
    const timer = window.setInterval(reload, hasActive ? 1500 : 4000);
    return () => window.clearInterval(timer);
  }, [reload, hasActive, standalone, hasNativeDl]);

  const saveConnections = async (n: number): Promise<void> => {
    const clamped = Math.max(1, Math.min(8, n));
    setConnections(clamped);
    await api.settings.save({ downloadConnections: clamped }).catch(() => undefined);
    toast(`Download connections: ${clamped}`, 'ok');
  };

  const runAction = (p: Promise<unknown>): void => {
    void p.then(reload).catch((err) => toast((err as Error).message, 'error'));
  };

  const stateLabel = (j: DownloadJob): string => {
    if (j.state === 'running') return `${Math.round(Math.max(0, j.progress) * 100)}%`;
    if (j.state === 'paused') return t('dl.paused');
    if (j.state === 'done') return t('dl.done');
    if (j.state === 'error') return j.error === 'This stream is protected (DRM) and cannot be downloaded.' ? 'protected' : t('dl.error');
    return t('dl.queued');
  };

  return (
    <div className="screen">
      <h1>Downloads</h1>
      <p className="muted">
        {t('dl.intro')}
        {ffmpeg === false ? ` ${t('dl.noFfmpeg')}.` : ''}
      </p>
      <div className="toolbar">
        <span className="muted small">Connections</span>
        {[1, 2, 4, 6, 8].map((n) => (
          <button key={n} data-nav className={connections === n ? 'chipbtn on' : 'chipbtn'} onClick={() => void saveConnections(n)}>
            {n}
          </button>
        ))}
        <span className="muted small">parts fetched at once</span>
      </div>
      <div className="list">
        {jobs.map((j) => (
          <div key={j.id} className="list-item row-item">
            <span className={`dl-disc ${j.state}`}>
              {j.state === 'done' ? <IconCheck size={18} /> : j.state === 'error' ? <IconInfo size={18} /> : <IconDownload size={18} />}
            </span>
            <div className="grow">
              <div className="card-title">{j.title}</div>
              <div className="muted small">
                {stateLabel(j)} · {fmtBytes(j.receivedBytes)}
                {j.totalBytes ? ` of ${fmtBytes(j.totalBytes)}` : ''}
                {j.error && j.state === 'error' ? ` · ${j.error}` : ''}
              </div>
              {(j.state === 'running' || j.state === 'paused') && (
                <div className="progress">
                  <div style={{ width: `${Math.max(3, (j.progress >= 0 ? j.progress : 0.05) * 100)}%` }} />
                </div>
              )}
              {j.state === 'done' && j.filePath && (
                <div className="muted small">✔ {j.filePath.split(/[/\\]/).pop()}</div>
              )}
            </div>
            {j.state === 'running' && (
              <button data-nav onClick={() => runAction(api.downloads.pause(j.id))}>{t('common.pause')}</button>
            )}
            {j.state === 'paused' && (
              <button data-nav className="primary" onClick={() => runAction(api.downloads.resume(j.id))}>{t('common.resume')}</button>
            )}
            {j.state === 'done' ? (
              <>
                <button
                  data-nav
                  className="primary"
                  onClick={() => openPlayer({ url: api.downloads.fileUrl(j.id), title: j.filePath?.split(/[/\\]/).pop() ?? j.title, type: 'mp4' })}
                >
                  {t('common.play')}
                </button>
                {j.filePath?.endsWith('.ts') && (
                  <button
                    data-nav
                    onClick={() =>
                      void api.downloads.convert(j.id)
                        .then((r) => { setJobs(r.jobs); toast(tt('Made a seekable MP4'), 'ok'); })
                        .catch((err) => toast((err as Error).message, 'error'))
                    }
                  >
                    Make MP4
                  </button>
                )}
                <button data-nav title="Delete downloaded file" onClick={() => runAction(api.downloads.remove(j.id, false))}>
                  Delete file
                </button>
                <button data-nav title="Remove from list and keep file" onClick={() => runAction(api.downloads.remove(j.id, true))}>
                  Keep file
                </button>
              </>
            ) : (
              <button data-nav title="Delete" onClick={() => runAction(api.downloads.remove(j.id, false))}>
                <IconTrash size={17} />
              </button>
            )}
          </div>
        ))}
        {!jobs.length && <div className="muted">Nothing here yet. While something plays, open Settings in the player and choose Download.</div>}
      </div>
      <p className="muted small">
        {standalone
          ? (hasNativeDl ? 'On-device offline storage (Android)' : 'Standalone mode · pair a PC host server in Settings → Connection for background downloads')
          : `Server: ${serverBase()}`}
      </p>
    </div>
  );
}
