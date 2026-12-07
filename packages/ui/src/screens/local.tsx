/**
 * Local Media Library (/local):
 * - Manage scanned server/desktop media folders (/api/local/folders & /api/local/items)
 * - 1-click Cinema Player playback with auto-detected sidecar VTT subtitles
 * - Instant drag-and-drop & file-picker playback of .mp4, .mkv, .webm, .m3u, .m3u8, .srt, .vtt
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, desktopBridge, isStandaloneMode, serverBase, type LocalMediaItem } from '../api';
import { openPlayer, toast, ui } from '../store';
import { detectStreamType, localMediaStreamType, type SiteSubtitle } from '@easyplay/core';

function fmtSize(bytes: number): string {
  if (!bytes || !isFinite(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`;
}

function resolveLocalUrl(u: string): string {
  if (/^https?:\/\//i.test(u) || u.startsWith('blob:')) return u;
  const base = serverBase();
  return base ? `${base}${u.startsWith('/') ? '' : '/'}${u}` : u;
}

function parentDirOf(filePath: string): string {
  const stripped = filePath.replace(/[\\/][^\\/]+$/, '');
  if (!stripped && filePath.startsWith('/')) return '/';
  if (/^[a-zA-Z]:$/.test(stripped)) return `${stripped}\\`;
  return stripped;
}

const trackedBlobUrls = new Set<string>();

function pruneInactiveBlobUrls(): void {
  if (!trackedBlobUrls.size) return;
  const active = ui.get().player;
  const inUse = new Set<string>();
  if (active?.url) inUse.add(active.url);
  if (active?.subtitles) {
    for (let i = 0; i < active.subtitles.length; i++) {
      if (active.subtitles[i]?.url) inUse.add(active.subtitles[i].url);
    }
  }
  trackedBlobUrls.forEach((u) => {
    if (!inUse.has(u)) {
      trackedBlobUrls.delete(u);
      try { URL.revokeObjectURL(u); } catch { /* ignore */ }
    }
  });
}

export function playDroppedBrowserFiles(files: FileList | File[]): boolean {
  const list = Array.from(files);
  if (!list.length) return false;
  const videos = list.filter((f) => /\.(mp4|mkv|webm|mov|m4v|avi|ts|m2ts|mpg|mpeg|flv|wmv|m3u8|mpd)$/i.test(f.name));
  const subs = list.filter((f) => /\.(vtt|srt|ass|ssa)$/i.test(f.name));
  const playlists = list.filter((f) => /\.m3u$/i.test(f.name));

  if (videos.length > 0) {
    pruneInactiveBlobUrls();
    const primary = videos[0];
    const createdNow: string[] = [];
    try {
      const objUrl = URL.createObjectURL(primary);
      createdNow.push(objUrl);
      const sidecars: SiteSubtitle[] = subs.map((sf) => {
        const subUrl = URL.createObjectURL(sf);
        createdNow.push(subUrl);
        return { label: sf.name, url: subUrl };
      });
      for (let i = 0; i < createdNow.length; i++) trackedBlobUrls.add(createdNow[i]);
      const type = localMediaStreamType(primary.name);
      const baseTitle = primary.name.replace(/\.[^.]+$/, '');
      openPlayer({
        url: objUrl,
        title: baseTitle,
        name: baseTitle,
        site: 'Local file',
        type,
        subtitles: sidecars.length ? sidecars : undefined
      });
      toast(`Playing local file: ${primary.name}`, 'ok');
      return true;
    } catch (err) {
      for (let i = 0; i < createdNow.length; i++) {
        trackedBlobUrls.delete(createdNow[i]);
        try { URL.revokeObjectURL(createdNow[i]); } catch { /* ignore */ }
      }
      toast((err as Error).message || 'Could not open local file', 'error');
      return false;
    }
  }
  if (playlists.length > 0) {
    const pl = playlists[0];
    void pl.text().then((txt) => {
      const m = /(https?:\/\/[^\s]+)/i.exec(txt);
      if (m) {
        openPlayer({ url: m[1], title: pl.name.replace(/\.m3u$/i, ''), live: true, type: detectStreamType(m[1]) });
        toast(`Opened stream from ${pl.name}`, 'ok');
      } else {
        toast('Add this M3U file in Live TV / IPTV to browse all channels', 'info');
      }
    }).catch(() => undefined);
    return true;
  }
  return false;
}

