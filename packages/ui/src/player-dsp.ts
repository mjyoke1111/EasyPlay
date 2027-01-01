/**
 * Cinema Player v3 Engine:
 * 1. Real-Time Cinema Video Engine (hardware-composited CSS/SVG filter presets, auto-lightweight on TVs,
 *    plus native sync to Android TextureView/RenderEffect & iOS CoreImage/Metal)
 * 2. Pro Audio DSP Rack (lazy Web Audio 5-band parametric/shelving EQ + Vocal Clarity + Night Compressor
 *    + Mono Downmix + DelayNode + 400% Gain + Post-Gain Soft-Clip Limiter) with native sync to
 *    Android Media3 ExoPcmDspProcessor and iOS AVPlayer bridges.
 */

import { readJsonLs, writeJsonLs } from './storage';

export type VideoPresetId = 'off' | 'cinema' | 'vivid' | 'anime' | 'night' | 'hdrPop' | 'custom';
export type EqPresetId = 'flat' | 'cinema' | 'dialogue' | 'night' | 'bass' | 'anime' | 'custom';

export interface VideoEnhanceConfig {
  preset: VideoPresetId;
  brightness: number; // 20..200 (100 default)
  contrast: number;   // 20..200 (100 default)
  saturation: number; // 0..200 (100 default)
  gamma: number;      // 50..200 (100 default)
  warmth: number;     // -40..40 (0 default, <0 cool, >0 warm)
  sharpen: number;    // 0..100 (0 default, SVG convolve unsharp / native sharpen)
  hue: number;        // -180..180 (0 default)
  ambientGlow: boolean;
  /** Ambient light timing in ms: − delays, + advances up to the latest buffered sample. */
  lightShift: number;
}

export type EqGains5 = [number, number, number, number, number];

export interface AudioDspConfig {
  boost: number;         // 100..400 (%)
  dialogueBoost: boolean;
  nightMode: boolean;
  mono: boolean;
  eqPreset: EqPresetId;
  eqGains: EqGains5;     // 5 bands -12..+12 dB
  delayMs: number;       // -5000..+5000 ms (50 ms steps)
}

export const VIDEO_PRESET_LABELS: ReadonlyArray<readonly [VideoPresetId, string]> = [
  ['off', 'Off'],
  ['cinema', 'Cinema'],
  ['vivid', 'Vivid'],
  ['anime', 'Anime Crisp'],
  ['night', 'Night OLED'],
  ['hdrPop', 'HDR Pop'],
  ['custom', 'Custom']
];

export const VIDEO_PRESETS: Record<Exclude<VideoPresetId, 'custom'>, Omit<VideoEnhanceConfig, 'preset' | 'ambientGlow' | 'lightShift'>> = {
  off:    { brightness: 100, contrast: 100, saturation: 100, gamma: 100, warmth: 0,  sharpen: 0,  hue: 0 },
  cinema: { brightness: 98,  contrast: 112, saturation: 106, gamma: 104, warmth: 8,  sharpen: 15, hue: 0 },
  vivid:  { brightness: 104, contrast: 116, saturation: 132, gamma: 100, warmth: 4,  sharpen: 25, hue: 0 },
  anime:  { brightness: 102, contrast: 114, saturation: 124, gamma: 100, warmth: 0,  sharpen: 55, hue: 0 },
  night:  { brightness: 86,  contrast: 108, saturation: 92,  gamma: 92,  warmth: 18, sharpen: 0,  hue: 0 },
  hdrPop: { brightness: 106, contrast: 122, saturation: 128, gamma: 112, warmth: 4,  sharpen: 30, hue: 0 }
};

export const VIDEO_DEFAULTS: VideoEnhanceConfig = {
  preset: 'off',
  brightness: 100,
  contrast: 100,
  saturation: 100,
  gamma: 100,
  warmth: 0,
  sharpen: 0,
  hue: 0,
  ambientGlow: false,
  lightShift: 0
};

export const EQ_PRESET_LABELS: ReadonlyArray<readonly [EqPresetId, string]> = [
  ['flat', 'Flat'],
  ['cinema', 'Cinema'],
  ['dialogue', 'Dialogue'],
  ['night', 'Night'],
  ['bass', 'Bass Boost'],
  ['anime', 'Anime'],
  ['custom', 'Custom']
];

