import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { decodeToPcm, estimateOffset, type Cue } from '../src/subsync.js';

const hasFfmpeg = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
})();

/** A WAV (8 kHz mono 16-bit) with noise bursts where the "speech" is. */
function makeWav(bursts: Array<{ from: number; to: number }>, totalSeconds = 120): Buffer {
  const rate = 8000;
  const samples = totalSeconds * rate;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    const talking = bursts.some((b) => t >= b.from && t <= b.to);
    // speech-like: a noisy tone, silent elsewhere
    const value = talking ? Math.sin(t * 2 * Math.PI * 220) * 0.35 + (Math.random() * 2 - 1) * 0.15 : 0;
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

test('sync: cues already in place stay put', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  const wav = makeWav([{ from: 30, to: 40 }, { from: 70, to: 84 }]);
  const pcm = await decodeToPcm(wav);
  const cues: Cue[] = [{ start: 30, end: 40 }, { start: 70, end: 84 }];
  const result = estimateOffset(pcm, cues);
  assert.ok(Math.abs(result.offset) <= 1.5, `expected ~0, got ${result.offset}`);
  assert.ok(result.score > 0.1, `score ${result.score}`);
});

test('sync: a file that is 12 s early is found and corrected', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  const wav = makeWav([{ from: 42, to: 52 }, { from: 82, to: 96 }]);
  const pcm = await decodeToPcm(wav);
  // the subtitle file says the lines are at 30 and 70: it has to move forward 12 s
  const cues: Cue[] = [{ start: 30, end: 40 }, { start: 70, end: 84 }];
  const result = estimateOffset(pcm, cues);
  assert.ok(Math.abs(result.offset - 12) <= 2, `expected ~+12, got ${result.offset}`);
});

test('sync: silence gives no answer instead of a random shift', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  const wav = makeWav([]);
  const pcm = await decodeToPcm(wav);
  const result = estimateOffset(pcm, [{ start: 10, end: 20 }]);
  assert.equal(result.score, 0);
});

test('sync: something that is not audio is refused', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  await assert.rejects(() => decodeToPcm(Buffer.from('definitely not a media file')));
});
