import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AMBIENT_SAMPLE_MS,
  AmbientSampleBuffer,
  AUDIO_DSP_DEFAULTS,
  AudioDspRack,
  EQ_BANDS_HZ,
  EQ_PRESET_GAINS,
  EQ_PRESET_LABELS,
  VIDEO_DEFAULTS,
  VIDEO_PRESETS,
  boostToDb,
  buildVideoCssFilter,
  clampAudioDelaySec,
  effectiveEqGains,
  formatBoostLabel,
  gammaExponent,
  isDspActive,
  isVideoEnhanceActive,
  loadAudioDsp,
  loadVideoEnhance,
  saveAudioDsp,
  saveVideoEnhance,
  sharpenMatrixValues
} from '../src/player-dsp';

function makeMockWindow() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); }
  };
  return { store, localStorage };
}

function installMockWin() {
  const prevWin = (globalThis as Record<string, unknown>).window;
  const { store, localStorage } = makeMockWindow();
  (globalThis as Record<string, unknown>).window = { localStorage };
  return {
    store,
    localStorage,
    restore: () => {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
    }
  };
}

test('loadVideoEnhance applies desktop vs TV defaults, clamps 20..200 / -40..40, and migrates legacy key', () => {
  const env = installMockWin();
  try {
    // Empty storage returns defaults
    assert.deepEqual(loadVideoEnhance(false), VIDEO_DEFAULTS);
    assert.deepEqual(loadVideoEnhance(true), VIDEO_DEFAULTS);
    assert.equal(isVideoEnhanceActive(VIDEO_DEFAULTS), false);
    assert.equal(isVideoEnhanceActive({ ...VIDEO_DEFAULTS, contrast: 112 }), true);

    // Corrupted JSON falls back cleanly
    env.localStorage.setItem('easyplay.videoEngine.v3', '{bad json');
    assert.deepEqual(loadVideoEnhance(false), VIDEO_DEFAULTS);

    // Legacy easyplay.enhance migrates automatically when v3 key is absent
    env.localStorage.removeItem('easyplay.videoEngine.v3');
    env.localStorage.setItem('easyplay.enhance', JSON.stringify({ brightness: 130, contrast: 120, saturation: 115, hue: -10 }));
    const migrated = loadVideoEnhance(false);
    assert.equal(migrated.preset, 'custom');
    assert.equal(migrated.brightness, 130);
    assert.equal(migrated.contrast, 120);
    assert.equal(migrated.saturation, 115);
    assert.equal(migrated.hue, -10);

    // Out-of-range values are clamped, invalid preset resets to 'off'
    env.localStorage.setItem('easyplay.videoEngine.v3', JSON.stringify({
      preset: 'nonexistent',
      brightness: 999,
      contrast: 5,
      saturation: 500,
      gamma: 400,
      warmth: -90,
      sharpen: 85,
      hue: -400,
      ambientGlow: true
    }));

    const desktopCfg = loadVideoEnhance(false);
    assert.equal(desktopCfg.preset, 'off');
    assert.equal(desktopCfg.brightness, 200);
    assert.equal(desktopCfg.contrast, 20);
    assert.equal(desktopCfg.saturation, 200);
    assert.equal(desktopCfg.gamma, 200);
    assert.equal(desktopCfg.warmth, -40);
    assert.equal(desktopCfg.sharpen, 85);
    assert.equal(desktopCfg.hue, -180);
    assert.equal(desktopCfg.ambientGlow, true);

    // Smart TV forces sharpen=0 and ambientGlow=false for GPU headroom
    const tvCfg = loadVideoEnhance(true);
    assert.equal(tvCfg.sharpen, 0);
    assert.equal(tvCfg.ambientGlow, false);
    assert.equal(tvCfg.brightness, 200);

    // Roundtrip saveVideoEnhance including hdrPop
    saveVideoEnhance({ ...VIDEO_DEFAULTS, preset: 'hdrPop', ...VIDEO_PRESETS.hdrPop, ambientGlow: true });
    assert.equal(loadVideoEnhance(false).preset, 'hdrPop');
    assert.equal(loadVideoEnhance(false).gamma, 112);
    assert.equal(loadVideoEnhance(false).sharpen, 30);
    assert.equal(loadVideoEnhance(true).sharpen, 0);
  } finally {
    env.restore();
  }
});

