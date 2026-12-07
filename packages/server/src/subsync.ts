import { spawn } from 'node:child_process';
import { parseHlsMaster, pickBestHlsVariant } from '@easyplay/core';
import * as nativeMod from './native';
import { getNativeAddon, type EasyPlayNativeAddon, type NativeCue } from './native';
import { streamRequest, type Dispatcher } from './util';
import { Semaphore, assertSafeUrl, hopSsrfOptions } from './ssrf';

export interface Cue {
  start: number;
  end: number;
}

export interface SyncResult {
  offset: number;
  score: number;
  audioSeconds: number;
}

export interface AdvancedSyncResult extends SyncResult {
  driftRatio?: number;
}

type NativeVttSyncResult = {
  offsetSec?: number;
  offset?: number;
  confidence?: number;
  score?: number;
  audioSeconds?: number;
  driftRatio?: number;
};

type SubsyncNativeAddon = EasyPlayNativeAddon & {
  parseVttNative?: (text: string) => NativeCue[];
  estimateOffsetFromVttNative?: (pcm: Buffer, vttText: string, maxShiftSec?: number) => NativeVttSyncResult | null;
};

type ExtendedNativeMod = typeof nativeMod & {
  estimateOffsetFromVttNative?: (pcm: Buffer, vttText: string, maxShiftSec?: number) => NativeVttSyncResult | null;
};

const FFMPEG_SEM = new Semaphore(2, 16);

const FRAME_MS = 20;
const MAX_SHIFT = 90;
const MAX_PCM_BYTES = 32 * 1024 * 1024;
const HLS_URL_RE = /\.m3u8(\?|$)/i;
const HTTP_URL_RE = /^https?:\/\//i;
const VTT_TS_RE = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/;
const VTT_SKIP_BLOCK_RE = /^(?:NOTE|STYLE|REGION)(?:\s|$)/i;
// Colab-calibrated 3-biquad DF2T (`b4hp350_b2lp3000`, fs = 8000 Hz) + `log60_zclip`
const SOS_STAGES: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0.6973310439391813, -1.3946620878783627, 0.6973310439391813, -1.5389701835700744, 0.5990044266793207],
  [1.0, -2.0, 1.0, -1.743774559929908, 0.811798090844394],
  [0.5690355937288493, 1.1380711874576985, 0.5690355937288493, 0.9428090415820634, 0.3333333333333334]
];
const DSP_LOG_GAIN = 60.0;
const DSP_Z_MIN = -2.0;
const DSP_Z_MAX = 3.0;
const DSP_COARSE_STEP_FRAMES = 10;
const DSP_FINE_RADIUS_FRAMES = 12;
const DSP_TOP_K = 6;
const DSP_DRIFT_SCORE_MULT = 1.04;
const DSP_DRIFT_SCORE_ADD = 0.02;
const DSP_DRIFT_Z_MARGIN = 0.5;
const DRIFT_NTSC_TO_PAL = 25.0 / 23.976023976023978;
const DRIFT_PAL_TO_NTSC = 23.976023976023978 / 25.0;

function parseVttTimestamp(raw: string): number {
  const m = VTT_TS_RE.exec(raw);
  if (!m) return NaN;
  const hrs = m[1] ? Number(m[1]) : 0;
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  const fracRaw = m[4];
  const ms = fracRaw.length === 3 ? Number(fracRaw) : fracRaw.length === 2 ? Number(fracRaw) * 10 : Number(fracRaw) * 100;
  const total = hrs * 3600 + mins * 60 + secs + ms / 1000;
  return Number.isFinite(total) ? total : NaN;
}

