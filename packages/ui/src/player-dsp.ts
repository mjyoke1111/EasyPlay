/**
 * Cinema Player v3 Engine:
 * 1. Real-Time Cinema Video Engine (hardware-composited CSS/SVG filter presets, auto-lightweight on TVs)
 * 2. Pro Audio DSP Rack (lazy Web Audio 5-band EQ + Vocal Clarity + Night Compressor + DelayNode + Gain)
 *    with automatic sync to Android ExoPlayer (`EasyPlayNative.exoSetAudioDsp`).
 */

export type VideoPresetId = 'off' | 'cinema' | 'vivid' | 'anime' | 'night' | 'custom';
export type EqPresetId = 'flat' | 'cinema' | 'dialogue' | 'night' | 'bass' | 'anime';

export interface VideoEnhanceConfig {
  preset: VideoPresetId;
  brightness: number; // 20..140 (100 default)
  contrast: number;   // 20..140 (100 default)
  saturation: number; // 0..200 (100 default)
  warmth: number;     // 0..40 (0 default, sepia %)
  sharpen: number;    // 0..100 (0 default, SVG convolve unsharp)
  hue: number;        // -180..180 (0 default)
  ambientGlow: boolean;
}

export interface AudioDspConfig {
  boost: number;         // 100..300 (%)
  dialogueBoost: boolean;
  nightMode: boolean;
  eqPreset: EqPresetId;
  delayMs: number;       // -5000..+5000 ms (50 ms steps)
}

export const VIDEO_PRESET_LABELS: ReadonlyArray<readonly [VideoPresetId, string]> = [
  ['off', 'Off'],
  ['cinema', 'Cinema'],
  ['vivid', 'Vivid'],
  ['anime', 'Anime Crisp'],
  ['night', 'Night OLED'],
  ['custom', 'Custom']
];

export const VIDEO_PRESETS: Record<Exclude<VideoPresetId, 'custom'>, Omit<VideoEnhanceConfig, 'preset' | 'ambientGlow'>> = {
  off:    { brightness: 100, contrast: 100, saturation: 100, warmth: 0,  sharpen: 0,  hue: 0 },
  cinema: { brightness: 98,  contrast: 112, saturation: 106, warmth: 8,  sharpen: 15, hue: 0 },
  vivid:  { brightness: 104, contrast: 116, saturation: 132, warmth: 4,  sharpen: 25, hue: 0 },
  anime:  { brightness: 102, contrast: 114, saturation: 124, warmth: 0,  sharpen: 55, hue: 0 },
  night:  { brightness: 86,  contrast: 108, saturation: 92,  warmth: 18, sharpen: 0,  hue: 0 }
};

export const VIDEO_DEFAULTS: VideoEnhanceConfig = {
  preset: 'off',
  brightness: 100,
  contrast: 100,
  saturation: 100,
  warmth: 0,
  sharpen: 0,
  hue: 0,
  ambientGlow: false
};

export const EQ_PRESET_LABELS: ReadonlyArray<readonly [EqPresetId, string]> = [
  ['flat', 'Flat'],
  ['cinema', 'Cinema'],
  ['dialogue', 'Dialogue'],
  ['night', 'Night'],
  ['bass', 'Bass Boost'],
  ['anime', 'Anime']
];

/** 5-band cinema EQ center frequencies (Hz): sub-bass, warmth, midrange, presence, air. */
export const EQ_BANDS_HZ = [60, 230, 910, 3600, 14000] as const;

export const EQ_PRESET_GAINS: Record<EqPresetId, readonly [number, number, number, number, number]> = {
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
  eqPreset: 'flat',
  delayMs: 0
};

const VIDEO_KEY = 'easyplay.videoEngine.v3';
const DSP_KEY = 'easyplay.audioDsp.v3';

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

export function loadVideoEnhance(isTv: boolean): VideoEnhanceConfig {
  try {
    const raw = window.localStorage.getItem(VIDEO_KEY);
    if (!raw) return { ...VIDEO_DEFAULTS };
    const p = JSON.parse(raw) as Partial<VideoEnhanceConfig>;
    const preset: VideoPresetId =
      p.preset && ['off', 'cinema', 'vivid', 'anime', 'night', 'custom'].indexOf(p.preset) >= 0
        ? p.preset
        : 'off';
    return {
      preset,
      brightness: clampNum(p.brightness, 20, 140, 100),
      contrast: clampNum(p.contrast, 20, 140, 100),
      saturation: clampNum(p.saturation, 0, 200, 100),
      warmth: clampNum(p.warmth, 0, 40, 0),
      sharpen: isTv ? 0 : clampNum(p.sharpen, 0, 100, 0),
      hue: clampNum(p.hue, -180, 180, 0),
      ambientGlow: isTv ? false : Boolean(p.ambientGlow)
    };
  } catch {
    return { ...VIDEO_DEFAULTS };
  }
}