/** 5-band cinema EQ center frequencies (Hz): sub-bass, warmth, midrange, presence, air. */
export const EQ_BANDS_HZ = [60, 230, 910, 3600, 14000] as const;
export const EQ_BAND_LABELS = ['60 Hz', '230 Hz', '910 Hz', '3.6 kHz', '14 kHz'] as const;
export const BOOST_PRESETS = [100, 150, 200, 300, 400] as const;

export interface PictureSliderDef {
  key: 'brightness' | 'contrast' | 'saturation' | 'gamma' | 'warmth' | 'hue' | 'sharpen';
  label: string;
  min: number;
  max: number;
  step: number;
  def: number;
  unit: string;
  nonTvOnly?: boolean;
}

export const PICTURE_SLIDERS: readonly PictureSliderDef[] = [
  { key: 'brightness', label: 'Brightness', min: 20, max: 200, step: 2, def: 100, unit: '%' },
  { key: 'contrast', label: 'Contrast', min: 20, max: 200, step: 2, def: 100, unit: '%' },
  { key: 'saturation', label: 'Saturation', min: 0, max: 200, step: 2, def: 100, unit: '%' },
  { key: 'gamma', label: 'Gamma', min: 50, max: 200, step: 2, def: 100, unit: '%' },
  { key: 'warmth', label: 'Warmth', min: -40, max: 40, step: 2, def: 0, unit: '' },
  { key: 'hue', label: 'Hue', min: -180, max: 180, step: 5, def: 0, unit: '°' },
  { key: 'sharpen', label: 'Sharpen', min: 0, max: 100, step: 5, def: 0, unit: '%', nonTvOnly: true }
];

export const EQ_PRESET_GAINS: Record<Exclude<EqPresetId, 'custom'>, readonly [number, number, number, number, number]> = {
  flat:     [0,   0,   0,   0,   0],
  cinema:   [3.5, 1.5, -1,  2.5, 2],
  dialogue: [-3,  -1,  2.5, 4.5, 1],
  night:    [-4,  -1,  2,   3.5, -1.5],
  bass:     [6,   3.5, 0,   1,   1.5],
  anime:    [2,   0,   1.5, 3,   3.5]
};

export const AUDIO_DSP_DEFAULTS: AudioDspConfig = {
  boost: 100,
  dialogueBoost: false,
  nightMode: false,
  mono: false,
  eqPreset: 'flat',
  eqGains: [0, 0, 0, 0, 0],
  delayMs: 0
};

const VIDEO_KEY = 'easyplay.videoEngine.v3';
const DSP_KEY = 'easyplay.audioDsp.v3';
const LEGACY_ENHANCE_KEY = 'easyplay.enhance';

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function clampEqGains5(raw: unknown, fallback: readonly [number, number, number, number, number]): EqGains5 {
  const arr = Array.isArray(raw) ? raw : [];
  return [
    clampNum(arr[0], -12, 12, fallback[0]),
    clampNum(arr[1], -12, 12, fallback[1]),
    clampNum(arr[2], -12, 12, fallback[2]),
    clampNum(arr[3], -12, 12, fallback[3]),
    clampNum(arr[4], -12, 12, fallback[4])
  ];
}

/** Upstream `lightShift`: −3000..+2000 ms in 50 ms increments (0 = reset). */
export const LIGHT_SHIFT_MIN = -3000;
export const LIGHT_SHIFT_MAX = 2000;
export const LIGHT_SHIFT_STEP = 50;
export const LIGHT_SHIFT_HELP = '− delays the light. + pushes the light forward only as far as buffered samples allow. With no future samples, including on live streams, + works like 0.';
export function normalizeLightShift(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.max(LIGHT_SHIFT_MIN, Math.min(LIGHT_SHIFT_MAX, n));
  return Math.round(clamped / LIGHT_SHIFT_STEP) * LIGHT_SHIFT_STEP || 0;
}
/** Human label for the Light timing control, matching upstream (`+0.25 s`). */
export function formatLightShift(ms: number): string {
  const v = normalizeLightShift(ms);
  if (v === 0) return '0';
  return `${v > 0 ? '+' : '-'}${(Math.abs(v) / 1000).toFixed(2)} s`;
}