/** Fast zero-split WebVTT cue timing parser (pure JS fallback). */
export function parseVttCuesJs(text: string): Cue[] {
  if (typeof text !== 'string' || !text.length) return [];
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = src.length;
  const out: Cue[] = [];
  let pos = 0;
  let atBlockStart = true;
  let skippingBlock = false;

  while (pos < len) {
    let nl = src.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let a = pos;
    let b = nl;
    pos = nl + 1;
    while (a < b && src.charCodeAt(a) <= 32) a++;
    while (b > a && src.charCodeAt(b - 1) <= 32) b--;
    if (a === b) {
      atBlockStart = true;
      skippingBlock = false;
      continue;
    }
    const line = src.slice(a, b);
    if (atBlockStart) {
      atBlockStart = false;
      if (VTT_SKIP_BLOCK_RE.test(line)) {
        skippingBlock = true;
        continue;
      }
    }
    if (skippingBlock) continue;
    const arrow = line.indexOf('-->');
    if (arrow <= 0) continue;
    const left = line.slice(0, arrow).trim();
    const rightRest = line.slice(arrow + 3).trimStart();
    let endTokEnd = 0;
    while (endTokEnd < rightRest.length && rightRest.charCodeAt(endTokEnd) > 32) endTokEnd++;
    const right = rightRest.slice(0, endTokEnd);
    const start = parseVttTimestamp(left);
    const end = parseVttTimestamp(right);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
      out.push({ start, end });
    }
  }
  return out;
}

/** Parse WebVTT cue timings for audio auto-sync (native Rust accelerated with pure-JS fallback). */
export function parseVttCues(text: string): Cue[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const native = getNativeAddon() as SubsyncNativeAddon | null;
  if (native?.parseVttNative) {
    try {
      const parsed = native.parseVttNative(text);
      if (Array.isArray(parsed)) {
        const clean: Cue[] = [];
        for (let i = 0; i < parsed.length; i++) {
          const c = parsed[i];
          if (c && Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end > c.start) {
            clean.push({ start: c.start, end: c.end });
          }
        }
        return clean;
      }
    } catch { /* fall back to pure JS */ }
  }
  return parseVttCuesJs(text);
}

export const parseVtt = parseVttCues;

/** Decode any audio/video buffer to 8 kHz mono s16le via ffmpeg (bounded to <=2 concurrent ffmpeg workers). */
export async function decodeToPcm(input: Buffer, timeoutMs = 120000): Promise<Buffer> {
  if (!Buffer.isBuffer(input) || !input.length) {
    throw new Error('could not read the sound: empty input');
  }
  const safeTimeout = Math.max(1000, Math.min(300_000, Number.isFinite(timeoutMs) ? timeoutMs : 120_000));
  const release = await FFMPEG_SEM.acquire();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const ff = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const out: Buffer[] = [];
      let outBytes = 0;
      let err = '';
      let settled = false;
      let hardKill: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        clearTimeout(kill);
        if (hardKill) {
          clearTimeout(hardKill);
          hardKill = null;
        }
      };
      const fail = (e: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        out.length = 0;
        reject(e);
      };
      const terminate = (): void => {
        try { ff.kill('SIGTERM'); } catch { /* ignore */ }
        if (!hardKill) {
          hardKill = setTimeout(() => {
            try { ff.kill('SIGKILL'); } catch { /* ignore */ }
          }, 2000);
          hardKill.unref?.();
        }
      };

      const kill = setTimeout(() => {
        terminate();
        fail(new Error('ffmpeg timed out'));
      }, safeTimeout);
      kill.unref?.();

      ff.stdout.on('data', (d: Buffer) => {
        if (settled || outBytes >= MAX_PCM_BYTES) return;
        const room = MAX_PCM_BYTES - outBytes;
        if (d.length > room) {
          out.push(d.subarray(0, room));
          outBytes += room;
          terminate();
        } else {
          out.push(d);
          outBytes += d.length;
        }
      });
      ff.stderr.on('data', (d: Buffer) => { if (err.length < 4000) err += d.toString(); });
      ff.on('error', (e) => fail(e));
      ff.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const pcm = out.length === 1 ? out[0] : Buffer.concat(out, outBytes);
        out.length = 0;
        if (code !== 0 || pcm.length < 8000 * 2 * 5) {
          return reject(new Error(`could not read the sound${err ? `: ${err.split('\n')[0]}` : ''}`));
        }
        resolve(pcm);
      });
      ff.stdin.on('error', () => undefined);
      ff.stdin.end(input);
    });
  } finally {
    release();
  }
}

