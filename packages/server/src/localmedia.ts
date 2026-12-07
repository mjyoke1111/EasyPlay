import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { LocalMediaItem, LocalMediaSubtitle } from '@easyplay/core';
import type { JsonStore } from './storage';
import { convertSubtitleTextToVtt, decodeSubtitle } from './subtitles';

const VIDEO_EXTS = new Map<string, string>([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mkv', 'video/x-matroska'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.avi', 'video/x-msvideo'],
  ['.ts', 'video/mp2t'],
  ['.m2ts', 'video/mp2t'],
  ['.mpg', 'video/mpeg'],
  ['.mpeg', 'video/mpeg'],
  ['.flv', 'video/x-flv'],
  ['.wmv', 'video/x-ms-wmv']
]);

const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const TS_EXTS = new Set(['.ts', '.m2ts']);
const TS_SYNC_BYTE = 0x47;
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_ITEMS = 5000;
const MAX_SUB_BYTES = 16 * 1024 * 1024;
const SCAN_CACHE_MS = 5_000;
const ID_RE = /^[a-f0-9]{16}$/;
const RANGE_RE = /^bytes=(\d*)-(\d*)$/i;

/** Verify MPEG-TS sync byte 0x47 at 188B or 192B (BDAV M2TS) packet offsets so .ts source files are never exposed (H3). */
export async function isValidMpegTsFile(filePath: string): Promise<boolean> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(384);
    const { bytesRead } = await fh.read(buf, 0, 384, 0);
    if (bytesRead >= 189 && buf[0] === TS_SYNC_BYTE && buf[188] === TS_SYNC_BYTE) return true;
    if (bytesRead >= 197 && buf[4] === TS_SYNC_BYTE && buf[196] === TS_SYNC_BYTE) return true;
    return false;
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => undefined);
  }
}

const SERIES_SE_RE = /(?:^|[ ._\-[({])s(\d{1,2})[ ._-]*e(\d{1,3})(?:[ ._\-\])}]|$)/i;
const SERIES_X_RE = /(?:^|[ ._\-[({])(\d{1,2})x(\d{1,3})(?:[ ._\-\])}]|$)/i;
const YEAR_RE = /(?:^|[ ._\-[({])((?:19|20)\d{2})(?:[ ._\-\])}]|$)/;
const RELEASE_TAG_RE =
  /(?:^|[ ._\-[({])(2160p|1440p|1080p|720p|480p|360p|4k|uhd|hdr10\+?|hdr|dv|dovi|remux|blu-?ray|bdrip|brrip|web-?dl|webrip|hdtv|x265|h\.?265|hevc|x264|h\.?264|av1|atmos|truehd|dts-?hd|dts|aac|ac3|eac3|proper|repack)\b/i;

export interface ParsedLocalName {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  ext: string;
}

/** Parse movie title/year or series SxxExx metadata cleanly from a local video filename. */
export function parseLocalMediaFilename(fileName: string): ParsedLocalName {
  const extWithDot = path.extname(fileName);
  const ext = extWithDot.replace(/^\./, '').toLowerCase();
  const stem = extWithDot ? fileName.slice(0, -extWithDot.length) : fileName;

  let season: number | undefined;
  let episode: number | undefined;
  let year: number | undefined;
  let cutIdx = stem.length;

  const se = SERIES_SE_RE.exec(stem) ?? SERIES_X_RE.exec(stem);
  if (se) {
    season = Number(se[1]);
    episode = Number(se[2]);
    if (se.index > 0) cutIdx = Math.min(cutIdx, se.index);
  }

  const ym = YEAR_RE.exec(stem);
  if (ym) {
    const y = Number(ym[1]);
    if (y >= 1900 && y <= 2099) {
      year = y;
      if (ym.index > 0) cutIdx = Math.min(cutIdx, ym.index);
    }
  }

  const tag = RELEASE_TAG_RE.exec(stem);
  if (tag && tag.index > 0) cutIdx = Math.min(cutIdx, tag.index);

  const rawTitle = stem.slice(0, cutIdx);
  const cleaned = rawTitle
    .replace(/[\[\(][^\]\)]*[\]\)]/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/[\s-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return {
    title: cleaned || stem.replace(/[._]+/g, ' ').trim() || fileName,
    ...(year !== undefined ? { year } : {}),
    ...(season !== undefined ? { season } : {}),
    ...(episode !== undefined ? { episode } : {}),
    ext
  };
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return targetReal.startsWith(prefix);
}

const BLOCKED_POSIX_DIRS = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root/.ssh',
  '/private/etc',
  '/var/run',
  '/private/var/db',
  '/run'
] as const;

const BLOCKED_PATH_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg']);
const UNIFORM_FOLDER_ERROR = 'folder path is not allowed';

function configuredAllowedRoots(): string[] | null {
  const raw = process.env.EASYPLAY_LOCAL_ROOTS?.trim();
  if (!raw) return null;
  const roots: string[] = [];
  for (const part of raw.split(path.delimiter)) {
    const clean = part.trim();
    if (!clean) continue;
    try {
      roots.push(fs.realpathSync(clean));
    } catch { /* ignore non-existent root entry */ }
  }
  return roots;
}

function isSensitiveSystemDir(rawPath: string): boolean {
  const fwd = rawPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const lower = fwd.toLowerCase();
  for (const prefix of BLOCKED_POSIX_DIRS) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
  }
  for (const seg of lower.split('/')) {
    if (seg && BLOCKED_PATH_SEGMENTS.has(seg)) return true;
  }
  if (/^[a-z]:\/(?:windows|system32)(?:\/|$)/i.test(fwd)) return true;
  return false;
}

/** Strictly validate an existing directory path and reject relative, traversal, sensitive, or outside-allowlist paths (H3). */
export function validateLocalFolderPath(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new Error(UNIFORM_FOLDER_ERROR);
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) throw new Error(UNIFORM_FOLDER_ERROR);
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) throw new Error(UNIFORM_FOLDER_ERROR);
  if (isSensitiveSystemDir(trimmed)) throw new Error(UNIFORM_FOLDER_ERROR);
  if (!path.isAbsolute(trimmed)) throw new Error(UNIFORM_FOLDER_ERROR);
  let real: string;
  try {
    real = fs.realpathSync(trimmed);
  } catch {
    throw new Error(UNIFORM_FOLDER_ERROR);
  }
  const root = path.parse(real).root;
  if (real === root) throw new Error(UNIFORM_FOLDER_ERROR);
  if (isSensitiveSystemDir(real)) throw new Error(UNIFORM_FOLDER_ERROR);
  const allowedRoots = configuredAllowedRoots();
  if (allowedRoots && !allowedRoots.some((r) => isInsideRoot(real, r))) {
    throw new Error(UNIFORM_FOLDER_ERROR);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new Error(UNIFORM_FOLDER_ERROR);
  }
  if (!stat.isDirectory()) throw new Error(UNIFORM_FOLDER_ERROR);
  return real;
}