/** Ambient glow pacing (mirrors upstream Glow: read 4×/s, glide at 50 ms steps). */
export const AMBIENT_SAMPLE_MS = 250;
export const AMBIENT_STEP_MS = 50;
export const AMBIENT_STEP_FACTOR = 0.4;

// Retain the full delay window plus an extra sample for timer jitter.
const AMBIENT_CAPACITY = Math.ceil(-LIGHT_SHIFT_MIN / AMBIENT_SAMPLE_MS) + 2;

export class AmbientSampleBuffer {
  private readonly samples: { timeMs: number; rgb: string }[] = [];

  push(timeMs: number, rgb: string): void {
    if (this.samples.length === AMBIENT_CAPACITY) this.samples.shift();
    this.samples.push({ timeMs, rgb });
  }

  colorAt(nowMs: number, lightShift: number): string | null {
    // Negative delays. Positive advances only through buffered samples: a live
    // video element has no future frames, so + then behaves exactly like 0.
    const cutoff = nowMs + normalizeLightShift(lightShift);
    for (let i = this.samples.length - 1; i >= 0; i--) {
      if (this.samples[i].timeMs <= cutoff) return this.samples[i].rgb;
    }
    return null; // Still filling the delay window; never show a frame early.
  }

  clear(): void {
    this.samples.length = 0;
  }
}

/** @deprecated Legacy easing helper; playback now shifts samples, not the glide factor. */
export function ambientStepFactorForShift(lightShiftMs: number): number {
  const shift = normalizeLightShift(lightShiftMs);
  if (shift === 0) return AMBIENT_STEP_FACTOR;
  // ±3 s spans roughly 0.18 (very held back) .. 0.75 (nearly instant).
  const scaled = AMBIENT_STEP_FACTOR + (shift / 3000) * 0.35;
  return Math.max(0.15, Math.min(0.8, scaled));
}