/** Fetch a few minutes of stream audio (HLS segments or ranged file head) with SSRF validation. */
export async function fetchAudioHead(opts: {
  url: string;
  headers?: Record<string, string>;
  dispatcher?: Dispatcher;
  seconds?: number;
  maxBytes?: number;
  allowLoopback?: boolean;
}): Promise<Buffer> {
  const allowLoopback = Boolean(opts.allowLoopback);
  assertSafeUrl(opts.url, { allowLoopback });
  const hopOpts = hopSsrfOptions(opts.url, { allowLoopback });
  const hopAllowLoopback = Boolean(hopOpts.allowLoopback);

  const seconds = Math.max(5, Math.min(600, Number.isFinite(opts.seconds) ? (opts.seconds as number) : 180));
  const maxBytes = Math.max(64 * 1024, Math.min(64 * 1024 * 1024, Number.isFinite(opts.maxBytes) ? (opts.maxBytes as number) : 24 * 1024 * 1024));
  const headers = opts.headers ?? {};

  const readCapped = async (url: string, cap: number, allowLb: boolean, extra?: Record<string, string>, timeoutMs = 25000): Promise<Buffer> => {
    const res = await streamRequest(url, {
      headers: extra ? { ...headers, ...extra } : headers,
      dispatcher: opts.dispatcher,
      timeoutMs,
      allowLoopback: allowLb
    });
    if (res.status >= 400) {
      if (res.body) await res.body.cancel().catch(() => undefined);
      throw new Error(`stream answered HTTP ${res.status}`);
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let size = 0;
    let reachedEof = false;
    const reader = res.body.getReader();
    try {
      while (size < cap) {
        const { done, value } = await reader.read();
        if (done) {
          reachedEof = true;
          break;
        }
        if (value && value.byteLength) {
          const room = cap - size;
          const len = Math.min(value.byteLength, room);
          chunks.push(Buffer.from(value.buffer, value.byteOffset, len));
          size += len;
        }
      }
    } finally {
      if (!reachedEof) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    return chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  };

  if (!HLS_URL_RE.test(opts.url)) {
    return readCapped(opts.url, maxBytes, allowLoopback, { range: `bytes=0-${maxBytes - 1}` }, 30000);
  }

  let mediaUrl = opts.url;
  const master = (await readCapped(opts.url, 512 * 1024, allowLoopback)).toString('utf8');
  let playlist = master;
  if (master.includes('#EXT-X-STREAM-INF')) {
    const best = pickBestHlsVariant(parseHlsMaster(master, opts.url));
    if (best?.url) {
      assertSafeUrl(best.url, hopOpts);
      mediaUrl = best.url;
      playlist = (await readCapped(mediaUrl, 1024 * 1024, hopAllowLoopback)).toString('utf8');
    }
  }
  const segments: Array<{ url: string; seconds: number }> = [];
  let pendingDuration = 0;
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) { pendingDuration = Number(line.slice(8).split(',')[0]) || 0; continue; }
    if (line.startsWith('#')) continue;
    try {
      const segUrl = new URL(line, mediaUrl).toString();
      if (HTTP_URL_RE.test(segUrl)) {
        segments.push({ url: segUrl, seconds: pendingDuration > 0 && Number.isFinite(pendingDuration) ? pendingDuration : 4 });
      }
    } catch { /* ignore malformed segment URI */ }
    pendingDuration = 0;
  }
  const parts: Buffer[] = [];
  let totalSeconds = 0;
  let bytes = 0;
  for (const seg of segments) {
    if (totalSeconds >= seconds || bytes >= maxBytes) break;
    try {
      assertSafeUrl(seg.url, hopOpts);
      const cap = Math.min(6 * 1024 * 1024, maxBytes - bytes);
      if (cap <= 0) break;
      const body = await readCapped(seg.url, cap, hopAllowLoopback);
      if (!body.length) continue;
      parts.push(body);
      bytes += body.length;
      totalSeconds += seg.seconds;
    } catch { /* skip dead or blocked segment */ }
  }
  if (!parts.length) throw new Error('no segments of this stream could be read');
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
}

