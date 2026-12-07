import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, parseSafeHttpUrl } from '../src/screens/shared';
import {
  debridProviderName,
  formatDebridSize,
  inferDebridResolution,
  mergeDebridSettings,
  resolveDebridMeta
} from '../src/screens/debrid';
import type { DebridCloudItem, DebridSettings } from '@easyplay/core';

test('formatBytes and formatDebridSize format byte counts cleanly across units', () => {
  assert.equal(formatBytes(undefined), '');
  assert.equal(formatBytes(0), '');
  assert.equal(formatBytes(0, '—'), '—');
  assert.equal(formatBytes(-1024), '');
  assert.equal(formatBytes(NaN), '');
  assert.equal(formatBytes(Infinity), '');

  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(250 * 1024), '250 KB');
  assert.equal(formatBytes(12.5 * 1024 * 1024), '12.5 MB');
  assert.equal(formatBytes(512 * 1024 * 1024), '512 MB');
  assert.equal(formatBytes(4.2 * 1024 * 1024 * 1024), '4.2 GB');
  assert.equal(formatBytes(120 * 1024 * 1024 * 1024), '120 GB');
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024 * 1024), '1.5 TB');

  // Debrid size helper delegates to canonical formatBytes
  assert.equal(formatDebridSize(undefined), '');
  assert.equal(formatDebridSize(4.2 * 1024 * 1024 * 1024), '4.2 GB');
});

test('parseSafeHttpUrl allows only http/https schemes and blocks unsafe URLs', () => {
  assert.equal(parseSafeHttpUrl('https://github.com/mjyoke1111/EasyPlay/releases'), 'https://github.com/mjyoke1111/EasyPlay/releases');
  assert.equal(parseSafeHttpUrl('http://192.168.1.5:8085/stream.m3u8'), 'http://192.168.1.5:8085/stream.m3u8');
  assert.equal(parseSafeHttpUrl('  https://www.youtube.com/watch?v=abc123  '), 'https://www.youtube.com/watch?v=abc123');

  assert.equal(parseSafeHttpUrl('javascript:alert(1)'), null);
  assert.equal(parseSafeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(parseSafeHttpUrl('file:///etc/passwd'), null);
  assert.equal(parseSafeHttpUrl('vbscript:msgbox(1)'), null);
  assert.equal(parseSafeHttpUrl('not a url'), null);
  assert.equal(parseSafeHttpUrl(''), null);
  assert.equal(parseSafeHttpUrl(undefined), null);
});

test('debridProviderName returns human-readable names for all 4 providers', () => {
  assert.equal(debridProviderName('realdebrid'), 'Real-Debrid');
  assert.equal(debridProviderName('torbox'), 'TorBox');
  assert.equal(debridProviderName('alldebrid'), 'AllDebrid');
  assert.equal(debridProviderName('premiumize'), 'Premiumize');
});

test('inferDebridResolution extracts resolution badges accurately from release names', () => {
  assert.equal(inferDebridResolution('Dune.Part.Two.2024.2160p.UHD.BluRay.Remux.mkv'), '4K');
  assert.equal(inferDebridResolution('Documentary_4K_HDR10.mp4'), '4K');
  assert.equal(inferDebridResolution('Demo_1440p_QHD.webm'), '1440p');
  assert.equal(inferDebridResolution('Show.S01E01.1080p.WEB-DL.DDP5.1.mkv'), '1080p');
  assert.equal(inferDebridResolution('Anime_04_720p_HEVC.mkv'), '720p');
  assert.equal(inferDebridResolution('Classic.Film.480p.DVDRip.avi'), '480p');
  assert.equal(inferDebridResolution('HomeVideo.mp4'), '');
});

test('resolveDebridMeta merges filename metadata, sizeBytes, and explicit overrides', () => {
  const item: DebridCloudItem = {
    id: 'rd-1',
    provider: 'realdebrid',
    name: 'Interstellar.2014.2160p.UHD.BluRay.REMUX.HDR10.HEVC.TrueHD.Atmos.7.1.mkv',
    sizeBytes: 64 * 1024 * 1024 * 1024,
    status: 'ready',
    link: 'https://real-debrid.com/d/abc'
  };
  const meta = resolveDebridMeta(item);
  assert.equal(meta.cached, true);
  assert.equal(meta.sizeBytes, 64 * 1024 * 1024 * 1024);
  assert.equal(meta.sizeLabel, '64.0 GB');
  assert.ok(meta.hdr, 'Expected HDR tag parsed from release name');
  assert.ok(meta.codec, 'Expected codec tag parsed from release name');
});

test('mergeDebridSettings preserves real keys, strips masked placeholders, and handles clearKey', () => {
  const masked = '\u2022\u2022\u2022\u2022abcd';
  const current: DebridSettings = {
    realdebrid: { enabled: true, apiKey: masked, label: 'My RD' },
    torbox: { enabled: true, apiKey: '  tb-live-secret  ', label: 'TB' }
  };

  // Enabling/updating torbox must NEVER copy back realdebrid's masked placeholder key
  const afterToggle = mergeDebridSettings(current, 'torbox', { enabled: false });
  assert.equal(afterToggle.realdebrid?.enabled, true);
  assert.equal(afterToggle.realdebrid?.apiKey, undefined);
  assert.equal(afterToggle.realdebrid?.label, 'My RD');
  assert.equal(afterToggle.torbox?.enabled, false);
  assert.equal(afterToggle.torbox?.apiKey, 'tb-live-secret');

  // Saving a fresh API key trims whitespace
  const afterSave = mergeDebridSettings(afterToggle, 'alldebrid', { enabled: true, apiKey: '  ad-key-999  ', label: ' Home AD ' });
  assert.equal(afterSave.alldebrid?.enabled, true);
  assert.equal(afterSave.alldebrid?.apiKey, 'ad-key-999');
  assert.equal(afterSave.alldebrid?.label, 'Home AD');

  // Clearing a key sets empty apiKey and disables provider
  const afterClear = mergeDebridSettings(afterSave, 'torbox', { clearKey: true });
  assert.equal(afterClear.torbox?.apiKey, '');
  assert.equal(afterClear.torbox?.enabled, false);
  assert.equal(afterClear.alldebrid?.apiKey, 'ad-key-999');
});