export function parseLocalByteRange(rangeHeader: string | undefined, totalSize: number): { start: number; end: number } | null {
  if (!rangeHeader || totalSize <= 0) return null;
  const m = RANGE_RE.exec(rangeHeader.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1] && m[2]) {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1;
  }
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < totalSize
    ? { start, end }
    : null;
}

interface IndexedLocalMedia {
  item: LocalMediaItem;
  filePath: string;
  root: string;
  mime: string;
  subtitlePaths: string[];
}

function deriveSubtitleLabel(videoStem: string, subFileName: string, idx: number): string {
  const subExt = path.extname(subFileName);
  const subStem = subExt ? subFileName.slice(0, -subExt.length) : subFileName;
  const rest = subStem.slice(videoStem.length).replace(/^[._\-\s]+/, '').trim();
  if (rest) return rest.length <= 3 ? rest.toUpperCase() : rest;
  return `Subtitle ${idx + 1}`;
}

/** Local media folder library: safe scanner, movie/series parser, sidecar SRT/ASS/VTT, and Range streaming. */
export class LocalMediaService {
  private readonly itemsById = new Map<string, IndexedLocalMedia>();
  private cachedItems: LocalMediaItem[] = [];
  private cachedEtag = '"local-0"';
  private lastScanAt = 0;
  private scanInflight: Promise<LocalMediaItem[]> | null = null;

  constructor(private readonly foldersStore: JsonStore<string[]>) {}

  listFolders(): string[] {
    return [...this.foldersStore.get()];
  }

  cachedCount(): number {
    return this.cachedItems.length;
  }

  itemsEtag(): string {
    return this.cachedEtag;
  }

  findItemByPath(filePath: string): LocalMediaItem | null {
    if (typeof filePath !== 'string') return null;
    const trimmed = filePath.trim();
    if (!trimmed || trimmed.includes('\0')) return null;
    let real: string;
    try {
      real = fs.realpathSync(trimmed);
    } catch {
      return null;
    }
    const id = createHash('sha1').update(real).digest('hex').slice(0, 16);
    const direct = this.itemsById.get(id);
    if (direct && direct.filePath === real) return direct.item;
    const normTarget = process.platform === 'win32' ? real.toLowerCase() : real;
    for (const entry of this.itemsById.values()) {
      const normEntry = process.platform === 'win32' ? entry.filePath.toLowerCase() : entry.filePath;
      if (normEntry === normTarget) return entry.item;
    }
    return null;
  }