test('loadAudioDsp clamps boost 100..400, eqGains -12..12, delayMs, and migrates legacy boost', () => {
  const env = installMockWin();
  try {
    assert.deepEqual(loadAudioDsp(), AUDIO_DSP_DEFAULTS);

    env.localStorage.setItem('easyplay.audioDsp.v3', '{broken');
    assert.deepEqual(loadAudioDsp(), AUDIO_DSP_DEFAULTS);

    // Legacy easyplay.enhance boost migrates cleanly
    env.localStorage.removeItem('easyplay.audioDsp.v3');
    env.localStorage.setItem('easyplay.enhance', JSON.stringify({ boost: 250 }));
    assert.equal(loadAudioDsp().boost, 250);

    saveAudioDsp({
      boost: 550,
      dialogueBoost: true,
      nightMode: true,
      mono: true,
      eqPreset: 'cinema',
      eqGains: [20, -25, 3, 0, 1],
      delayMs: 132
    });
    const loaded = loadAudioDsp();
    assert.equal(loaded.boost, 400);
    assert.equal(loaded.dialogueBoost, true);
    assert.equal(loaded.nightMode, true);
    assert.equal(loaded.mono, true);
    assert.equal(loaded.eqPreset, 'cinema');
    assert.deepEqual(loaded.eqGains, [12, -12, 3, 0, 1]);
    assert.equal(loaded.delayMs, 150); // snapped to nearest 50ms

    env.localStorage.setItem('easyplay.audioDsp.v3', JSON.stringify({
      boost: 10,
      eqPreset: 'invalid_preset',
      delayMs: -99999
    }));
    const clamped = loadAudioDsp();
    assert.equal(clamped.boost, 100);
    assert.equal(clamped.eqPreset, 'flat');
    assert.equal(clamped.mono, false);
    assert.deepEqual(clamped.eqGains, [0, 0, 0, 0, 0]);
    assert.equal(clamped.delayMs, -5000);

    assert.equal(formatBoostLabel(100), 'Off');
    assert.equal(formatBoostLabel(400), '400% (+12.0 dB)');
    assert.ok(Math.abs(boostToDb(200) - 6.0206) < 0.01);
  } finally {
    env.restore();
  }
});