/** One ambient-glow animation step toward the selected frame color. */
export function stepAmbientRgb(current: string, target: string, factor = AMBIENT_STEP_FACTOR): { rgb: string; done: boolean } {
  const parse = (v: string): [number, number, number] | null => {
    const m = /^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/.exec(v.trim());
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const c = parse(current);
  const t = parse(target);
  if (!t) return { rgb: current, done: true };
  if (!c) return { rgb: `${t[0]}, ${t[1]}, ${t[2]}`, done: true };
  const out: number[] = [];
  for (let i = 0; i < 3; i++) {
    const d = t[i] - c[i];
    if (Math.abs(d) < 1) { out.push(t[i]); continue; }
    const moved = Math.round(c[i] + d * factor);
    // Integer channels must still progress by at least one unit toward the target.
    out.push(moved === c[i] ? c[i] + (d > 0 ? 1 : -1) : moved);
  }
  const done = out[0] === t[0] && out[1] === t[1] && out[2] === t[2];
  return { rgb: `${out[0]}, ${out[1]}, ${out[2]}`, done };
}

export function isVideoEnhanceActive(cfg: VideoEnhanceConfig): boolean {
  return (
    cfg.brightness !== 100 ||
    cfg.contrast !== 100 ||
    cfg.saturation !== 100 ||
    cfg.gamma !== 100 ||
    cfg.warmth !== 0 ||
    cfg.sharpen !== 0 ||
    cfg.hue !== 0 ||
    cfg.ambientGlow
  );
}

export function loadVideoEnhance(isTv: boolean): VideoEnhanceConfig {
  let p = readJsonLs<Partial<VideoEnhanceConfig> | null>(VIDEO_KEY, null);
  if (!p) {
    const leg = readJsonLs<{ brightness?: number; contrast?: number; saturation?: number; hue?: number } | null>(LEGACY_ENHANCE_KEY, null);
    if (leg && (
      (typeof leg.brightness === 'number' && leg.brightness !== 100) ||
      (typeof leg.contrast === 'number' && leg.contrast !== 100) ||
      (typeof leg.saturation === 'number' && leg.saturation !== 100) ||
      (typeof leg.hue === 'number' && leg.hue !== 0)
    )) {
      p = {
        preset: 'custom',
        brightness: leg.brightness,
        contrast: leg.contrast,
        saturation: leg.saturation,
        hue: leg.hue
      };
    }
  }
  if (!p) return { ...VIDEO_DEFAULTS };
  const preset: VideoPresetId =
    p.preset && ['off', 'cinema', 'vivid', 'anime', 'night', 'hdrPop', 'custom'].indexOf(p.preset) >= 0
      ? p.preset
      : 'off';
  return {
    preset,
    brightness: clampNum(p.brightness, 20, 200, 100),
    contrast: clampNum(p.contrast, 20, 200, 100),
    saturation: clampNum(p.saturation, 0, 200, 100),
    gamma: clampNum(p.gamma, 50, 200, 100),
    warmth: clampNum(p.warmth, -40, 40, 0),
    sharpen: isTv ? 0 : clampNum(p.sharpen, 0, 100, 0),
    hue: clampNum(p.hue, -180, 180, 0),
    ambientGlow: isTv ? false : Boolean(p.ambientGlow),
    lightShift: normalizeLightShift(p.lightShift)
  };
}

export function saveVideoEnhance(cfg: VideoEnhanceConfig): void {
  writeJsonLs(VIDEO_KEY, cfg);
}

export function loadAudioDsp(): AudioDspConfig {
  let p = readJsonLs<Partial<AudioDspConfig> | null>(DSP_KEY, null);
  if (!p) {
    const leg = readJsonLs<{ boost?: number } | null>(LEGACY_ENHANCE_KEY, null);
    if (leg && typeof leg.boost === 'number' && leg.boost > 100) {
      p = { boost: leg.boost };
    }
  }
  if (!p) return { ...AUDIO_DSP_DEFAULTS, eqGains: [...AUDIO_DSP_DEFAULTS.eqGains] as EqGains5 };
  const eqPreset: EqPresetId =
    p.eqPreset && ['flat', 'cinema', 'dialogue', 'night', 'bass', 'anime', 'custom'].indexOf(p.eqPreset) >= 0
      ? p.eqPreset
      : 'flat';
  const presetFallback = eqPreset === 'custom' ? EQ_PRESET_GAINS.flat : EQ_PRESET_GAINS[eqPreset];
  return {
    boost: clampNum(p.boost, 100, 400, 100),
    dialogueBoost: Boolean(p.dialogueBoost),
    nightMode: Boolean(p.nightMode),
    mono: Boolean(p.mono),
    eqPreset,
    eqGains: clampEqGains5(p.eqGains, presetFallback),
    delayMs: Math.round(clampNum(p.delayMs, -5000, 5000, 0) / 50) * 50
  };
}

export function saveAudioDsp(cfg: AudioDspConfig): void {
  writeJsonLs(DSP_KEY, cfg);
}

export function boostToDb(boostPct: number): number {
  const pct = clampNum(boostPct, 100, 400, 100);
  return 20 * Math.log10(pct / 100);
}

export function formatBoostLabel(boostPct: number): string {
  const pct = Math.round(clampNum(boostPct, 100, 400, 100));
  if (pct <= 100) return 'Off';
  return `${pct}% (+${boostToDb(pct).toFixed(1)} dB)`;
}

export function effectiveEqGains(cfg: AudioDspConfig): EqGains5 {
  if (cfg.eqPreset === 'custom') {
    return clampEqGains5(cfg.eqGains, EQ_PRESET_GAINS.flat);
  }
  const g = EQ_PRESET_GAINS[cfg.eqPreset] || EQ_PRESET_GAINS.flat;
  return [g[0], g[1], g[2], g[3], g[4]];
}

/** Computes a 3x3 unsharp kernel string for `<feConvolveMatrix>`. */
export function sharpenMatrixValues(sharpenPct: number): string {
  const s = clampNum(sharpenPct, 0, 100, 0) / 100;
  const edge = -(s * 0.45);
  const center = 1 - edge * 4;
  const e = edge.toFixed(3);
  const c = center.toFixed(3);
  return `0 ${e} 0 ${e} ${c} ${e} 0 ${e} 0`;
}

/** Computes the SVG `<feFuncR/G/B exponent>` string for gamma (100% -> 1.000, >100% lifts shadows). */
export function gammaExponent(gammaPct: number): string {
  return (100 / clampNum(gammaPct, 50, 200, 100)).toFixed(3);
}

/** Builds a GPU-composited CSS `filter` string; automatically omits SVG sharpen/gamma on TVs. */
export function buildVideoCssFilter(
  cfg: VideoEnhanceConfig,
  isTv: boolean,
  sharpenFilterId = 'ep-cinema-sharpen',
  gammaFilterId = 'ep-cinema-gamma'
): string | undefined {
  const parts: string[] = [];
  if (cfg.brightness > 100) parts.push(`brightness(${cfg.brightness}%)`);
  if (cfg.contrast !== 100) parts.push(`contrast(${cfg.contrast}%)`);
  if (cfg.saturation !== 100) parts.push(`saturate(${cfg.saturation}%)`);
  if (cfg.warmth > 0) parts.push(`sepia(${cfg.warmth}%)`);
  const effHue = cfg.hue + (cfg.warmth < 0 ? Math.round(cfg.warmth * 0.45) : 0);
  if (effHue !== 0) parts.push(`hue-rotate(${effHue}deg)`);
  if (!isTv && cfg.gamma !== 100) parts.push(`url(#${gammaFilterId})`);
  if (!isTv && cfg.sharpen > 0) parts.push(`url(#${sharpenFilterId})`);
  return parts.length ? parts.join(' ') : undefined;
}

export function clampAudioDelaySec(delayMs: number, maxDelaySec = 5): number {
  const hi = typeof maxDelaySec === 'number' && isFinite(maxDelaySec) && maxDelaySec > 0 ? maxDelaySec : 0;
  const ms = typeof delayMs === 'number' && isFinite(delayMs) ? delayMs : 0;
  if (ms <= 0 || hi <= 0) return 0;
  return Math.max(0, Math.min(hi, ms / 1000));
}

function setAudioParamSafe(param: AudioParam | null | undefined, value: number, now: number, lo?: number, hi?: number): void {
  if (!param || !isFinite(value)) return;
  let v = value;
  if (typeof lo === 'number' && isFinite(lo)) v = Math.max(lo, v);
  if (typeof hi === 'number' && isFinite(hi)) v = Math.min(hi, v);
  if (typeof param.minValue === 'number' && isFinite(param.minValue)) v = Math.max(param.minValue, v);
  if (typeof param.maxValue === 'number' && isFinite(param.maxValue)) v = Math.min(param.maxValue, v);
  try {
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(v, isFinite(now) ? now : 0, 0.02);
    } else {
      param.value = v;
    }
  } catch {
    try { param.value = v; } catch { /* ignore */ }
  }
}

