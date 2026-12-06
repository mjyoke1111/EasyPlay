import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DownloadManager } from '../src/downloads.js';

const hasFfmpeg = DownloadManager.hasFfmpeg();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyplay-sound-'));

function makeFile(withAudio: boolean): string {
  const file = path.join(tmp, withAudio ? 'with-audio.ts' : 'silent.ts');
  const args = withAudio
    ? ['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts', file]
    : ['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10', '-t', '1', '-c:v', 'mpeg2video', '-an', '-f', 'mpegts', file];
  const r = spawnSync('ffmpeg', args, { timeout: 30000 });
  assert.equal(r.status, 0, 'ffmpeg produced the fixture');
  return file;
}

test('sound: a file with an audio track passes, a silent one does not', (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  assert.equal(DownloadManager.hasAudio(makeFile(true)), true);
  assert.equal(DownloadManager.hasAudio(makeFile(false)), false);
});

test('sound: a missing file does not block a download', (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  // ffprobe fails on a file that isn't there; the check must not refuse forever
  assert.equal(DownloadManager.hasAudio(path.join(tmp, 'nope.ts')), true);
  assert.equal(DownloadManager.audioState(path.join(tmp, 'nope.ts')), 'unknown');
});

test('sound: bytes that are not a container are "unknown", not "silent"', (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg is not installed');
  // Regression: a run of 0x09 sniffs as `cdg` with one bogus video stream and no
  // audio, so a plain "no audio track" check deleted a download whose segments
  // the server simply could not demux. Unreadable must never be treated as silent.
  const junk = path.join(tmp, 'junk.ts');
  fs.writeFileSync(junk, Buffer.alloc(8192, 9));
  assert.equal(DownloadManager.audioState(junk), 'unknown');
  assert.equal(DownloadManager.hasAudio(junk), true, 'junk is kept, not refused');

  const text = path.join(tmp, 'text.ts');
  fs.writeFileSync(text, 'this is definitely not a transport stream\n');
  assert.equal(DownloadManager.audioState(text), 'unknown');
});

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* windows may hold the file for a moment */
  }
});