/** Root-mean-square energy per frame (0..1). */
export function envelope(pcm: Buffer, frameMs = FRAME_MS): Float32Array {
  if (!Buffer.isBuffer(pcm) || !pcm.length || !Number.isFinite(frameMs) || frameMs <= 0) {
    return new Float32Array(0);
  }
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
  if (!Number.isFinite(frames) || frames <= 0 || !Number.isFinite(frameMs) || frameMs <= 0) {
    return new Float32Array(0);
  }
  const safeFrames = Math.floor(frames);
  const out = new Float32Array(safeFrames);
  if (!Array.isArray(cues) || !cues.length) return out;
  for (const cue of cues) {
    if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) continue;
    const from = Math.max(0, Math.floor((cue.start * 1000) / frameMs));
    const to = Math.min(safeFrames, Math.ceil((cue.end * 1000) / frameMs));
    for (let f = from; f < to; f++) out[f] = 1;
  }
  return out;
}

/** Cross-correlate cue activity against speech energy to estimate subtitle offset (pure JS). */
export function estimateOffsetJs(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): SyncResult {
  if (!Buffer.isBuffer(pcm) || !pcm.length) return { offset: 0, score: 0, audioSeconds: 0 };
  const speech = envelope(pcm);
  const audioSeconds = (speech.length * FRAME_MS) / 1000;
  if (!speech.length || !Array.isArray(cues) || !cues.length || !Number.isFinite(maxShiftSec) || maxShiftSec < 0) {
    return { offset: 0, score: 0, audioSeconds };
  }
  const wanted = cueEnvelope(cues, speech.length);
  let speechSum = 0;
  for (let i = 0; i < speech.length; i++) speechSum += speech[i];
  const active: number[] = [];
  for (let i = 0; i < wanted.length; i++) if (wanted[i]) active.push(i);
  if (!speechSum || !active.length) return { offset: 0, score: 0, audioSeconds };

  const fps = 1000 / FRAME_MS;
  const maxShift = Math.min(maxShiftSec, Math.floor(audioSeconds / 2)) * fps;
  if (!Number.isFinite(maxShift) || maxShift < 0) return { offset: 0, score: 0, audioSeconds };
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
  const rawOffset = +(bestShift / fps).toFixed(2);
  const rawScore = +score.toFixed(2);
  return {
    offset: Number.isFinite(rawOffset) && rawOffset !== 0 ? rawOffset : 0,
    score: Number.isFinite(rawScore) && rawScore !== 0 ? rawScore : 0,
    audioSeconds
  };
}

/** Cross-correlate cue activity against speech energy to estimate subtitle offset. */
export function estimateOffset(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): SyncResult {
  if (!Buffer.isBuffer(pcm) || !pcm.length || !Array.isArray(cues) || !cues.length) {
    return estimateOffsetJs(pcm, cues, maxShiftSec);
  }
  const native = getNativeAddon();
  if (native) {
    try {
      return native.estimateOffset(pcm, cues, maxShiftSec);
    } catch { /* fall back to JS */ }
  }
  return estimateOffsetJs(pcm, cues, maxShiftSec);
}

function buildCueSpansJs(cues: Cue[], nFrames: number, rate: number): { spans: Array<[number, number]>; activeLen: number } {
  const raw: Array<[number, number]> = [];
  if (!Number.isFinite(rate) || rate <= 0 || nFrames <= 0) return { spans: [], activeLen: 0 };
  for (const cue of cues) {
    if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) continue;
    const rawFrom = Math.floor((cue.start * rate * 1000) / FRAME_MS);
    const rawTo = Math.ceil((cue.end * rate * 1000) / FRAME_MS);
    if (Number.isNaN(rawFrom) || Number.isNaN(rawTo)) continue;
    const from = Math.max(0, Math.min(nFrames, rawFrom));
    const to = Math.max(0, Math.min(nFrames, rawTo));
    if (from < to) raw.push([from, to]);
  }
  if (!raw.length) return { spans: [], activeLen: 0 };
  raw.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  let activeLen = 0;
  let curFrom = raw[0][0];
  let curTo = raw[0][1];
  for (let i = 1; i < raw.length; i++) {
    const [f, t] = raw[i];
    if (f <= curTo) {
      if (t > curTo) curTo = t;
    } else {
      activeLen += curTo - curFrom;
      merged.push([curFrom, curTo]);
      curFrom = f;
      curTo = t;
    }
  }
  activeLen += curTo - curFrom;
  merged.push([curFrom, curTo]);
  return { spans: merged, activeLen };
}