test('EQ presets, custom EQ gains, limiter wiring, mono mode, and AudioDspRack graph', () => {
  assert.equal(EQ_BANDS_HZ.length, 5);
  assert.equal(EQ_PRESET_LABELS.length, 7);
  for (const [id] of EQ_PRESET_LABELS) {
    if (id === 'custom') continue;
    const gains = EQ_PRESET_GAINS[id];
    assert.ok(gains, `Missing gains for preset ${id}`);
    assert.equal(gains.length, EQ_BANDS_HZ.length);
    for (const g of gains) {
      assert.ok(isFinite(g) && g >= -24 && g <= 24, `Out-of-range EQ gain ${g} in ${id}`);
    }
  }
  assert.deepEqual(EQ_PRESET_GAINS.flat, [0, 0, 0, 0, 0]);
  assert.deepEqual(effectiveEqGains({ ...AUDIO_DSP_DEFAULTS, eqPreset: 'custom', eqGains: [4, -2, 1, 5, -3] }), [4, -2, 1, 5, -3]);
  assert.deepEqual(effectiveEqGains({ ...AUDIO_DSP_DEFAULTS, eqPreset: 'bass', eqGains: [0, 0, 0, 0, 0] }), [...EQ_PRESET_GAINS.bass]);

  assert.equal(clampAudioDelaySec(-250, 5), 0);
  assert.equal(clampAudioDelaySec(0, 5), 0);
  assert.equal(clampAudioDelaySec(1500, 5), 1.5);
  assert.equal(clampAudioDelaySec(9000, 5), 5);
  assert.equal(clampAudioDelaySec(NaN, 5), 0);

  assert.equal(isDspActive(AUDIO_DSP_DEFAULTS), false);
  assert.equal(isDspActive(AUDIO_DSP_DEFAULTS, true), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, boost: 150 }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, dialogueBoost: true }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, nightMode: true }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, mono: true }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, eqPreset: 'bass' }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, eqPreset: 'custom', eqGains: [0, 3, 0, 0, 0] }), true);
  assert.equal(isDspActive({ ...AUDIO_DSP_DEFAULTS, delayMs: 200 }), true);

  // Mock Web Audio API to test AudioDspRack.attach + apply + limiter + mono + gain clamping
  const makeParam = (minValue = -1e6, maxValue = 1e6) => {
    const p = {
      value: 0,
      minValue,
      maxValue,
      setTargetAtTime(v: number) { p.value = v; }
    };
    return p;
  };
  const biquads: Array<{ type: string; frequency: ReturnType<typeof makeParam>; Q: ReturnType<typeof makeParam>; gain: ReturnType<typeof makeParam>; connect: () => void; disconnect: () => void }> = [];
  let createdGain: { gain: ReturnType<typeof makeParam>; channelCountMode?: string; channelCount?: number; connect: () => void; disconnect: () => void } | null = null;
  let createdDelay: { delayTime: ReturnType<typeof makeParam>; connect: () => void; disconnect: () => void } | null = null;
  const createdComps: Array<{ threshold: ReturnType<typeof makeParam>; knee: ReturnType<typeof makeParam>; ratio: ReturnType<typeof makeParam>; attack: ReturnType<typeof makeParam>; release: ReturnType<typeof makeParam>; connect: () => void; disconnect: () => void }> = [];

  class MockAudioContext {
    state = 'running';
    currentTime = 1.0;
    destination = {};
    createMediaElementSource() { return { connect: () => undefined, disconnect: () => undefined }; }
    createBiquadFilter() {
      const node = {
        type: 'peaking',
        frequency: makeParam(10, 20000),
        Q: makeParam(0.0001, 1000),
        gain: makeParam(-24, 24),
        connect: () => undefined,
        disconnect: () => undefined
      };
      biquads.push(node);
      return node;
    }
    createDynamicsCompressor() {
      const comp = {
        threshold: makeParam(-100, 0),
        knee: makeParam(0, 40),
        ratio: makeParam(1, 20),
        attack: makeParam(0, 1),
        release: makeParam(0, 1),
        connect: () => undefined,
        disconnect: () => undefined
      };
      createdComps.push(comp);
      return comp;
    }
    createDelay(maxSec: number) {
      createdDelay = {
        delayTime: makeParam(0, maxSec),
        connect: () => undefined,
        disconnect: () => undefined
      };
      return createdDelay;
    }
    createGain() {
      createdGain = {
        gain: makeParam(0, 6),
        channelCountMode: 'max',
        channelCount: 2,
        connect: () => undefined,
        disconnect: () => undefined
      };
      return createdGain;
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  const prevWin = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { AudioContext: MockAudioContext };
  try {
    const rack = new AudioDspRack();
    assert.equal(rack.attach({} as HTMLVideoElement), true);
    assert.equal(rack.isAttached(), true);
    assert.equal(biquads.length, 8); // 5 EQ + 3 voice clarity stages
    assert.equal(createdComps.length, 2); // night compressor + post-gain soft limiter

    rack.apply({
      boost: 400,
      dialogueBoost: true,
      nightMode: true,
      mono: true,
      eqPreset: 'custom',
      eqGains: [5, 2, -1, 4, 3],
      delayMs: 500
    }, 0.5, true);
    assert.deepEqual(biquads.slice(0, 5).map((b) => b.gain.value), [5, 2, -1, 4, 3]);
    assert.equal(createdDelay!.delayTime.value, 0.5);
    assert.equal(createdGain!.channelCountMode, 'explicit');
    assert.equal(createdGain!.channelCount, 1);
    // baseVol (0.5) * boostFactor (4.0) * nightMakeup (1.32) = 2.64
    assert.ok(Math.abs(createdGain!.gain.value - 2.64) < 0.001);
    // Safety limiter engaged
    assert.equal(createdComps[1].threshold.value, -1.5);
    assert.equal(createdComps[1].ratio.value, 20);

    rack.dispose();
    assert.equal(rack.isAttached(), false);
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  }
});