export function isDspActive(cfg: AudioDspConfig, softwareVolume = false): boolean {
  const gains = effectiveEqGains(cfg);
  let hasEq = false;
  for (let i = 0; i < gains.length; i++) {
    if (Math.abs(gains[i]) > 0.05) { hasEq = true; break; }
  }
  return Boolean(
    softwareVolume ||
    cfg.boost > 100 ||
    cfg.dialogueBoost ||
    cfg.nightMode ||
    cfg.mono ||
    cfg.eqPreset !== 'flat' ||
    hasEq ||
    cfg.delayMs > 0
  );
}

/**
 * Lazily attached Web Audio Pro DSP Rack:
 * MediaElementSource -> 5-Band EQ -> Vocal Clarity HP/Presence -> Night Compressor -> DelayNode -> Master Gain -> Safety Limiter -> Destination
 */
export class AudioDspRack {
  private ctx: AudioContext | null = null;
  private src: MediaElementAudioSourceNode | null = null;
  private eqNodes: BiquadFilterNode[] = [];
  private voiceHp: BiquadFilterNode | null = null;
  private voicePresence: BiquadFilterNode | null = null;
  private voiceClarity: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private delay: DelayNode | null = null;
  private gain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private attached = false;
  private maxDelaySec = 0;
  private lastVolume = 1;
  private softwareVolume = false;

