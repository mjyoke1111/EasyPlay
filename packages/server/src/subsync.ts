import { spawn } from 'node:child_process';
import { parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
import { getNativeAddon } from './native';
import { streamRequest, type Dispatcher } from './util';

export interface Cue {
  start: number;
  end: number;
}

export interface SyncResult {
  offset: number;
  score: number;
  audioSeconds: number;
}

const FRAME_MS = 20;
const MAX_SHIFT = 90;
const HLS_URL_RE = /\.m3u8(\?|$)/i;

/** Decode any audio/video buffer to 8 kHz mono s16le via ffmpeg. */
export function decodeToPcm(input: Buffer, timeoutMs = 120000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const out: Buffer[] = [];
    let err = '';
    const kill = setTimeout(() => { ff.kill(); reject(new Error('ffmpeg timed out')); }, timeoutMs);
    ff.stdout.on('data', (d: Buffer) => out.push(d));
    ff.stderr.on('data', (d: Buffer) => { if (err.length < 4000) err += d.toString(); });
    ff.on('error', (e) => { clearTimeout(kill); reject(e); });
    ff.on('close', (code) => {
      clearTimeout(kill);
      const pcm = Buffer.concat(out);
      if (code !== 0 || pcm.length < 8000 * 2 * 5) {
        return reject(new Error(`could not read the sound${err ? `: ${err.split('\n')[0]}` : ''}`));
      }
      resolve(pcm);
    });
    ff.stdin.on('error', () => undefined);
    ff.stdin.end(input);
  });
}

/** Fetch a few minutes of stream audio (HLS segments or ranged file head). */
export async function fetchAudioHead(opts: {
  url: string;
  headers?: Record<string, string>;
  dispatcher?: Dispatcher;
  seconds?: number;
  maxBytes?: number;
}): Promise<Buffer> {
  const seconds = opts.seconds ?? 180;
  const maxBytes = opts.maxBytes ?? 24 * 1024 * 1024;
  const headers = opts.headers ?? {};

  const readCapped = async (url: string, cap: number, extra?: Record<string, string>, timeoutMs = 25000): Promise<Buffer> => {
    const res = await streamRequest(url, {
      headers: extra ? { ...headers, ...extra } : headers,
      dispatcher: opts.dispatcher,
      timeoutMs
    });
    if (res.status >= 400) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      throw new Error(`stream answered HTTP ${res.status}`);
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          size += value.byteLength;
          if (size >= cap) {
            void reader.cancel().catch(() => undefined);
            break;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  };

  if (!HLS_URL_RE.test(opts.url)) {
    return readCapped(opts.url, maxBytes, { range: `bytes=0-${maxBytes - 1}` }, 30000);
  }

  let mediaUrl = opts.url;
  const master = (await readCapped(opts.url, 512 * 1024)).toString('utf8');
  if (master.includes('#EXT-X-STREAM-INF')) {
    const best = pickBestHlsVariant(parseHlsMaster(master, opts.url));
    if (best) mediaUrl = best.url;
  }
  const playlist = (await readCapped(mediaUrl, 1024 * 1024)).toString('utf8');
  const segments: Array<{ url: string; seconds: number }> = [];
  let pendingDuration = 0;
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) { pendingDuration = Number(line.slice(8).split(',')[0]) || 0; continue; }
    if (line.startsWith('#')) continue;
    segments.push({ url: new URL(line, mediaUrl).toString(), seconds: pendingDuration || 4 });
    pendingDuration = 0;
  }
  const parts: Buffer[] = [];
  let totalSeconds = 0;
  let bytes = 0;
  for (const seg of segments) {
    if (totalSeconds >= seconds || bytes >= maxBytes) break;
    try {
      const body = await readCapped(seg.url, 6 * 1024 * 1024);
      parts.push(body);
      bytes += body.length;
      totalSeconds += seg.seconds;
    } catch { /* skip dead segment */ }
  }
  if (!parts.length) throw new Error('no segments of this stream could be read');
  return Buffer.concat(parts);
}

/** Root-mean-square energy per frame (0..1). */
export function envelope(pcm: Buffer, frameMs = FRAME_MS): Float32Array {
  const samplesPerFrame = Math.max(1, Math.round((8000 * frameMs) / 1000));
  const frames = Math.floor(pcm.length / 2 / samplesPerFrame);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * samplesPerFrame;
    for (let i = 0; i < samplesPerFrame; i++) {
      const s = pcm.readInt16LE((base + i) * 2) / 32768;
      sum += s * s;
    }
    out[f] = Math.sqrt(sum / samplesPerFrame);
  }
  return out;
}

/** Binary activity mask (1 per frame covered by a subtitle cue). */
export function cueEnvelope(cues: Cue[], frames: number, frameMs = FRAME_MS): Float32Array {
  const out = new Float32Array(frames);
  for (const cue of cues) {
    const from = Math.max(0, Math.floor((cue.start * 1000) / frameMs));
    const to = Math.min(frames, Math.ceil((cue.end * 1000) / frameMs));
    for (let f = from; f < to; f++) out[f] = 1;
  }
  return out;
}

/** Cross-correlate cue activity against speech energy to estimate subtitle offset (pure JS). */
export function estimateOffsetJs(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): SyncResult {
  const speech = envelope(pcm);
  const audioSeconds = (speech.length * FRAME_MS) / 1000;
  const wanted = cueEnvelope(cues, speech.length);
  let speechSum = 0;
  for (let i = 0; i < speech.length; i++) speechSum += speech[i];
  const active: number[] = [];
  for (let i = 0; i < wanted.length; i++) if (wanted[i]) active.push(i);
  if (!speechSum || !active.length) return { offset: 0, score: 0, audioSeconds };

  const fps = 1000 / FRAME_MS;
  const maxShift = Math.min(maxShiftSec, Math.floor(audioSeconds / 2)) * fps;
  const step = fps / 2;
  let bestShift = 0;
  let bestScore = -Infinity;
  let total = 0;
  let count = 0;

  for (let shift = -maxShift; shift <= maxShift; shift += step) {
    let sum = 0;
    for (let i = 0; i < active.length; i++) {
      const at = Math.round(active[i] + shift);
      if (at >= 0 && at < speech.length) sum += speech[at];
    }
    const score = sum / active.length;
    total += score;
    count++;
    const better = score > bestScore + 1e-4;
    const tieCloser = Math.abs(score - bestScore) <= 1e-4 && Math.abs(shift) < Math.abs(bestShift);
    if (better || bestScore === -Infinity || tieCloser) {
      bestScore = score;
      bestShift = shift;
    }
  }
  if (!count || bestScore === -Infinity) return { offset: 0, score: 0, audioSeconds };
  const mean = total / count;
  const score = mean > 0 ? Math.max(0, Math.min(1, (bestScore - mean) / (mean * 2 + bestScore + 1e-6))) : 0;
  return { offset: +(bestShift / fps).toFixed(2), score: +score.toFixed(2), audioSeconds };
}

/** Cross-correlate cue activity against speech energy to estimate subtitle offset. */
export function estimateOffset(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): SyncResult {
  const native = getNativeAddon();
  if (native && Buffer.isBuffer(pcm) && Array.isArray(cues)) {
    return native.estimateOffset(pcm, cues, maxShiftSec);
  }
  return estimateOffsetJs(pcm, cues, maxShiftSec);
}