  async addFolder(rawPath: string): Promise<{ folders: string[]; itemCount: number }> {
    const real = validateLocalFolderPath(rawPath);
    const current = this.foldersStore.get();
    if (!current.includes(real)) {
      this.foldersStore.update((list) => {
        if (!list.includes(real)) list.push(real);
      });
    }
    const items = await this.listItems(true);
    return { folders: this.listFolders(), itemCount: items.length };
  }

  async removeFolder(rawPath: string): Promise<string[]> {
    const raw = String(rawPath ?? '').trim();
    if (!raw) throw new Error('path required');
    let canonical = '';
    try { canonical = fs.realpathSync(raw); } catch { /* folder may already be deleted */ }
    this.foldersStore.update((list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] === raw || (canonical && list[i] === canonical)) list.splice(i, 1);
      }
    });
    await this.listItems(true);
    return this.listFolders();
  }

  async listItems(force = false): Promise<LocalMediaItem[]> {
    if (!force && this.lastScanAt > 0 && Date.now() - this.lastScanAt < SCAN_CACHE_MS) {
      return this.cachedItems;
    }
    if (this.scanInflight) return this.scanInflight;
    this.scanInflight = this.scanAll().finally(() => {
      this.scanInflight = null;
    });
    return this.scanInflight;
  }

  private async scanAll(): Promise<LocalMediaItem[]> {
    const nextMap = new Map<string, IndexedLocalMedia>();
    const folders = this.listFolders();

    const walkDir = async (dir: string, root: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH || nextMap.size >= MAX_SCAN_ITEMS) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      const videos: Array<{ name: string; fullPath: string; mime: string }> = [];
      const subs: Array<{ name: string; fullPath: string; stemLower: string }> = [];
      const subDirs: string[] = [];

      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const fullPath = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          subDirs.push(fullPath);
          continue;
        }
        if (!ent.isFile() && !ent.isSymbolicLink()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        const mime = VIDEO_EXTS.get(ext);
        if (mime) {
          videos.push({ name: ent.name, fullPath, mime });
        } else if (SUB_EXTS.has(ext)) {
          const stem = ent.name.slice(0, -ext.length).toLowerCase();
          subs.push({ name: ent.name, fullPath, stemLower: stem });
        }
      }

      // Also collect subtitles in immediate Subs/ or Subtitles/ child folder
      for (const sd of subDirs) {
        const base = path.basename(sd).toLowerCase();
        if (base === 'subs' || base === 'subtitles') {
          try {
            const subEntries = await fs.promises.readdir(sd, { withFileTypes: true });
            for (const se of subEntries) {
              if (!se.isFile() && !se.isSymbolicLink()) continue;
              const ext = path.extname(se.name).toLowerCase();
              if (!SUB_EXTS.has(ext)) continue;
              const stem = se.name.slice(0, -ext.length).toLowerCase();
              subs.push({ name: se.name, fullPath: path.join(sd, se.name), stemLower: stem });
            }
          } catch { /* ignore unreadable subs dir */ }
        }
      }

      for (const v of videos) {
        if (nextMap.size >= MAX_SCAN_ITEMS) break;
        let realFile: string;
        let st: fs.Stats;
        try {
          realFile = await fs.promises.realpath(v.fullPath);
          if (!isInsideRoot(realFile, root) || isSensitiveSystemDir(realFile)) continue;
          st = await fs.promises.stat(realFile);
          if (!st.isFile()) continue;
          const vExtLower = path.extname(v.name).toLowerCase();
          if (TS_EXTS.has(vExtLower) && !(await isValidMpegTsFile(realFile))) continue;
        } catch {
          continue;
        }

        const id = createHash('sha1').update(realFile).digest('hex').slice(0, 16);
        if (nextMap.has(id)) continue;

        const vExt = path.extname(v.name);
        const vStem = vExt ? v.name.slice(0, -vExt.length) : v.name;
        const vStemLower = vStem.toLowerCase();
        const matchedSubs: LocalMediaSubtitle[] = [];
        const matchedSubPaths: string[] = [];

        for (const s of subs) {
          if (
            s.stemLower === vStemLower ||
            s.stemLower.startsWith(`${vStemLower}.`) ||
            s.stemLower.startsWith(`${vStemLower}_`) ||
            s.stemLower.startsWith(`${vStemLower}-`)
          ) {
            try {
              const realSub = await fs.promises.realpath(s.fullPath);
              if (!isInsideRoot(realSub, root)) continue;
              const idx = matchedSubPaths.length;
              matchedSubPaths.push(realSub);
              matchedSubs.push({
                label: deriveSubtitleLabel(vStem, s.name, idx),
                url: `/api/local/sub/${id}/${idx}`
              });
            } catch { /* skip unreadable sidecar */ }
          }
        }

        const parsed = parseLocalMediaFilename(v.name);
        const item: LocalMediaItem = {
          id,
          name: v.name,
          title: parsed.title,
          ...(parsed.year !== undefined ? { year: parsed.year } : {}),
          ...(parsed.season !== undefined ? { season: parsed.season } : {}),
          ...(parsed.episode !== undefined ? { episode: parsed.episode } : {}),
          ext: parsed.ext,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          folder: root,
          streamUrl: `/api/local/stream/${id}`,
          subtitles: matchedSubs
        };
        nextMap.set(id, { item, filePath: realFile, root, mime: v.mime, subtitlePaths: matchedSubPaths });
      }

      for (const sd of subDirs) {
        if (nextMap.size >= MAX_SCAN_ITEMS) break;
        const base = path.basename(sd).toLowerCase();
        if (base === 'subs' || base === 'subtitles') continue;
        try {
          const realSubDir = await fs.promises.realpath(sd);
          if (!isInsideRoot(realSubDir, root)) continue;
          await walkDir(realSubDir, root, depth + 1);
        } catch { /* ignore unreadable dir */ }
      }
    };

    for (const folder of folders) {
      let realRoot: string;
      try {
        realRoot = await fs.promises.realpath(folder);
        const st = await fs.promises.stat(realRoot);
        if (!st.isDirectory()) continue;
      } catch {
        continue;
      }
      await walkDir(realRoot, realRoot, 0);
    }

    this.itemsById.clear();
    for (const [k, v] of nextMap) this.itemsById.set(k, v);
    this.cachedItems = [...nextMap.values()]
      .map((e) => e.item)
      .sort((a, b) => a.title.localeCompare(b.title) || (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
    if (this.cachedItems.length === 0) {
      this.cachedEtag = '"local-0"';
    } else {
      const h = createHash('sha1');
      for (const it of this.cachedItems) h.update(`${it.id}:${it.size}:${it.mtimeMs}:${it.subtitles.length}|`);
      this.cachedEtag = `"local-${h.digest('hex').slice(0, 16)}"`;
    }
    this.lastScanAt = Date.now();
    return this.cachedItems;
  }

  private isAuthorizedRealPath(realFile: string): boolean {
    if (isSensitiveSystemDir(realFile)) return false;
    const allowedRoots = configuredAllowedRoots();
    if (allowedRoots && !allowedRoots.some((r) => isInsideRoot(realFile, r))) return false;
    const folders = this.listFolders();
    for (const f of folders) {
      try {
        const realRoot = fs.realpathSync(f);
        if (isInsideRoot(realFile, realRoot)) return true;
      } catch { /* ignore deleted root */ }
    }
    return false;
  }

  async resolveVideo(id: string): Promise<{ filePath: string; size: number; mime: string; mtimeMs: number } | null> {
    if (!ID_RE.test(id)) return null;
    if (!this.itemsById.has(id) && this.foldersStore.get().length > 0) await this.listItems(true);
    const entry = this.itemsById.get(id);
    if (!entry) return null;
    try {
      const real = await fs.promises.realpath(entry.filePath);
      if (!this.isAuthorizedRealPath(real)) return null;
      const st = await fs.promises.stat(real);
      if (!st.isFile()) return null;
      const extLower = path.extname(real).toLowerCase();
      if (TS_EXTS.has(extLower) && !(await isValidMpegTsFile(real))) return null;
      return { filePath: real, size: st.size, mime: entry.mime, mtimeMs: Math.round(st.mtimeMs) };
    } catch {
      return null;
    }
  }

  async resolveSubtitleVtt(id: string, idx: number): Promise<string | null> {
    if (!ID_RE.test(id) || !Number.isInteger(idx) || idx < 0) return null;
    if (!this.itemsById.has(id) && this.foldersStore.get().length > 0) await this.listItems(true);
    const entry = this.itemsById.get(id);
    if (!entry || idx >= entry.subtitlePaths.length) return null;
    try {
      const real = await fs.promises.realpath(entry.subtitlePaths[idx]);
      if (!this.isAuthorizedRealPath(real)) return null;
      const st = await fs.promises.stat(real);
      if (!st.isFile() || st.size > MAX_SUB_BYTES) return null;
      const buf = await fs.promises.readFile(real);
      const text = decodeSubtitle(buf);
      if (!text.trim()) return null;
      return convertSubtitleTextToVtt(text);
    } catch {
      return null;
    }
  }
}