  isAttached(): boolean {
    return this.attached && Boolean(this.ctx) && this.ctx?.state !== 'closed';
  }

  resumeIfSuspended(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return;
    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') void p.catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
  }

  attach(video: HTMLVideoElement): boolean {
    if (this.isAttached()) {
      this.resumeIfSuspended();
      return true;
    }
    if (this.attached || this.ctx) {
      this.dispose();
    }
    const AudioCtx = typeof window !== 'undefined'
      ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
    if (!AudioCtx) return false;
    let ctx: AudioContext;
    try {
      ctx = new AudioCtx();
    } catch {
      return false;
    }
    try {
      const src = ctx.createMediaElementSource(video);
      const eqNodes: BiquadFilterNode[] = [];
      let head: AudioNode = src;

      for (let i = 0; i < EQ_BANDS_HZ.length; i++) {
        const f = ctx.createBiquadFilter();
        f.type = i === 0 ? 'lowshelf' : i === EQ_BANDS_HZ.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = EQ_BANDS_HZ[i];
        if (f.type === 'peaking') f.Q.value = 1.1;
        f.gain.value = 0;
        head.connect(f);
        head = f;
        eqNodes.push(f);
      }

      // Voice Clarity stage (300Hz - 3.4kHz vocal presence)
      const voiceHp = ctx.createBiquadFilter();
      voiceHp.type = 'highpass';
      voiceHp.frequency.value = 20;

      const voicePresence = ctx.createBiquadFilter();
      voicePresence.type = 'peaking';
      voicePresence.frequency.value = 1400;
      voicePresence.Q.value = 0.85;
      voicePresence.gain.value = 0;

      const voiceClarity = ctx.createBiquadFilter();
      voiceClarity.type = 'peaking';
      voiceClarity.frequency.value = 3000;
      voiceClarity.Q.value = 1.1;
      voiceClarity.gain.value = 0;

      // Night Mode Dynamics Compressor
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = 0;
      compressor.knee.value = 0;
      compressor.ratio.value = 1;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.2;

      // Audio Sync Delay (0..5.0s positive delay in WebAudio; gracefully step down maxDelayTime if constrained)
      let delay: DelayNode | null = null;
      let maxDelaySec = 0;
      const delayLimits = [5.0, 2.0, 1.0];
      for (let i = 0; i < delayLimits.length; i++) {
        try {
          const lim = delayLimits[i];
          const node = ctx.createDelay(lim);
          node.delayTime.value = 0;
          delay = node;
          const nodeMax = typeof node.delayTime.maxValue === 'number' && isFinite(node.delayTime.maxValue)
            ? node.delayTime.maxValue
            : lim;
          maxDelaySec = Math.max(0, Math.min(lim, nodeMax));
          break;
        } catch {
          delay = null;
        }
      }

      const gain = ctx.createGain();
      gain.gain.value = 1;

      // Post-gain transparent soft-clip brickwall limiter so 400% boost never harshly clips
      let limiter: DynamicsCompressorNode | null = null;
      try {
        limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = 0;
        limiter.knee.value = 0;
        limiter.ratio.value = 1;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.08;
      } catch {
        limiter = null;
      }

      head.connect(voiceHp);
      voiceHp.connect(voicePresence);
      voicePresence.connect(voiceClarity);
      voiceClarity.connect(compressor);
      if (delay) {
        compressor.connect(delay);
        delay.connect(gain);
      } else {
        compressor.connect(gain);
      }
      if (limiter) {
        gain.connect(limiter);
        limiter.connect(ctx.destination);
      } else {
        gain.connect(ctx.destination);
      }

      this.ctx = ctx;
      this.src = src;
      this.eqNodes = eqNodes;
      this.voiceHp = voiceHp;
      this.voicePresence = voicePresence;
      this.voiceClarity = voiceClarity;
      this.compressor = compressor;
      this.delay = delay;
      this.maxDelaySec = maxDelaySec;
      this.gain = gain;
      this.limiter = limiter;
      this.attached = true;
      this.resumeIfSuspended();
      return true;
    } catch {
      try {
        if (ctx.state !== 'closed') {
          const p = ctx.close();
          if (p && typeof p.catch === 'function') void p.catch(() => undefined);
        }
      } catch { /* ignore */ }
      return false;
    }
  }

