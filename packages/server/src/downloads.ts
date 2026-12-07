import type { DownloadJob } from '@easyplay/core';
import { pickBestHlsVariant, parseHlsMaster } from '@easyplay/core';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { streamRequest, type Dispatcher, type Logger } from './util';
import { isPngBytes, unpackPngTs, UNPNG_MAX_BYTES } from './unpng';
import { Semaphore, assertSafeUrl, hopSsrfOptions } from './ssrf';

interface InternalJob extends DownloadJob {
  cancelFlag?: boolean;
  paused?: boolean;
  variantUrl?: string;
  connections?: number;
  quality?: string;
  year?: string;
  allowLoopback?: boolean;
}

const BAD_CHARS = /[<>:"/\\|?*]+/g;
const CONTAINER_RE = /^(mpegts|mov|matroska|webm|mpeg|flv|ogg|avi)$/;
const DRM_KEY_RE = /#EXT-X-KEY:[^\n]*METHOD=(?!NONE)/i;
const ENDLIST_RE = /#EXT-X-ENDLIST/i;
const MPEGURL_RE = /mpegurl/i;
const REP_RE = /<Representation\b[^>]*>/g;
const SEG_TPL_RE = /<SegmentTemplate\b[^>]*\/?>(?:[\s\S]*?<\/SegmentTemplate>)?/;
const TIMELINE_RE = /<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/;
const S_TAG_RE = /<S\s([^>]*)\/?>/g;
const MPD_DUR_RE = /mediaPresentationDuration="PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?"/i;
const ALLOWED_EXTS = new Set(['mp4', 'mkv', 'webm', 'ts', 'mov', 'm4v', 'avi', 'mp3', 'm4a', 'aac', 'flac', 'ogg']);
const MAX_SEGMENTS = 20_000;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const MAX_JOB_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 4;
const MAX_DASH_PAD_WIDTH = 16;

export function formatDashNumber(num: number | undefined, padRaw?: string): string {
  const width = Math.min(Math.max(0, Number(padRaw ?? 0) || 0), MAX_DASH_PAD_WIDTH);
  return String(num ?? 0).padStart(width, '0');
}

const safeName = (title: string) =>
  title.replace(BAD_CHARS, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'download';

function fileName(title: string, year?: string, quality?: string, ext = 'mp4'): string {
  const part = (s?: string) =>
    (s ?? '').toString().replace(BAD_CHARS, '').trim().replace(/\s+/g, '.').replace(/\.{2,}/g, '.');
  return `${[part(title), part(year), part(quality), 'EasyPlay'].filter(Boolean).join('.').slice(0, 150)}.${ext}`;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const safeUnlink = (p: string): void => { try { fs.unlinkSync(p); } catch { /* ignore */ } };

async function readBody(res: { body: ReadableStream<Uint8Array> | null }, maxBytes = MAX_MANIFEST_BYTES): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`download body exceeds ${maxBytes} byte limit`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

function writeChecked(out: fs.WriteStream, buf: Buffer | Uint8Array): Promise<void> {
  if (out.write(buf)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const fail = (err: Error): void => { out.off('drain', ok); reject(err); };
    const ok = (): void => { out.off('error', fail); resolve(); };
    out.once('error', fail);
    out.once('drain', ok);
  });
}

function toPublic(job: InternalJob): DownloadJob {
  const { cancelFlag: _c, paused: _p, variantUrl: _v, connections: _n, quality: _q, year: _y, allowLoopback: _l, ...pub } = job;
  return pub;
}

/** Downloads: HLS and DASH to a seekable MP4, plain files as they are. */
export class DownloadManager {
  private jobs = new Map<string, InternalJob>();
  private seq = 0;
  private readonly jobSem = new Semaphore(MAX_CONCURRENT_JOBS, 64);
  downloadsFolder = '';
  connections = 4;

  constructor(
    private outDir: string,
    private dispatcher: Dispatcher,
    private log: Logger,
    private onEvent: () => void
  ) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  private dir(): string {
    const safe = (this.downloadsFolder ?? '')
      .replace(BAD_CHARS, '').replace(/\.{2,}/g, '').replace(/^[.\s]+|[.\s]+$/g, '').trim();
    const full = safe ? path.join(this.outDir, safe) : this.outDir;
    fs.mkdirSync(full, { recursive: true });
    return full;
  }

  private static ffmpegCached: boolean | undefined;

  static hasFfmpeg(): boolean {
    if (DownloadManager.ffmpegCached !== undefined) return DownloadManager.ffmpegCached;
    try {
      DownloadManager.ffmpegCached = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0;
      return DownloadManager.ffmpegCached;
    } catch {
      DownloadManager.ffmpegCached = false;
      return false;
    }
  }

  /** Async non-blocking ffprobe check so download completion never stalls active streams. */
  static audioStateAsync(file: string): Promise<'yes' | 'no' | 'unknown'> {
    return new Promise((resolve) => {
      execFile(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type', '-show_entries', 'format=format_name', '-of', 'json', file],
        { timeout: 20000, encoding: 'utf8', maxBuffer: 512 * 1024 },
        (err, stdout) => {
          if (err) { resolve('unknown'); return; }
          try {
            const probe = JSON.parse(stdout || '{}') as {
              streams?: Array<{ codec_type?: string }>;
              format?: { format_name?: string };
            };
            const formats = (probe.format?.format_name ?? '').split(',').filter(Boolean);
            if (!formats.some((f) => CONTAINER_RE.test(f))) { resolve('unknown'); return; }
            const streams = probe.streams ?? [];
            if (!streams.length) { resolve('unknown'); return; }
            resolve(streams.some((s) => s.codec_type === 'audio') ? 'yes' : 'no');
          } catch {
            resolve('unknown');
          }
        }
      );
    });
  }

  /** 'yes' | 'no' | 'unknown': only provably-silent real containers are refused. */
  static audioState(file: string): 'yes' | 'no' | 'unknown' {
    try {
      const r = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type', '-show_entries', 'format=format_name', '-of', 'json', file],
        { timeout: 20000, encoding: 'utf8' }
      );
      if (r.status !== 0) return 'unknown';
      const probe = JSON.parse(r.stdout || '{}') as {
        streams?: Array<{ codec_type?: string }>;
        format?: { format_name?: string };
      };
      const formats = (probe.format?.format_name ?? '').split(',').filter(Boolean);
      if (!formats.some((f) => CONTAINER_RE.test(f))) return 'unknown';
      const streams = probe.streams ?? [];
      if (!streams.length) return 'unknown';
      return streams.some((s) => s.codec_type === 'audio') ? 'yes' : 'no';
    } catch {
      return 'unknown';
    }
  }

  static hasAudio(file: string): boolean {
    return DownloadManager.audioState(file) !== 'no';
  }

  list(): DownloadJob[] {
    return [...this.jobs.values()].map(toPublic);
  }

  get(id: string): InternalJob | undefined {
    return this.jobs.get(id);
  }

  fileOf(id: string): string | null {
    const job = this.jobs.get(id);
    return job?.filePath && fs.existsSync(job.filePath) ? job.filePath : null;
  }

  start(
    url: string,
    title: string,
    type: 'hls' | 'dash' | 'file',
    opts: { year?: string; quality?: string; allowLoopback?: boolean } = {}
  ): DownloadJob {
    const allowLoopback = Boolean(opts.allowLoopback);
    assertSafeUrl(url, { allowLoopback });
    const job: InternalJob = {
      id: `dl-${Date.now()}-${++this.seq}`,
      url,
      title: safeName(title),
      type,
      state: 'queued',
      progress: -1,
      totalBytes: 0,
      receivedBytes: 0,
      createdAt: new Date().toISOString(),
      connections: this.connections,
      year: opts.year,
      quality: opts.quality,
      allowLoopback
    };
    this.jobs.set(job.id, job);
    this.onEvent();
    void this.run(job).catch((err) => {
      job.state = 'error';
      job.error = (err as Error).message;
      this.log.warn({ err, id: job.id }, 'download failed');
      this.onEvent();
    });
    return toPublic(job);
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.cancelFlag = true;
    return true;
  }

  pause(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running') return false;
    job.paused = true;
    job.state = 'paused';
    this.onEvent();
    return true;
  }

  resume(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'paused') return false;
    job.paused = false;
    job.state = 'running';
    this.onEvent();
    return true;
  }

  remove(id: string, deleteFile = true): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.cancelFlag = true;
    if (deleteFile && job.filePath) safeUnlink(job.filePath);
    this.jobs.delete(id);
    this.onEvent();
    return true;
  }

  async convert(id: string): Promise<{ ok: boolean; filePath?: string; error?: string }> {
    const job = this.jobs.get(id);
    if (!job?.filePath || !job.filePath.endsWith('.ts')) return { ok: false, error: 'only a .ts download can be converted' };
    if (!DownloadManager.hasFfmpeg()) return { ok: false, error: 'ffmpeg is not installed on the server' };
    const mp4 = job.filePath.replace(/\.ts$/, '.mp4');
    if ((await this.remux(job.filePath, mp4)) === 0 && this.credible(job.filePath, mp4)) {
      safeUnlink(job.filePath);
      job.filePath = mp4;
      this.onEvent();
      return { ok: true, filePath: mp4 };
    }
    return { ok: false, error: 'the picture and sound could not be joined' };
  }

  private async run(job: InternalJob): Promise<void> {
    const release = await this.jobSem.acquire();
    try {
      if (job.cancelFlag) {
        this.fail(job, 'cancelled');
        return;
      }
      job.state = 'running';
      this.onEvent();
      if (job.type === 'hls') await this.runHls(job);
      else if (job.type === 'dash') await this.runDash(job);
      else await this.runFile(job);
    } finally {
      release();
    }
  }

  private async gate(job: InternalJob): Promise<boolean> {
    while (job.paused && !job.cancelFlag) await sleep(200);
    return !job.cancelFlag;
  }

  private fail(job: InternalJob, message: string): void {
    job.state = 'error';
    job.error = message;
    this.onEvent();
  }

  private complete(job: InternalJob, filePath: string): void {
    job.state = 'done';
    job.progress = 1;
    job.filePath = filePath;
    this.onEvent();
  }

  private async textWithUrl(url: string, allowLoopback = false): Promise<{ text: string; finalUrl: string }> {
    const res = await streamRequest(url, { dispatcher: this.dispatcher, timeoutMs: 20000, allowLoopback });
    if (res.status >= 400) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    return { text: (await readBody(res, MAX_MANIFEST_BYTES)).toString('utf8'), finalUrl: res.url || url };
  }

  /** Stream a single segment to a bounded temporary file (unpacking PNG-disguised TS if detected). */
  private async streamPartToTemp(url: string, tempPath: string, allowLoopback: boolean): Promise<number> {
    const res = await streamRequest(url, { dispatcher: this.dispatcher, timeoutMs: 60000, allowLoopback });
    if (res.status >= 400) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    const reader = res.body?.getReader();
    if (!reader) {
      await fs.promises.writeFile(tempPath, Buffer.alloc(0));
      return 0;
    }

    let head = Buffer.alloc(0);
    let isPngMode: boolean | null = null;
    const pngChunks: Buffer[] = [];
    let partOut: fs.WriteStream | null = null;
    let streamErr: Error | null = null;
    let segBytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        segBytes += buf.length;
        if (segBytes > MAX_SEGMENT_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`segment exceeds ${MAX_SEGMENT_BYTES} byte limit`);
        }

        if (isPngMode === null) {
          head = head.length ? Buffer.concat([head, buf]) : buf;
          if (head.length < 8) continue;
          isPngMode = isPngBytes(head);
          if (isPngMode) {
            pngChunks.push(head);
          } else {
            partOut = fs.createWriteStream(tempPath);
            partOut.on('error', (err) => { streamErr = err; });
            await writeChecked(partOut, head);
          }
          head = Buffer.alloc(0);
        } else if (isPngMode) {
          if (segBytes > UNPNG_MAX_BYTES) {
            void reader.cancel().catch(() => undefined);
            throw new Error('PNG segment exceeds size limit');
          }
          pngChunks.push(buf);
        } else {
          if (streamErr) throw streamErr;
          await writeChecked(partOut!, buf);
        }
      }

      if (isPngMode === null) {
        const finalBuf = isPngBytes(head) ? (unpackPngTs(head) ?? head) : head;
        await fs.promises.writeFile(tempPath, finalBuf);
        return finalBuf.length;
      }
      if (isPngMode) {
        const raw = pngChunks.length === 1 ? pngChunks[0] : Buffer.concat(pngChunks);
        const unpacked = unpackPngTs(raw) ?? raw;
        await fs.promises.writeFile(tempPath, unpacked);
        return unpacked.length;
      }
      if (streamErr) throw streamErr;
      await new Promise<void>((resolve, reject) => {
        partOut!.once('error', reject);
        partOut!.end(() => resolve());
      });
      return segBytes;
    } catch (err) {
      if (partOut && !partOut.destroyed) partOut.destroy();
      safeUnlink(tempPath);
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  private async appendTempFile(out: fs.WriteStream, tempPath: string): Promise<void> {
    const src = fs.createReadStream(tempPath);
    try {
      for await (const chunk of src) {
        await writeChecked(out, chunk as Buffer);
      }
    } finally {
      src.destroy();
    }
  }

  private async writePartsToFile(job: InternalJob, urls: string[], targetPath: string): Promise<boolean> {
    const conns = Math.max(1, Math.min(8, job.connections ?? this.connections));
    const segSsrf = hopSsrfOptions(job.url, { allowLoopback: job.allowLoopback });
    const allowLoopback = Boolean(segSsrf.allowLoopback);
    for (const u of urls) assertSafeUrl(u, segSsrf);

    const out = fs.createWriteStream(targetPath);
    let streamErr: Error | null = null;
    const onErr = (err: Error): void => { streamErr = err; };
    out.on('error', onErr);
    const activeTemps: string[] = [];
    try {
      for (let i = 0; i < urls.length; i += conns) {
        if (streamErr) throw streamErr;
        if (!(await this.gate(job))) {
          await new Promise<void>((r) => out.end(r));
          this.fail(job, 'cancelled');
          return false;
        }
        const batch = urls.slice(i, i + conns);
        const temps = batch.map((_, k) => `${targetPath}.part.${i + k}`);
        activeTemps.push(...temps);
        const sizes = await Promise.all(
          batch.map((u, k) => this.streamPartToTemp(u, temps[k], allowLoopback))
        );
        for (let k = 0; k < temps.length; k++) {
          if (streamErr) throw streamErr;
          if (job.receivedBytes + sizes[k] > MAX_JOB_BYTES) {
            throw new Error('download exceeds maximum job size');
          }
          await this.appendTempFile(out, temps[k]);
          safeUnlink(temps[k]);
          job.receivedBytes += sizes[k];
        }
        activeTemps.length = 0;
        job.progress = Math.min(0.99, (i + batch.length) / urls.length);
        this.onEvent();
      }
      if (streamErr) throw streamErr;
      await new Promise<void>((r) => out.end(r));
      return true;
    } finally {
      for (const p of activeTemps) safeUnlink(p);
      out.off('error', onErr);
    }
  }

  private async runHls(job: InternalJob): Promise<void> {
    const allowLoopback = Boolean(job.allowLoopback);
    const hopOpts = hopSsrfOptions(job.url, { allowLoopback });
    const masterRes = await this.textWithUrl(job.url, allowLoopback);
    let playlist = masterRes.text;
    let mediaUrl = masterRes.finalUrl;
    let quality = job.quality;
    const variants = parseHlsMaster(playlist, mediaUrl);
    if (variants.length) {
      const best = pickBestHlsVariant(variants)!;
      assertSafeUrl(best.url, hopOpts);
      job.variantUrl = best.url;
      quality = quality ?? (best.resolution ? `${best.resolution.split('x')[1]}p` : undefined);
      const plRes = await this.textWithUrl(best.url, Boolean(hopOpts.allowLoopback));
      playlist = plRes.text;
      mediaUrl = plRes.finalUrl;
    }
    if (DRM_KEY_RE.test(playlist)) return this.fail(job, 'This stream is protected (DRM) and cannot be downloaded.');
    if (!ENDLIST_RE.test(playlist)) return this.fail(job, 'A live stream cannot be downloaded.');
    const segments = playlist
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => new URL(l, mediaUrl).toString());
    if (!segments.length) return this.fail(job, 'no segments found in the HLS playlist');
    if (segments.length > MAX_SEGMENTS) return this.fail(job, `HLS stream exceeds ${MAX_SEGMENTS} segments`);

    const base = path.join(this.dir(), fileName(job.title, job.year, quality, 'ts').replace(/\.ts$/, ''));
    const tsPath = `${base}.ts`;
    if (!(await this.writePartsToFile(job, segments, tsPath))) return;
    await this.finishTs(job, tsPath, `${base}.mp4`, quality);
  }

  private async runDash(job: InternalJob): Promise<void> {
    const { text: mpdText, finalUrl: mpdUrl } = await this.textWithUrl(job.url, Boolean(job.allowLoopback));
    const reps = [...mpdText.matchAll(REP_RE)].map((m) => m[0]);
    let best = '';
    let bestBw = -1;
    for (const rep of reps) {
      const bw = Number(/bandwidth="(\d+)"/i.exec(rep)?.[1] ?? 0);
      if ((/mimeType="video/i.test(rep) || reps.length === 1) && bw > bestBw) {
        bestBw = bw;
        best = rep;
      }
    }
    if (!best) return this.fail(job, 'no video representation found in this DASH stream');

    const repIdx = mpdText.indexOf(best);
    const repId = /id="([^"]+)"/i.exec(best)?.[1] ?? '';
    const repBlock = mpdText.slice(repIdx);
    const repEnd = repBlock.indexOf('</Representation>');
    const tpl =
      SEG_TPL_RE.exec(repEnd >= 0 ? repBlock.slice(0, repEnd) : repBlock)?.[0] ??
      SEG_TPL_RE.exec(mpdText.slice(Math.max(0, mpdText.lastIndexOf('<AdaptationSet', repIdx))))?.[0];
    if (!tpl) return this.fail(job, 'unsupported DASH layout (no SegmentTemplate)');

    const attr = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(tpl)?.[1];
    const timescale = Number(attr('timescale') ?? 1);
    const mediaTpl = attr('media') ?? '';
    const initTpl = attr('initialization');
    const startNumber = Number(attr('startNumber') ?? 1);
    const duration = Number(attr('duration') ?? 0);
    const fill = (tplStr: string, num?: number, time?: number): string =>
      new URL(
        tplStr
          .replace(/\$RepresentationID\$/g, repId)
          .replace(/\$Bandwidth\$/g, String(bestBw))
          .replace(/\$Number(%0(\d+)d)?\$/g, (_m, _f, pad) => formatDashNumber(num, pad))
          .replace(/\$Time\$/g, String(time ?? 0)),
        mpdUrl
      ).toString();

    const parts: string[] = initTpl ? [fill(initTpl)] : [];
    const timeline = TIMELINE_RE.exec(tpl)?.[1];
    if (timeline) {
      let time = 0;
      let num = startNumber;
      for (const s of timeline.matchAll(S_TAG_RE)) {
        const at = (n: string) => Number(new RegExp(`${n}="(\\d+)"`).exec(s[1])?.[1] ?? NaN);
        const d = at('d');
        const r = Number.isNaN(at('r')) ? 0 : at('r');
        const t = at('t');
        if (!Number.isFinite(d) || d <= 0 || r < 0) continue;
        if (!Number.isNaN(t) && time === 0) time = t;
        for (let i = 0; i <= r; i++) {
          if (parts.length >= MAX_SEGMENTS) return this.fail(job, `DASH stream exceeds ${MAX_SEGMENTS} segments`);
          parts.push(fill(mediaTpl, num++, time));
          time += d;
        }
      }
    } else if (duration > 0 && timescale > 0) {
      const m = MPD_DUR_RE.exec(mpdText);
      const mediaDur = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
      const count = mediaDur > 0 ? Math.ceil(mediaDur / (duration / timescale)) : 600;
      if (!Number.isFinite(count) || count > MAX_SEGMENTS) {
        return this.fail(job, `DASH stream exceeds ${MAX_SEGMENTS} segments`);
      }
      for (let i = 0; i < count; i++) {
        try { parts.push(fill(mediaTpl, startNumber + i)); } catch { break; }
      }
    } else {
      return this.fail(job, 'unsupported DASH segment addressing');
    }

    const target = path.join(this.dir(), fileName(job.title, job.year, job.quality, 'mp4'));
    if (!(await this.writePartsToFile(job, parts, target))) return;
    this.complete(job, target);
    this.log.info({ id: job.id, file: target }, 'download complete');
  }

  private async runFile(job: InternalJob): Promise<void> {
    const rawExt = path.extname(job.url.split('?')[0]).replace(/^\./, '').toLowerCase();
    const ext = ALLOWED_EXTS.has(rawExt) ? rawExt : 'mp4';
    const target = path.join(this.dir(), fileName(job.title, job.year, job.quality, ext));
    const res = await streamRequest(job.url, { dispatcher: this.dispatcher, allowLoopback: Boolean(job.allowLoopback) });
    if (MPEGURL_RE.test(res.headers.get('content-type') ?? '')) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      await this.runHls(job);
      return;
    }
    const total = Number(res.headers.get('content-length') ?? 0);
    if (total > MAX_JOB_BYTES) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      return this.fail(job, 'download exceeds maximum job size');
    }
    job.totalBytes = total;
    const out = fs.createWriteStream(target);
    let streamErr: Error | null = null;
    out.on('error', (err) => { streamErr = err; });
    const reader = res.body?.getReader();
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        if (streamErr) throw streamErr;
        if (!(await this.gate(job))) {
          void reader.cancel().catch(() => undefined);
          this.fail(job, 'cancelled');
          out.close();
          return;
        }
        if (!value) continue;
        if (job.receivedBytes + value.byteLength > MAX_JOB_BYTES) {
          void reader.cancel().catch(() => undefined);
          out.close();
          safeUnlink(target);
          return this.fail(job, 'download exceeds maximum job size');
        }
        job.receivedBytes += value.byteLength;
        await writeChecked(out, value);
        job.progress = total > 0 ? Math.min(0.99, job.receivedBytes / total) : -1;
        if (job.receivedBytes % (4 * 1024 * 1024) < value.byteLength) this.onEvent();
      }
      if (streamErr) throw streamErr;
      await new Promise<void>((r) => out.end(r));
    } finally {
      reader?.releaseLock();
    }
    this.complete(job, target);
  }

  private async finishTs(job: InternalJob, tsPath: string, mp4Path: string, quality?: string): Promise<void> {
    if (quality && !job.quality) job.quality = quality;
    const hasFf = DownloadManager.hasFfmpeg();
    if (hasFf && (await DownloadManager.audioStateAsync(tsPath)) === 'no') {
      safeUnlink(tsPath);
      return this.fail(job, 'This stream has no sound, so it is not downloaded');
    }
    if (!hasFf) return this.complete(job, tsPath);
    const code = await this.remux(tsPath, mp4Path);
    const good = code === 0 && this.credible(tsPath, mp4Path);
    safeUnlink(good ? tsPath : mp4Path);
    this.complete(job, good ? mp4Path : tsPath);
    this.log.info({ id: job.id, file: job.filePath, remux: code }, 'download complete');
  }

  private credible(tsPath: string, mp4Path: string): boolean {
    try {
      if (!fs.existsSync(mp4Path)) return false;
      const mp4 = fs.statSync(mp4Path).size;
      return mp4 > 1024 && mp4 > fs.statSync(tsPath).size * 0.25;
    } catch {
      return false;
    }
  }

  private remux(tsPath: string, mp4Path: string): Promise<number> {
    return new Promise((resolve) => {
      const ff = spawn('ffmpeg', ['-y', '-i', tsPath, '-c', 'copy', '-movflags', '+faststart', mp4Path], { stdio: 'ignore' });
      ff.on('close', (code) => resolve(typeof code === 'number' ? code : 1));
      ff.on('error', () => resolve(1));
    });
  }
}