test('buildVideoCssFilter, gammaExponent, and sharpenMatrixValues synthesize GPU filters and omit SVG filters on TV', () => {
  assert.equal(buildVideoCssFilter(VIDEO_DEFAULTS, false), undefined);
  assert.equal(buildVideoCssFilter({ ...VIDEO_DEFAULTS, brightness: 80 }, false), undefined);
  assert.equal(gammaExponent(100), '1.000');
  assert.equal(gammaExponent(200), '0.500');

  const cfg = {
    preset: 'custom' as const,
    brightness: 120,
    contrast: 112,
    saturation: 130,
    gamma: 125,
    warmth: 10,
    sharpen: 60,
    hue: 15,
    ambientGlow: true
  };

  const desktopFilter = buildVideoCssFilter(cfg, false, 'ep-sharp', 'ep-gamma');
  assert.equal(
    desktopFilter,
    'brightness(120%) contrast(112%) saturate(130%) sepia(10%) hue-rotate(15deg) url(#ep-gamma) url(#ep-sharp)'
  );

  // Negative warmth shifts cool via hue-rotate
  const coolFilter = buildVideoCssFilter({ ...VIDEO_DEFAULTS, warmth: -20 }, true);
  assert.equal(coolFilter, 'hue-rotate(-9deg)');

  // TV build must omit SVG gamma & sharpen url(#...)
  const tvFilter = buildVideoCssFilter(cfg, true, 'ep-sharp', 'ep-gamma');
  assert.equal(
    tvFilter,
    'brightness(120%) contrast(112%) saturate(130%) sepia(10%) hue-rotate(15deg)'
  );

  // 3x3 unsharp kernel preserves overall luminance (sum of 9 weights === 1.0)
  const nums = sharpenMatrixValues(100).split(' ').map(Number);
  assert.equal(nums.length, 9);
  const sum = nums.reduce((acc, v) => acc + v, 0);
  assert.ok(Math.abs(sum - 1) < 0.005, `Kernel weights should sum to ~1, got ${sum}`);
});

test('ambient glow: glide easing steps toward the target and reports completion', async () => {
  const dsp = await import('../src/player-dsp');
  assert.equal(dsp.AMBIENT_SAMPLE_MS, 250);
  assert.equal(dsp.AMBIENT_STEP_MS, 50);
  let rgb = '0, 0, 0';
  let steps = 0;
  let done = false;
  while (!done && steps < 60) {
    const next = dsp.stepAmbientRgb(rgb, '200, 100, 50');
    rgb = next.rgb;
    done = next.done;
    steps += 1;
  }
  assert.ok(steps > 1 && steps < 30, `expected multi-step glide, got ${steps}`);
  assert.equal(rgb, '200, 100, 50');
  const first = dsp.stepAmbientRgb('0, 0, 0', '200, 100, 50');
  assert.equal(first.done, false);
  assert.equal(first.rgb, '80, 40, 20');
  assert.equal(dsp.stepAmbientRgb('96, 120, 220', '96, 120, 220').done, true);
  assert.equal(dsp.stepAmbientRgb('', '96, 120, 220').rgb, '96, 120, 220');
});