  apply(cfg: AudioDspConfig, volume: number, softwareVolume: boolean): void {
    this.lastVolume = clampNum(volume, 0, 1, 1);
    this.softwareVolume = softwareVolume;
    if (!this.isAttached() || !this.ctx) return;
    this.resumeIfSuspended();
    const now = this.ctx.currentTime;
    const gains = effectiveEqGains(cfg);
    let anyPositiveEq = false;
    for (let i = 0; i < this.eqNodes.length; i++) {
      const g = gains[i] || 0;
      if (g > 0.25) anyPositiveEq = true;
      setAudioParamSafe(this.eqNodes[i].gain, g, now, -24, 24);
    }
    if (this.voiceHp) {
      setAudioParamSafe(this.voiceHp.frequency, cfg.dialogueBoost ? 160 : 20, now, 10, 20000);
    }
    if (this.voicePresence) {
      setAudioParamSafe(this.voicePresence.gain, cfg.dialogueBoost ? 4.5 : 0, now, -24, 24);
    }
    if (this.voiceClarity) {
      setAudioParamSafe(this.voiceClarity.gain, cfg.dialogueBoost ? 5.5 : 0, now, -24, 24);
    }
    if (this.compressor) {
      if (cfg.nightMode) {
        setAudioParamSafe(this.compressor.threshold, -28, now, -100, 0);
        setAudioParamSafe(this.compressor.knee, 18, now, 0, 40);
        setAudioParamSafe(this.compressor.ratio, 8, now, 1, 20);
        setAudioParamSafe(this.compressor.attack, 0.004, now, 0, 1);
        setAudioParamSafe(this.compressor.release, 0.18, now, 0, 1);
      } else {
        setAudioParamSafe(this.compressor.threshold, 0, now, -100, 0);
        setAudioParamSafe(this.compressor.knee, 0, now, 0, 40);
        setAudioParamSafe(this.compressor.ratio, 1, now, 1, 20);
      }
    }
    if (this.delay && this.maxDelaySec > 0) {
      // Web Audio DelayNode only supports [0, maxDelayTime]; negative delayMs safely clamps to 0.
      const delaySec = clampAudioDelaySec(cfg.delayMs, this.maxDelaySec);
      setAudioParamSafe(this.delay.delayTime, delaySec, now, 0, this.maxDelaySec);
    }
    if (this.gain) {
      try {
        this.gain.channelCountMode = cfg.mono ? 'explicit' : 'max';
        this.gain.channelCount = cfg.mono ? 1 : 2;
      } catch {
        /* ignore channelCount unsupported */
      }
      const nightMakeup = cfg.nightMode ? 1.32 : 1;
      const baseVol = this.softwareVolume ? this.lastVolume : 1;
      const boostFactor = clampNum(cfg.boost, 100, 400, 100) / 100;
      setAudioParamSafe(this.gain.gain, baseVol * boostFactor * nightMakeup, now, 0, 6);
    }
    if (this.limiter) {
      const needLimit = cfg.boost > 100 || cfg.nightMode || cfg.dialogueBoost || anyPositiveEq;
      if (needLimit) {
        setAudioParamSafe(this.limiter.threshold, -1.5, now, -100, 0);
        setAudioParamSafe(this.limiter.knee, 6, now, 0, 40);
        setAudioParamSafe(this.limiter.ratio, 20, now, 1, 20);
        setAudioParamSafe(this.limiter.attack, 0.001, now, 0, 1);
        setAudioParamSafe(this.limiter.release, 0.08, now, 0, 1);
      } else {
        setAudioParamSafe(this.limiter.threshold, 0, now, -100, 0);
        setAudioParamSafe(this.limiter.knee, 0, now, 0, 40);
        setAudioParamSafe(this.limiter.ratio, 1, now, 1, 20);
      }
    }
  }