function voiceBandZclipPrefixJs(pcm: Buffer): { prefix: Float64Array; frames: number } | null {
  const samplesPerFrame = 160;
  const bytesPerFrame = samplesPerFrame * 2;
  const frames = Math.floor(pcm.length / bytesPerFrame);
  if (frames === 0) return null;

  const rawLog = new Float64Array(frames);
  const [s0, s1, s2] = SOS_STAGES;
  let z1_0 = 0, z2_0 = 0;
  let z1_1 = 0, z2_1 = 0;
  let z1_2 = 0, z2_2 = 0;
  const invScale = 1 / 32768;
  const invSpf = 1 / samplesPerFrame;
  let sumX = 0;
  let sumX2 = 0;
  let anyEnergy = false;

  for (let f = 0; f < frames; f++) {
    let sumSq = 0;
    const byteBase = f * bytesPerFrame;
    for (let i = 0; i < samplesPerFrame; i++) {
      const x0 = pcm.readInt16LE(byteBase + i * 2) * invScale;
      const y0 = s0[0] * x0 + z1_0;
      z1_0 = s0[1] * x0 - s0[3] * y0 + z2_0;
      z2_0 = s0[2] * x0 - s0[4] * y0;

      const y1 = s1[0] * y0 + z1_1;
      z1_1 = s1[1] * y0 - s1[3] * y1 + z2_1;
      z2_1 = s1[2] * y0 - s1[4] * y1;

      const y2 = s2[0] * y1 + z1_2;
      z1_2 = s2[1] * y1 - s2[3] * y2 + z2_2;
      z2_2 = s2[2] * y1 - s2[4] * y2;

      sumSq += y2 * y2;
    }
    const rms = Math.sqrt(sumSq * invSpf);
    if (rms > 1e-12) anyEnergy = true;
    const lx = Math.log(1 + DSP_LOG_GAIN * rms);
    sumX += lx;
    sumX2 += lx * lx;
    rawLog[f] = lx;
  }

  if (!anyEnergy) return null;
  const mean = sumX / frames;
  const variance = Math.max(0, sumX2 / frames - mean * mean);
  const std = Math.sqrt(variance);
  if (std <= 1e-9) return null;
  const invStd = 1 / (std + 1e-6);

  const prefix = new Float64Array(frames + 1);
  let acc = 0;
  for (let i = 0; i < frames; i++) {
    const z = (rawLog[i] - mean) * invStd;
    const feat = z < DSP_Z_MIN ? DSP_Z_MIN : z > DSP_Z_MAX ? DSP_Z_MAX : z;
    acc += feat;
    prefix[i + 1] = acc;
  }
  return { prefix, frames };
}

function evalShiftWeightedJs(
  prefix: Float64Array,
  spans: Array<[number, number]>,
  sI: number,
  nFrames: number,
  minOverlap: number,
  invTotalCues: number
): number | null {
  let sum = 0;
  let overlap = 0;
  for (let i = 0; i < spans.length; i++) {
    const a = spans[i][0] + sI;
    const b = spans[i][1] + sI;
    if (b <= 0 || a >= nFrames) continue;
    const cLo = a < 0 ? 0 : a;
    const cHi = b > nFrames ? nFrames : b;
    sum += prefix[cHi] - prefix[cLo];
    overlap += cHi - cLo;
  }
  if (overlap < minOverlap) return null;
  const frac = Math.min(1, overlap * invTotalCues);
  return (sum / overlap) * Math.sqrt(frac);
}