test('ambient Light timing shifts glide pacing and normalizes the stored value', async () => {
  const dsp = await import('../src/player-dsp');
  assert.equal(dsp.normalizeLightShift(0), 0);
  assert.equal(dsp.normalizeLightShift(123), 100, 'rounded to the 50 ms step grid');
  assert.equal(dsp.normalizeLightShift(99999), 2000, 'clamped to +2 s');
  assert.equal(dsp.normalizeLightShift(-99999), -3000, 'clamped to -3 s');
  assert.equal(dsp.normalizeLightShift('nope'), 0);
  assert.equal(dsp.formatLightShift(0), '0');
  assert.equal(dsp.formatLightShift(250), '+0.25 s');
  assert.equal(dsp.formatLightShift(-1000), '-1.00 s');
  assert.equal(dsp.ambientStepFactorForShift(0), 0.4);
  assert.ok(dsp.ambientStepFactorForShift(2000) > 0.4, 'positive pushes the light forward');
  assert.ok(dsp.ambientStepFactorForShift(-3000) < 0.4, 'negative holds the light back');
  assert.ok(dsp.ambientStepFactorForShift(-99999) >= 0.15);
});

test('negative light timing delays each sample by elapsed milliseconds, not a frame count', () => {
  const samples = new AmbientSampleBuffer();
  samples.push(100, 'red');
  samples.push(366, 'blue');
  assert.equal(samples.colorAt(449, -350), null);
  assert.equal(samples.colorAt(450, -350), 'red');
  assert.equal(samples.colorAt(715, -350), 'red');
  assert.equal(samples.colorAt(716, -350), 'blue');
  assert.equal(samples.colorAt(450, 0), 'blue', 'reset uses the same history immediately');
});

test('positive light timing advances through buffered samples but never past the newest', () => {
  const samples = new AmbientSampleBuffer();
  samples.push(0, 'red');
  samples.push(250, 'green');
  samples.push(500, 'blue');
  assert.equal(samples.colorAt(0, 200), 'red');
  assert.equal(samples.colorAt(0, 250), 'green');
  assert.equal(samples.colorAt(0, 2000), 'blue');
  assert.equal(samples.colorAt(600, 2000), samples.colorAt(600, 0));
});

test('ambient sample history evicts old colors, retains three seconds and clears cleanly', () => {
  const samples = new AmbientSampleBuffer();
  for (let i = 0; i <= 1000; i++) samples.push(i * AMBIENT_SAMPLE_MS, String(i));
  const now = 1000 * AMBIENT_SAMPLE_MS;
  assert.equal(samples.colorAt(now - 14 * AMBIENT_SAMPLE_MS, 0), null);
  assert.equal(samples.colorAt(now, -3000), '988');
  assert.equal(samples.colorAt(now, 0), '1000');
  samples.clear();
  assert.equal(samples.colorAt(now, 0), null);
  samples.push(0, 'fresh');
  assert.equal(samples.colorAt(0, 0), 'fresh');
});

test('light timing lookup snaps to 50 ms and clamps both ends; storage preserves reset', () => {
  const samples = new AmbientSampleBuffer();
  samples.push(0, 'red');
  samples.push(250, 'green');
  samples.push(2500, 'blue');
  assert.equal(samples.colorAt(0, 226), 'green');
  assert.equal(samples.colorAt(350, -124), 'green');
  assert.equal(samples.colorAt(0, 9999), 'green');
  assert.equal(samples.colorAt(3000, -9999), 'red');
  const env = installMockWin();
  try {
    saveVideoEnhance({ ...VIDEO_DEFAULTS, lightShift: -374 });
    assert.equal(loadVideoEnhance(false).lightShift, -350);
    saveVideoEnhance({ ...VIDEO_DEFAULTS, lightShift: -1 });
    assert.equal(loadVideoEnhance(false).lightShift, 0);
    saveVideoEnhance({ ...VIDEO_DEFAULTS, lightShift: 0 });
    assert.equal(loadVideoEnhance(false).lightShift, 0);
  } finally { env.restore(); }
});