  dispose(): void {
    try { this.src?.disconnect(); } catch { /* ignore */ }
    for (let i = 0; i < this.eqNodes.length; i++) {
      try { this.eqNodes[i].disconnect(); } catch { /* ignore */ }
    }
    try { this.voiceHp?.disconnect(); } catch { /* ignore */ }
    try { this.voicePresence?.disconnect(); } catch { /* ignore */ }
    try { this.voiceClarity?.disconnect(); } catch { /* ignore */ }
    try { this.compressor?.disconnect(); } catch { /* ignore */ }
    try { this.delay?.disconnect(); } catch { /* ignore */ }
    try { this.gain?.disconnect(); } catch { /* ignore */ }
    try { this.limiter?.disconnect(); } catch { /* ignore */ }
    const ctx = this.ctx;
    this.ctx = null;
    this.src = null;
    this.eqNodes = [];
    this.voiceHp = null;
    this.voicePresence = null;
    this.voiceClarity = null;
    this.compressor = null;
    this.delay = null;
    this.gain = null;
    this.limiter = null;
    this.attached = false;
    this.maxDelaySec = 0;
    if (ctx && ctx.state !== 'closed') {
      try {
        const p = ctx.close();
        if (p && typeof p.catch === 'function') void p.catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
  }

  destroy(): void {
    this.dispose();
  }
}

function serializeAudioDspPayload(cfg: AudioDspConfig): string {
  return JSON.stringify({
    boost: clampNum(cfg.boost, 100, 400, 100),
    dialogueBoost: cfg.dialogueBoost,
    nightMode: cfg.nightMode,
    mono: cfg.mono,
    eqPreset: cfg.eqPreset,
    eqGains: effectiveEqGains(cfg),
    delayMs: cfg.delayMs
  });
}

function serializeVideoFilterPayload(cfg: VideoEnhanceConfig): string {
  return JSON.stringify({
    preset: cfg.preset,
    brightness: clampNum(cfg.brightness, 20, 200, 100),
    contrast: clampNum(cfg.contrast, 20, 200, 100),
    saturation: clampNum(cfg.saturation, 0, 200, 100),
    gamma: clampNum(cfg.gamma, 50, 200, 100),
    warmth: clampNum(cfg.warmth, -40, 40, 0),
    sharpen: clampNum(cfg.sharpen, 0, 100, 0),
    hue: clampNum(cfg.hue, -180, 180, 0)
  });
}

/** Syncs DSP state to Android ExoPlayer (PCM DSP processor + fallback DynamicsProcessing). */
export function syncAndroidAudioDsp(cfg: AudioDspConfig): void {
  try {
    const nat = (window as unknown as { EasyPlayNative?: { exoSetAudioDsp?: (json: string) => void } }).EasyPlayNative;
    nat?.exoSetAudioDsp?.(serializeAudioDspPayload(cfg));
  } catch {
    /* non-Android */
  }
}

/** Syncs hardware GPU ColorMatrix / RenderEffect filter to Android ExoPlayer TextureView. */
export function syncAndroidVideoFilter(cfg: VideoEnhanceConfig): void {
  try {
    const nat = (window as unknown as { EasyPlayNative?: { exoSetVideoFilter?: (json: string) => void } }).EasyPlayNative;
    nat?.exoSetVideoFilter?.(serializeVideoFilterPayload(cfg));
  } catch {
    /* non-Android */
  }
}

/** Syncs GPU CoreImage/Metal filter state to iOS NativeAvPlayer. */
export function syncIosVideoFilter(cfg: VideoEnhanceConfig): void {
  try {
    const ios = (window as unknown as { EasyPlayIosNative?: { avSetVideoFilter?: (json: string) => void } }).EasyPlayIosNative;
    ios?.avSetVideoFilter?.(serializeVideoFilterPayload(cfg));
  } catch {
    /* non-iOS */
  }
}

/** Syncs audio DSP state to iOS NativeAvPlayer bridge. */
export function syncIosAudioDsp(cfg: AudioDspConfig): void {
  try {
    const ios = (window as unknown as { EasyPlayIosNative?: { avSetAudioDsp?: (json: string) => void } }).EasyPlayIosNative;
    ios?.avSetAudioDsp?.(serializeAudioDspPayload(cfg));
  } catch {
    /* non-iOS */
  }
}