function searchCoarseToFineJs(
  prefix: Float64Array,
  spans: Array<[number, number]>,
  totalCueFrames: number,
  maxShiftFrames: number,
  nFrames: number
): { shift: number; score: number; zPeak: number; conf: number } | null {
  const minOverlap = Math.max(1, Math.min(25, totalCueFrames), Math.floor(totalCueFrames * 0.25));
  const invTotalCues = 1 / totalCueFrames;

  let bgSum = 0;
  let bgSumSq = 0;
  let bgCnt = 0;
  const topPeaks: Array<[number, number]> = Array.from({ length: DSP_TOP_K }, () => [-Infinity, 0]);

  for (let shift = -maxShiftFrames; shift <= maxShiftFrames; shift += DSP_COARSE_STEP_FRAMES) {
    const score = evalShiftWeightedJs(prefix, spans, shift, nFrames, minOverlap, invTotalCues);
    if (score === null) continue;
    bgSum += score;
    bgSumSq += score * score;
    bgCnt++;

    let worstIdx = 0;
    for (let idx = 1; idx < DSP_TOP_K; idx++) {
      if (topPeaks[idx][0] < topPeaks[worstIdx][0]) worstIdx = idx;
    }
    if (score > topPeaks[worstIdx][0]) {
      topPeaks[worstIdx] = [score, shift];
    }
  }

  if (!bgCnt) return null;
  const bgMean = bgSum / bgCnt;
  const bgStd = Math.sqrt(Math.max(0, bgSumSq / bgCnt - bgMean * bgMean));

  let bestShift = 0;
  let bestScore = -Infinity;
  for (const [peakScore, peakCenter] of topPeaks) {
    if (peakScore === -Infinity) continue;
    const lo = Math.max(-maxShiftFrames, peakCenter - DSP_FINE_RADIUS_FRAMES);
    const hi = Math.min(maxShiftFrames, peakCenter + DSP_FINE_RADIUS_FRAMES);
    for (let s = lo; s <= hi; s++) {
      const score = evalShiftWeightedJs(prefix, spans, s, nFrames, minOverlap, invTotalCues);
      if (score === null) continue;
      const better = score > bestScore + 1e-6;
      const tieCloser = Math.abs(score - bestScore) <= 1e-6 && Math.abs(s) < Math.abs(bestShift);
      if (better || bestScore === -Infinity || tieCloser) {
        bestScore = score;
        bestShift = s;
      }
    }
  }
  if (bestScore === -Infinity) return null;

  const zPeak = (bestScore - bgMean) / (bgStd + 1e-6);
  const conf = Math.max(0, Math.min(1, (zPeak - 1.0) / 6.0));
  return { shift: bestShift, score: bestScore, zPeak, conf };
}

/** Voice-band 3-biquad (`b4hp350_b2lp3000`) + `log60_zclip` + coarse-to-fine + PAL/NTSC drift sync (pure JS). */
export function estimateOffsetAdvancedJs(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): AdvancedSyncResult {
  if (!Buffer.isBuffer(pcm) || !pcm.length) {
    return { offset: 0, score: 0, audioSeconds: 0, driftRatio: 1 };
  }
  const rawFrames = Math.floor(pcm.length / 320);
  const audioSeconds = (rawFrames * FRAME_MS) / 1000;
  if (!rawFrames || !Array.isArray(cues) || !cues.length || !Number.isFinite(maxShiftSec) || maxShiftSec < 0) {
    return { offset: 0, score: 0, audioSeconds, driftRatio: 1 };
  }
  const built = voiceBandZclipPrefixJs(pcm);
  if (!built) return { offset: 0, score: 0, audioSeconds, driftRatio: 1 };
  const { prefix, frames: nFrames } = built;

  const fps = 1000 / FRAME_MS;
  const maxShiftFrames = Math.round(Math.min(maxShiftSec, Math.floor(audioSeconds / 2)) * fps);
  if (!Number.isFinite(maxShiftFrames) || maxShiftFrames < 0) {
    return { offset: 0, score: 0, audioSeconds, driftRatio: 1 };
  }
  const base = buildCueSpansJs(cues, nFrames, 1);
  if (!base.activeLen) return { offset: 0, score: 0, audioSeconds, driftRatio: 1 };

  const basePeak = searchCoarseToFineJs(prefix, base.spans, base.activeLen, maxShiftFrames, nFrames);
  if (!basePeak) return { offset: 0, score: 0, audioSeconds, driftRatio: 1 };

  let bestShift = basePeak.shift;
  let bestScore = basePeak.score;
  let bestConf = basePeak.conf;
  let bestDrift = 1.0;

  const cueSpan = base.spans.length ? base.spans[base.spans.length - 1][1] - base.spans[0][0] : 0;
  if (audioSeconds >= 30 && cueSpan >= 500) {
    const baseThreshold = Math.max(0, basePeak.score) * DSP_DRIFT_SCORE_MULT + DSP_DRIFT_SCORE_ADD;
    const baseZThreshold = basePeak.zPeak + DSP_DRIFT_Z_MARGIN;
    for (const ratio of [DRIFT_NTSC_TO_PAL, DRIFT_PAL_TO_NTSC]) {
      const d = buildCueSpansJs(cues, nFrames, ratio);
      if (!d.activeLen) continue;
      const cand = searchCoarseToFineJs(prefix, d.spans, d.activeLen, maxShiftFrames, nFrames);
      if (cand && cand.score > baseThreshold && cand.zPeak > baseZThreshold && cand.score > bestScore) {
        bestScore = cand.score;
        bestShift = cand.shift;
        bestConf = cand.conf;
        bestDrift = ratio;
      }
    }
  }

  const rawOffset = +(bestShift / fps).toFixed(2);
  const rawScore = +bestConf.toFixed(2);
  return {
    offset: Number.isFinite(rawOffset) && rawOffset !== 0 ? rawOffset : 0,
    score: Number.isFinite(rawScore) && rawScore !== 0 ? rawScore : 0,
    audioSeconds,
    driftRatio: Math.abs(bestDrift - 1) < 1e-6 ? 1 : Math.round(bestDrift * 1e6) / 1e6
  };
}