export function LocalMedia(): JSX.Element {
  const [folders, setFolders] = useState<string[]>([]);
  const [items, setItems] = useState<LocalMediaItem[]>([]);
  const [folderInput, setFolderInput] = useState('');
  const [filter, setFilter] = useState('');
  const [sortBy, setSortBy] = useState<'recent' | 'title' | 'size'>('recent');
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const standalone = isStandaloneMode();

  const reload = useCallback((refresh = false): void => {
    if (standalone) return;
    setBusy(true);
    void Promise.all([
      api.local.folders().catch(() => ({ folders: [] as string[] })),
      api.local.items(refresh).catch(() => ({ items: [] as LocalMediaItem[] }))
    ]).then(([fRes, iRes]) => {
      setFolders(fRes.folders || []);
      setItems(iRes.items || []);
    }).finally(() => setBusy(false));
  }, [standalone]);

  useEffect(() => {
    reload();
  }, [reload]);

  const addFolder = async (): Promise<void> => {
    const p = folderInput.trim();
    if (!p) { toast('Enter a local folder path first', 'error'); return; }
    setBusy(true);
    try {
      const res = await api.local.addFolder(p);
      setFolders(res.folders || []);
      setFolderInput('');
      toast(`Indexed folder (${res.itemCount} videos found)`, 'ok');
      reload();
    } catch (err) {
      toast((err as Error).message || 'Could not add folder', 'error');
      setBusy(false);
    }
  };

  const removeFolder = async (path: string): Promise<void> => {
    try {
      const res = await api.local.removeFolder(path);
      setFolders(res.folders || []);
      reload();
      toast('Folder removed', 'info');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const playItem = useCallback((it: LocalMediaItem): void => {
    const url = resolveLocalUrl(it.streamUrl);
    const subtitles: SiteSubtitle[] = (it.subtitles || []).map((s) => ({
      label: s.label,
      url: resolveLocalUrl(s.url)
    }));
    openPlayer({
      url,
      title: it.title || it.name,
      name: it.title || it.name,
      site: 'Local Media',
      type: localMediaStreamType(it.ext || it.name),
      season: it.season,
      episode: it.episode,
      subtitles: subtitles.length ? subtitles : undefined
    });
  }, []);

  const pickDesktopFiles = async (): Promise<void> => {
    const desk = desktopBridge();
    if (desk?.openLocalFiles) {
      try {
        const picked = await desk.openLocalFiles();
        if (!picked || !picked.length) return;
        const first = picked.find((f) => !/\.(srt|vtt|ass|ssa)$/i.test(f.name)) || picked[0];
        const dir = parentDirOf(first.path);
        if (!dir) {
          toast(`Could not resolve folder for ${first.name}`, 'error');
          return;
        }
        setBusy(true);
        try {
          const addRes = await api.local.addFolder(dir, first.path);
          if (addRes.folders) setFolders(addRes.folders);
          let match: LocalMediaItem | undefined = addRes.matchedItem;
          if (match) {
            playItem(match);
            toast(`Playing ${match.title || match.name}`, 'ok');
            reload(true);
            return;
          }
          const listRes = await api.local.items(true);
          const allItems = listRes.items || [];
          setItems(allItems);
          const wantLower = first.name.toLowerCase();
          match =
            allItems.find((it) => it.name === first.name) ||
            allItems.find((it) => it.name.toLowerCase() === wantLower);
          if (match) {
            playItem(match);
            toast(`Playing ${match.title || match.name}`, 'ok');
          } else {
            reload(true);
            toast(`Added folder, but "${first.name}" could not be matched as a playable video`, 'info');
          }
        } finally {
          setBusy(false);
        }
        return;
      } catch (err) {
        toast((err as Error).message || 'Could not open local file', 'error');
        return;
      }
    }
    fileInputRef.current?.click();
  };

  const displayed = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q
      ? items.filter((it) => `${it.title} ${it.name} ${it.folder}`.toLowerCase().indexOf(q) >= 0)
      : items.slice();
    if (sortBy === 'title') list.sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name));
    else if (sortBy === 'size') list.sort((a, b) => (b.size || 0) - (a.size || 0));
    else list.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    return list;
  }, [items, filter, sortBy]);

  return (
    <div
      className={`screen local-screen ${dragOver ? 'is-drag' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer?.files?.length) playDroppedBrowserFiles(e.dataTransfer.files);
      }}
    >
      <div className="row-head">
        <div>
          <h1 style={{ margin: 0 }}>Local Media</h1>
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            Stream local movies, series, and sidecar subtitles with zero transcoding — or drop any video file here to play immediately.
          </p>
        </div>
        <div className="toolbar" style={{ margin: 0 }}>
          <button type="button" data-nav className="primary" onClick={() => void pickDesktopFiles()}>
            📂 Open local file…
          </button>
          <button type="button" data-nav onClick={() => reload(true)} disabled={busy}>
            {busy ? 'Scanning…' : '↻ Rescan'}
          </button>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".mp4,.mkv,.webm,.mov,.m4v,.avi,.ts,.m2ts,.m3u,.m3u8,.srt,.vtt,.ass,.ssa"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) playDroppedBrowserFiles(e.target.files);
          e.currentTarget.value = '';
        }}
      />

      <div className={`local-dropzone ${dragOver ? 'active' : ''}`}>
        <span>🎞️ Drop <b>.mp4</b>, <b>.mkv</b>, <b>.webm</b>, <b>.m3u8</b>, or <b>.srt/.vtt</b> files anywhere on this window for instant playback</span>
      </div>

      {!standalone && (
        <section className="local-folders">
          <h2 className="small">Indexed Library Folders</h2>
          <div className="toolbar wrap">
            <input
              data-nav="native"
              placeholder="Folder path on server/PC (e.g. /mnt/movies or D:\Media)"
              value={folderInput}
              onChange={(e) => setFolderInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); void addFolder(); } }}
              style={{ flex: 1, minWidth: 260 }}
            />
            <button type="button" data-nav className="primary" disabled={busy || !folderInput.trim()} onClick={() => void addFolder()}>
              + Add folder
            </button>
          </div>
          {folders.length > 0 && (
            <div className="chip-row" style={{ marginTop: 8 }}>
              {folders.map((f) => (
                <span key={f} className="chip">
                  <span>📁 {f}</span>
                  <button type="button" data-nav title="Remove folder" onClick={() => void removeFolder(f)}>✕</button>
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      {items.length > 0 && (
        <div className="toolbar wrap" style={{ marginTop: 14 }}>
          <input
            data-nav="native"
            placeholder="Filter local library…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{ flex: 1, minWidth: 200 }}
          />
          {(['recent', 'title', 'size'] as const).map((k) => (
            <button key={k} type="button" data-nav className={`chipbtn ${sortBy === k ? 'on' : ''}`} onClick={() => setSortBy(k)}>
              {k === 'recent' ? 'Recent' : k === 'title' ? 'A–Z' : 'Largest'}
            </button>
          ))}
          <span className="muted small">{displayed.length} files</span>
        </div>
      )}

      <div className="local-grid">
        {displayed.map((it) => (
          <button key={it.id} type="button" data-nav className="local-card" onClick={() => playItem(it)}>
            <div className="local-card-top">
              <span className="local-ext">{(it.ext || 'VID').replace(/^\./, '').toUpperCase()}</span>
              {it.season && it.episode ? <span className="local-ep">S{String(it.season).padStart(2, '0')}E{String(it.episode).padStart(2, '0')}</span> : null}
              {it.subtitles?.length > 0 && <span className="local-cc">CC · {it.subtitles.length}</span>}
              <span className="row-spacer" />
              <span className="muted small">{fmtSize(it.size)}</span>
            </div>
            <div className="card-title">{it.title || it.name}</div>
            <div className="muted small local-path">{[it.year ? String(it.year) : '', it.name].filter(Boolean).join(' · ')}</div>
          </button>
        ))}
      </div>

      {!displayed.length && !busy && (
        <div className="muted small" style={{ marginTop: 14 }}>
          {standalone
            ? 'Standalone mode: use "Open local file…" or drag & drop a video file directly above, or pair a PC server in Settings → Connection to browse remote folders.'
            : 'No local videos indexed yet. Add a folder path above or drag & drop a video file.'}
        </div>
      )}
    </div>
  );
}