export function saveVideoEnhance(cfg: VideoEnhanceConfig): void {
  try {
    window.localStorage.setItem(VIDEO_KEY, JSON.stringify(cfg));
  } catch {
    /* storage unavailable */
  }
}

export function loadAudioDsp(): AudioDspConfig {
  try {
    const raw = window.localStorage.getItem(DSP_KEY);
    if (!raw) return { ...AUDIO_DSP_DEFAULTS };
    const p = JSON.parse(raw) as Partial<AudioDspConfig>;
    const eqPreset: EqPresetId =
      p.eqPreset && ['flat', 'cinema', 'dialogue', 'night', 'bass', 'anime'].indexOf(p.eqPreset) >= 0
        ? p.eqPreset
        : 'flat';
    return {
      boost: clampNum(p.boost, 100, 300, 100),
      dialogueBoost: Boolean(p.dialogueBoost),
      nightMode: Boolean(p.nightMode),
      eqPreset,
      delayMs: Math.round(clampNum(p.delayMs, -5000, 5000, 0) / 50) * 50
    };
  } catch {
    return { ...AUDIO_DSP_DEFAULTS };
  }
}

export function saveAudioDsp(cfg: AudioDspConfig): void {
  try {
    window.localStorage.setItem(DSP_KEY, JSON.stringify(cfg));
  } catch {
    /* storage unavailable */
  }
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

/** Builds a GPU-composited CSS `filter` string; automatically omits SVG sharpen on TVs. */
export function buildVideoCssFilter(cfg: VideoEnhanceConfig, isTv: boolean, sharpenFilterId = 'ep-cinema-sharpen'): string | undefined {
  const parts: string[] = [];
  if (cfg.brightness > 100) parts.push(`brightness(${cfg.brightness}%)`);
  if (cfg.contrast !== 100) parts.push(`contrast(${cfg.contrast}%)`);
  if (cfg.saturation !== 100) parts.push(`saturate(${cfg.saturation}%)`);
  if (cfg.warmth > 0) parts.push(`sepia(${cfg.warmth}%)`);
  if (cfg.hue !== 0) parts.push(`hue-rotate(${cfg.hue}deg)`);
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
  return Boolean(
    softwareVolume ||
    cfg.boost > 100 ||
    cfg.dialogueBoost ||
    cfg.nightMode ||
    cfg.eqPreset !== 'flat' ||
    cfg.delayMs > 0
  );
}

/**
 * Lazily attached Web Audio Pro DSP Rack:
 * MediaElementSource -> 5-Band EQ -> Vocal Clarity HP/Presence -> Night Compressor -> DelayNode -> Master Gain -> Destination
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
      gain.connect(ctx.destination);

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
    const gains = EQ_PRESET_GAINS[cfg.eqPreset] || EQ_PRESET_GAINS.flat;
    for (let i = 0; i < this.eqNodes.length; i++) {
      setAudioParamSafe(this.eqNodes[i].gain, gains[i] || 0, now, -24, 24);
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
      const nightMakeup = cfg.nightMode ? 1.32 : 1;
      const baseVol = this.softwareVolume ? this.lastVolume : 1;
      const boostFactor = clampNum(cfg.boost, 100, 300, 100) / 100;
      setAudioParamSafe(this.gain.gain, baseVol * boostFactor * nightMakeup, now, 0, 6);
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

/** Syncs DSP state to Android ExoPlayer when hardware decoding is active. */
export function syncAndroidAudioDsp(cfg: AudioDspConfig): void {
  try {
    const nat = (window as unknown as { EasyPlayNative?: { exoSetAudioDsp?: (json: string) => void } }).EasyPlayNative;
    nat?.exoSetAudioDsp?.(
      JSON.stringify({
        dialogueBoost: cfg.dialogueBoost,
        nightMode: cfg.nightMode,
        eqPreset: cfg.eqPreset,
        delayMs: cfg.delayMs
      })
    );
  } catch {
    /* non-Android */
  }
}