/** Voice-band bandpass + PAL/NTSC drift-aware subtitle offset estimator (native Rust with pure-JS fallback). */
export function estimateOffsetAdvanced(pcm: Buffer, cues: Cue[], maxShiftSec = MAX_SHIFT): AdvancedSyncResult {
  if (!Buffer.isBuffer(pcm) || !pcm.length || !Array.isArray(cues) || !cues.length) {
    return estimateOffsetAdvancedJs(pcm, cues, maxShiftSec);
  }
  const native = getNativeAddon();
  if (native?.estimateOffsetAdvanced) {
    try {
      return native.estimateOffsetAdvanced(pcm, cues, maxShiftSec);
    } catch { /* fall back to JS */ }
  }
  return estimateOffsetAdvancedJs(pcm, cues, maxShiftSec);
}

/** Single-pass native VTT-parse + audio sync estimator with pure-JS fallback. */
export function estimateOffsetFromVtt(pcm: Buffer, vttText: string, maxShiftSec = MAX_SHIFT): AdvancedSyncResult {
  if (Buffer.isBuffer(pcm) && pcm.length > 0 && typeof vttText === 'string' && vttText.trim()) {
    const audioSecFallback = (Math.floor(pcm.length / 320) * FRAME_MS) / 1000;
    const normalize = (r: NativeVttSyncResult | null | undefined): AdvancedSyncResult | null => {
      if (!r || typeof r !== 'object') return null;
      const offset = Number.isFinite(r.offset) ? r.offset! : Number.isFinite(r.offsetSec) ? r.offsetSec! : NaN;
      const score = Number.isFinite(r.score) ? r.score! : Number.isFinite(r.confidence) ? r.confidence! : 0;
      if (!Number.isFinite(offset)) return null;
      return {
        offset,
        score,
        audioSeconds: Number.isFinite(r.audioSeconds) ? r.audioSeconds! : audioSecFallback,
        ...(Number.isFinite(r.driftRatio) ? { driftRatio: r.driftRatio } : {})
      };
    };
    const modFn = (nativeMod as ExtendedNativeMod).estimateOffsetFromVttNative;
    if (typeof modFn === 'function') {
      try {
        const res = normalize(modFn(pcm, vttText, maxShiftSec));
        if (res) return res;
      } catch { /* fall through */ }
    }
    const addonFn = (getNativeAddon() as SubsyncNativeAddon | null)?.estimateOffsetFromVttNative;
    if (typeof addonFn === 'function') {
      try {
        const res = normalize(addonFn(pcm, vttText, maxShiftSec));
        if (res) return res;
      } catch { /* fall through */ }
    }
  }
  return estimateOffsetAdvanced(pcm, parseVttCues(vttText), maxShiftSec);
}
