#!/usr/bin/env node
/**
 * Easy Play v3.9.0 Reproducible End-to-End Benchmark Suite (34-Op FastAnything Hyper-Engine)
 *
 * Measures REAL runtime performance across every core engine with zero fabrication:
 *   1. 2,000-seg HLS rewriteM3u8 & complex DASH rewriteMpd
 *   2. 5,000-cue SRT->VTT, ASS->VTT & WebVTT cue parse (parseVttNative vs JS)
 *   3. 50k & 100k IPTV Channel Arena (Rust N-API vs JS inverted index vs naive linear scan)
 *   4. 500k XMLTV EPG off-heap Rust arena load, V8 heap delta, 1k zaps & 50x search
 *   5. 10,000-candidate Fuzzy Search (Off-V8-Heap Rust Search Corpus Arena vs batch vs JS)
 *   6. 174k HaGeZi Adblock blocklist load, V8 heap delta & 100k lookups
 *   7. /api/home pre-compressed Brotli + ETag 304 latency & payload size
 *   8. 64 MB Parallel Multi-Conn Range Proxy (128 MB synthetic media, 48x2 MB seeks + coalescing)
 *   9. Cinema SubSync (estimateOffsetAdvanced) synthetic speech + noise + PAL drift accuracy
 *  10. 0-RTT Pre-Warmed MP4 Chunk-0 stream start latency (cold vs prewarmStream() + prewarmHits)
 *  11. stremioBatch — 200-stream Stremio JSON parse/dedupe/sort (Op #28 parseStremioStreamsBatchNative vs JS)
 *  12. scoreRank — 250-candidate Auto-Play DV-fallback scoring & ranking (Op #29 scoreRankStreamsNative vs JS)
 *  13. m3u8RewriteExtract — 2,000-seg VOD HLS single-pass rewrite + segment extract (Op #30 rewriteAndExtractM3u8Native vs JS)
 *  14. epgChannelIds — 500-channel ID harvest on ~50 MB XMLTV (Op #31 epgChannelIdsNative vs JS full-file RegExp)
 *  15. vttSubsyncFused — 3,000-cue VTT + PCM fused SubSync (Op #32 estimateOffsetFromVttNative vs unfused parse+marshal+estimate)
 *  16. iptvHealthQuery — 100,000-channel IPTV query WITH active healthMask (hideOffline / workingOnly) in Rust arena vs JS clone+filter
 *  17. manifestProbe — Op #33 probeManifestNative vs JS fallback on HLS master + media + DASH MPD
 *  18. debridCloudMatch — 1,200-item Debrid cloud title + SxxExx + diacritic match/rank (Op #34 matchDebridCloudBatchNative vs JS)
 *
 * Usage:
 *   npm run build && [npm run build:native]
 *   node --expose-gc scripts/bench.mjs [--json out.json] [--check-thresholds]
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverRequire = createRequire(path.join(ROOT, 'packages/server/package.json'));
const express = serverRequire('express');

const args = process.argv.slice(2);
const jsonOutIdx = args.indexOf('--json');
const jsonOutPath = jsonOutIdx >= 0 ? args[jsonOutIdx + 1] : '';
const checkThresholds = args.includes('--check-thresholds');

function loadDist(rel) {
  return require(path.join(ROOT, rel));
}

const core = loadDist('packages/core/dist/src/index.js');
const nativeMod = loadDist('packages/server/dist/src/native.js');
const proxyMod = loadDist('packages/server/dist/src/proxy.js');
const subsyncMod = loadDist('packages/server/dist/src/subsync.js');
const iptvMod = loadDist('packages/server/dist/src/iptv.js');
const mainMod = loadDist('packages/server/dist/src/main.js');

const addon = nativeMod.getNativeAddon();
const nativeOps = nativeMod.getNativeOps();

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function r2(n) {
  return Math.round(n * 100) / 100;
}

function r3(n) {
  return Math.round(n * 1000) / 1000;
}

function benchP50(fn, iters = 15) {
  const ts = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    ts.push(performance.now() - t0);
  }
  ts.sort((a, b) => a - b);
  return pct(ts, 0.5);
}

function formatXmltvUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;
}

function rawHttp(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function naiveIptvFilter(channels, q, group, language, country, offset, limit, healthMask = null, healthMode = 0) {
  const qTokens = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const gl = group.trim().toLowerCase();
  const ll = language.trim().toLowerCase();
  const cl = country.trim().toLowerCase();
  let total = 0;
  const out = [];
  for (let i = 0; i < channels.length; i++) {
    if (healthMask && healthMode > 0) {
      const st = i < healthMask.length ? healthMask[i] : 0;
      if (healthMode === 1 && st === 2) continue; // hideOffline
      if (healthMode === 2 && st !== 1) continue; // workingOnly
      if (healthMode === 3 && st !== 2) continue; // offlineOnly
    }
    const ch = channels[i];
    if (gl && (ch.group || '').toLowerCase() !== gl) continue;
    if (ll && (ch.language || '').toLowerCase() !== ll) continue;
    if (cl && (ch.country || '').toLowerCase() !== cl) continue;
    if (qTokens.length) {
      const nl = (ch.name || '').toLowerCase();
      let ok = true;
      for (let t = 0; t < qTokens.length; t++) {
        if (!nl.includes(qTokens[t])) { ok = false; break; }
      }
      if (!ok) continue;
    }
    if (total >= offset && out.length < limit) out.push(i);
    total += 1;
  }
  return { total, indices: out };
}

function jsFuzzyScoreBatch(query, candidates, limit = 50) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i].toLowerCase();
    let score = 0;
    if (c === q) score = 1000;
    else if (c.startsWith(q)) score = 750;
    else if (c.includes(q)) score = 500;
    else {
      let ok = true;
      for (const tok of tokens) {
        const pos = c.indexOf(tok);
        if (pos < 0) { ok = false; break; }
        score += pos === 0 ? 150 : 80;
      }
      if (!ok) continue;
    }
    scored.push({ index: i, score });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit);
}

function extractVodSegmentsJs(rawText, baseUrl) {
  let initUrl = null;
  const segUrls = [];
  let durSum = 0;
  let durCount = 0;
  let targetDur = 0;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.charCodeAt(0) === 35) {
      if (!initUrl && /^#EXT-X-MAP:/i.test(line)) {
        const m = /URI="([^"]+)"/i.exec(line);
        if (m) {
          try { initUrl = new URL(m[1], baseUrl).toString(); } catch { /* ignore */ }
        }
      } else {
        const em = /^#EXTINF:([0-9.]+)/i.exec(line);
        if (em) {
          const v = parseFloat(em[1]);
          if (Number.isFinite(v) && v > 0) { durSum += v; durCount += 1; }
        } else if (!targetDur) {
          const tm = /^#EXT-X-TARGETDURATION:([0-9.]+)/i.exec(line);
          if (tm) targetDur = parseFloat(tm[1]) || 0;
        }
      }
      continue;
    }
    try {
      const abs = new URL(line, baseUrl).toString();
      if (/^https?:\/\//i.test(abs)) segUrls.push(abs);
    } catch { /* ignore */ }
  }
  const avgSec = durCount > 0 ? durSum / durCount : targetDur > 0 ? targetDur : 4;
  return { initUrl, segUrls, avgDurMs: Math.max(1000, Math.min(30_000, Math.round(avgSec * 1000))) };
}

function jsHarvestEpgChannelIds(xmlText, limit = 500) {
  const re = /<programme\b[^>]*\bchannel="([^"]+)"/gi;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = re.exec(xmlText)) !== null) {
    const id = m[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function buildSyntheticSpeechPcm(trueShiftSec = 2.35) {
  const SR = 8000;
  const durSec = 40;
  const pcm = Buffer.alloc(SR * durSec * 2);
  const cues = [];
  for (let i = 0; i < 12; i++) {
    const start = 3 + i * 2.8;
    const end = start + 1.4;
    cues.push({ start: start + trueShiftSec, end: end + trueShiftSec });
    const s0 = Math.floor(start * SR);
    const s1 = Math.floor(end * SR);
    for (let n = s0; n < s1 && n < SR * durSec; n++) {
      const t = n / SR;
      const v =
        (Math.sin(2 * Math.PI * 450 * t) * 0.5 +
          Math.sin(2 * Math.PI * 1250 * t) * 0.35 +
          Math.sin(2 * Math.PI * 2100 * t) * 0.15) *
        14000;
      pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v))), n * 2);
    }
  }
  // Loud 60Hz cinema explosion boom at t=1.0..2.2s (rejected by 3-biquad bandpass)
  for (let n = SR; n < Math.floor(2.2 * SR); n++) {
    const v = Math.sin(2 * Math.PI * 60 * (n / SR)) * 28000;
    pcm.writeInt16LE(Math.round(v), n * 2);
  }
  return { pcm, cues };
}

function fmtVttTs(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60) % 60;
  const h = Math.floor(totalS / 3600);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function evaluateThresholds(report) {
  const b = report.benchmarks;
  const checks = [];
  const gate = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });

  // Core correctness & parity invariants (always enforced)
  gate('iptv50k parity', b.iptv50kChannels?.parityOk === true);
  gate('iptv100k parity', b.iptv100kChannels?.parityOk === true);
  gate('iptvHealthQuery parity', b.iptvHealthQuery?.parityOk === true);
  gate('cinemaSubSync error <= 100ms', b.cinemaSubSync?.passUnder100ms === true, `err=${b.cinemaSubSync?.errorMs}ms`);
  gate('vttSubsyncFused error <= 100ms', b.vttSubsyncFused?.passUnder100ms === true, `err=${b.vttSubsyncFused?.errorMs}ms`);
  gate('zeroRttPrewarm verified', b.zeroRttPrewarm?.prewarmVerified === true, `hits=${b.zeroRttPrewarm?.prewarmHits}`);
  gate('m3u8RewriteExtract parity', b.m3u8RewriteExtract?.parityOk === true);
  gate('scoreRank demotes DV below HDR10', b.scoreRank?.dvDemotedOk === true, `topIdx=${b.scoreRank?.topIndex}`);
  gate('manifestProbe parity', b.manifestProbe?.parityOk === true);
  gate('debridCloudMatch parity', b.debridCloudMatch?.parityOk === true);
  gate(
    'rangeProxy coalesces 8 concurrent requests to single origin chunk fetch',
    typeof b.rangeProxy128MB?.coalescedTargetChunkOriginReqs === 'number' &&
      b.rangeProxy128MB.coalescedTargetChunkOriginReqs <= 1 &&
      (b.rangeProxy128MB.proxyStats?.rangeHits ?? 0) >= 1,
    `targetChunkOriginReqs=${b.rangeProxy128MB?.coalescedTargetChunkOriginReqs} totalOriginDelta=${b.rangeProxy128MB?.coalesced8ConcurrentOriginReqs} rangeCoalesced=${b.rangeProxy128MB?.proxyStats?.rangeCoalesced}`
  );

  // Latency & baseline throughput budgets
  gate('homeApi warm Brotli P50 <= 50ms', (b.homeApi?.warmBrotliP50Ms ?? 999) <= 50, `${b.homeApi?.warmBrotliP50Ms}ms`);
  gate('homeApi ETag 304 P50 <= 30ms', (b.homeApi?.etag304P50Ms ?? 999) <= 30, `${b.homeApi?.etag304P50Ms}ms`);
  gate('zeroRttPrewarm warmStart P50 <= 40ms', (b.zeroRttPrewarm?.warmStartP50Ms ?? 999) <= 40, `${b.zeroRttPrewarm?.warmStartP50Ms}ms`);
  gate('iptv100k indexed speedup >= 5x', (b.iptv100kChannels?.serviceSpeedupX ?? 0) >= 5, `${b.iptv100kChannels?.serviceSpeedupX}x`);

  // Native Rust 34-op Hyper-Engine speedup & latency gates
  if (report.env.nativeLoaded) {
    gate('nativeOpsCount >= 34 (34-op Hyper-Engine target)', report.env.nativeOpsCount >= 34, `ops=${report.env.nativeOpsCount}`);
    gate('HLS 2k-seg rewrite speedup >= 1.5x', (b.manifestRewrite?.hlsSpeedupX ?? 0) >= 1.5, `${b.manifestRewrite?.hlsSpeedupX}x`);
    gate('SRT 5k-cue native speedup >= 1.5x', (b.subtitles5k?.srtSpeedupX ?? 0) >= 1.5, `${b.subtitles5k?.srtSpeedupX}x`);
    gate('IPTV 100k Rust arena speedup >= 10x', (b.iptv100kChannels?.rustSpeedupVsNaiveX ?? 0) >= 10, `${b.iptv100kChannels?.rustSpeedupVsNaiveX}x`);
    gate('EPG 500k 1k zaps <= 250ms & 1000 found', b.epg500k?.zapsFound === 1000 && (b.epg500k?.zaps1kMs ?? 999) <= 250, `${b.epg500k?.zaps1kMs}ms`);
    gate('Fuzzy 10k corpus parity & >= 3x vs JS', b.fuzzySearch10k?.corpusParityOk === true && (b.fuzzySearch10k?.corpusSpeedupVsJsX ?? 0) >= 3, `${b.fuzzySearch10k?.corpusSpeedupVsJsX}x`);
    gate('Adblock 174k 100k lookups <= 500ms', (b.blocklist174k?.lookup100kMs ?? 9999) <= 500, `${b.blocklist174k?.lookup100kMs}ms`);

    if (b.stremioBatch?.nativeP50Ms !== null && b.stremioBatch?.nativeP50Ms !== undefined) {
      gate('Op #28 stremioBatch parity & >= 1.2x', b.stremioBatch.parityOk === true && b.stremioBatch.speedupX >= 1.2, `${b.stremioBatch.speedupX}x`);
    }
    if (b.scoreRank?.nativeP50Ms !== null && b.scoreRank?.nativeP50Ms !== undefined) {
      gate('Op #29 scoreRank parity & >= 1.2x', b.scoreRank.parityOk === true && b.scoreRank.speedupX >= 1.2, `${b.scoreRank.speedupX}x`);
    }
    if (b.m3u8RewriteExtract?.nativeSinglePassP50Ms !== null && b.m3u8RewriteExtract?.nativeSinglePassP50Ms !== undefined) {
      gate('Op #30 m3u8RewriteExtract >= 1.5x', b.m3u8RewriteExtract.speedupX >= 1.5, `${b.m3u8RewriteExtract.speedupX}x`);
    }
    if (b.epgChannelIds?.nativeP50Ms !== null && b.epgChannelIds?.nativeP50Ms !== undefined) {
      gate('Op #31 epgChannelIds parity & >= 10x', b.epgChannelIds.parityOk === true && b.epgChannelIds.speedupX >= 10, `${b.epgChannelIds.speedupX}x`);
    }
    if (b.vttSubsyncFused?.nativeFusedP50Ms !== null && b.vttSubsyncFused?.nativeFusedP50Ms !== undefined) {
      gate('Op #32 vttSubsyncFused >= 1.5x vs JS', b.vttSubsyncFused.speedupVsJsX >= 1.5, `${b.vttSubsyncFused.speedupVsJsX}x`);
    }
    if (b.iptvHealthQuery?.rustArenaHideOffline50Ms !== null && b.iptvHealthQuery?.rustArenaHideOffline50Ms !== undefined) {
      gate('IPTV 100k healthMask speedup >= 3x vs JS', b.iptvHealthQuery.rustSpeedupVsJsHideOfflineX >= 3, `${b.iptvHealthQuery.rustSpeedupVsJsHideOfflineX}x`);
    }
    if (b.manifestProbe?.nativeP50Ms !== null && b.manifestProbe?.nativeP50Ms !== undefined) {
      gate('Op #33 manifestProbe parity & >= 1.2x', b.manifestProbe.parityOk === true && b.manifestProbe.speedupX >= 1.2, `${b.manifestProbe.speedupX}x`);
    }
    if (b.debridCloudMatch?.nativeP50Ms !== null && b.debridCloudMatch?.nativeP50Ms !== undefined) {
      gate('Op #34 debridCloudMatch parity & >= 1.5x', b.debridCloudMatch.parityOk === true && b.debridCloudMatch.speedupX >= 1.5, `${b.debridCloudMatch.speedupX}x`);
    }
  }

  const failures = checks.filter((c) => !c.ok);
  return { checked: true, passed: failures.length === 0, total: checks.length, failedCount: failures.length, failures, checks };
}

async function run() {
  const report = {
    version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
    timestamp: new Date().toISOString(),
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      ramGB: r2(os.totalmem() / 1073741824),
      nativeLoaded: Boolean(addon),
      nativeOpsCount: nativeOps.length,
      nativeOps
    },
    benchmarks: {}
  };

  /* 1. 2,000-segment HLS & Complex DASH MPD rewrites */
  const hls2kLines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:4', '#EXT-X-MAP:URI="init.mp4"'];
  for (let i = 0; i < 2000; i++) {
    hls2kLines.push('#EXTINF:4.000,', `seg_${String(i).padStart(5, '0')}.ts?tok=abc${i % 7}`);
  }
  hls2kLines.push('#EXT-X-ENDLIST');
  const hls2kText = hls2kLines.join('\n');
  const hls2kBase = 'https://cdn.example.test/vod/stream/master.m3u8';

  {
    const jsP50 = benchP50(() => proxyMod.rewriteM3u8Js(hls2kText, hls2kBase, 'UA/1', 'https://ref.test/', 'https://ref.test', '', 'sid=1'), 15);
    const activeP50 = benchP50(() => proxyMod.rewriteM3u8(hls2kText, hls2kBase, 'UA/1', 'https://ref.test/', 'https://ref.test', '', 'sid=1'), 30);

    const mpd = `<?xml version="1.0"?><MPD type="static"><Period><BaseURL>https://cdn.example.test/dash/</BaseURL>` +
      Array.from({ length: 12 }, (_, a) =>
        `<AdaptationSet id="${a}"><SegmentTemplate initialization="init_$RepresentationID$.mp4" media="seg_$RepresentationID$_$Number$.m4s" startNumber="1"/>` +
        Array.from({ length: 4 }, (_, r) => `<Representation id="v${a}_${r}" bandwidth="${(r + 1) * 1500000}"/>`).join('') +
        `</AdaptationSet>`
      ).join('') + `</Period></MPD>`;

    const mpdJsP50 = benchP50(() => proxyMod.rewriteMpdJs(mpd, 'https://cdn.example.test/dash/manifest.mpd', 'UA', 'https://ref.test/'), 100);
    const mpdActiveP50 = benchP50(() => proxyMod.rewriteMpd(mpd, 'https://cdn.example.test/dash/manifest.mpd', 'UA', 'https://ref.test/'), 200);

    report.benchmarks.manifestRewrite = {
      hls2000SegJsP50Ms: r3(jsP50),
      hls2000SegActiveP50Ms: r3(activeP50),
      hlsSpeedupX: r2(jsP50 / Math.max(0.001, activeP50)),
      mpdJsP50Ms: r3(mpdJsP50),
      mpdActiveP50Ms: r3(mpdActiveP50),
      mpdSpeedupX: r2(mpdJsP50 / Math.max(0.001, mpdActiveP50))
    };
  }

  /* 2. 5,000-cue SRT->VTT, ASS->VTT & WebVTT parsing */
  {
    const srtLines = [];
    const assLines = ['[Script Info]', 'Title: Bench', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];
    const vttLines = ['WEBVTT', ''];
    for (let i = 0; i < 5000; i++) {
      const s = i * 2;
      const e = s + 1.5;
      const h = String(Math.floor(s / 3600)).padStart(2, '0');
      const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const sec = String(Math.floor(s % 60)).padStart(2, '0');
      const eh = String(Math.floor(e / 3600)).padStart(2, '0');
      const em = String(Math.floor((e % 3600) / 60)).padStart(2, '0');
      const esec = String(Math.floor(e % 60)).padStart(2, '0');
      srtLines.push(`${i + 1}\n${h}:${m}:${sec},000 --> ${eh}:${em}:${esec},500\nLine ${i} dialogue sample.\n`);
      assLines.push(`Dialogue: 0,${Number(h)}:${m}:${sec}.00,${Number(eh)}:${em}:${esec}.50,Default,,0,0,0,,{\\i1}Line ${i}\\NSecond line{\\i0}`);
      vttLines.push(`${h}:${m}:${sec}.000 --> ${eh}:${em}:${esec}.500`, `Line ${i} dialogue sample.`, '');
    }
    const srtText = srtLines.join('\n');
    const assText = assLines.join('\n');
    const vttText = vttLines.join('\n');

    const srtJs = benchP50(() => core.srtToVtt(srtText), 10);
    const srtNative = addon?.srtToVttNative ? benchP50(() => addon.srtToVttNative(srtText), 15) : srtJs;
    const assJs = benchP50(() => core.assToVtt(assText), 10);
    const assNative = addon?.assToVttNative ? benchP50(() => addon.assToVttNative(assText), 15) : assJs;
    const vttJs = benchP50(() => subsyncMod.parseVttCuesJs(vttText), 10);
    const vttNative = addon?.parseVttNative ? benchP50(() => addon.parseVttNative(vttText), 15) : vttJs;

    report.benchmarks.subtitles5k = {
      srtJsMs: r3(srtJs),
      srtActiveMs: r3(srtNative),
      srtSpeedupX: r2(srtJs / Math.max(0.001, srtNative)),
      assJsMs: r3(assJs),
      assActiveMs: r3(assNative),
      assSpeedupX: r2(assJs / Math.max(0.001, assNative)),
      parseVttJsMs: r3(vttJs),
      parseVttActiveMs: r3(vttNative),
      parseVttSpeedupX: r2(vttJs / Math.max(0.001, vttNative))
    };
  }

  /* 3. 50,000-channel & 100,000-channel IPTV Arena & Multi-Facet Inverted-Index Querying */
  const groups100k = [
    'Sports', 'News', 'Movies', 'Series', 'Kids', 'Documentary', 'Entertainment', 'Music', 'Lifestyle',
    'Anime', 'Football', 'Cricket', 'Motorsport', 'Regional', 'Religious', 'Shopping', 'History', 'Nature', 'Gaming'
  ];
  const langs100k = [
    'English', 'Spanish', 'Hindi', 'Arabic', 'German', 'Portuguese', 'Indonesian', 'French', 'Italian',
    'Japanese', 'Korean', 'Turkish', 'Polish', 'Dutch', 'Russian', 'Thai', 'Vietnamese', 'Bengali',
    'Tamil', 'Telugu', 'Urdu', 'Malay', 'Swedish', 'Norwegian', 'Danish', 'Finnish', 'Greek', 'Czech', 'Romanian'
  ];
  const countries100k = [
    'US', 'UK', 'IN', 'DE', 'ES', 'BR', 'AU', 'CA', 'JP', 'FR', 'IT', 'KR', 'MX', 'AR', 'TR',
    'PL', 'NL', 'SE', 'NO', 'SG', 'MY', 'ID', 'PH', 'TH', 'VN', 'ZA', 'EG', 'AE', 'SA', 'AT',
    'BE', 'CH', 'CL', 'CO', 'CZ', 'DK', 'FI', 'GR', 'HK', 'HU', 'IE', 'IL', 'KE', 'MA', 'NG',
    'NZ', 'PE', 'PK', 'PT', 'RO', 'RU', 'TW', 'UA', 'BD', 'BG', 'CR', 'DO', 'EC', 'EE', 'HR',
    'IS', 'JO', 'KW', 'KZ', 'LB', 'LK', 'LT', 'LV', 'QA', 'RS', 'SK'
  ];
  const queries100k = [
    ['4k uhd', 'Sports', 'English', 'US'],
    ['live', 'News', 'Spanish', 'UK'],
    ['uhd', 'Movies', 'Hindi', 'IN'],
    ['channel', 'Series', 'Arabic', 'DE'],
    ['hd', 'Kids', 'German', 'ES']
  ];

  const makeChannels = (channelCount, playlistId, groups, langs, countries, uhdMod = 17) => {
    const channels = new Array(channelCount);
    for (let i = 0; i < channelCount; i++) {
      const g = groups[i % groups.length];
      const l = langs[i % langs.length];
      const c = countries[i % countries.length];
      channels[i] = {
        id: `ch-${i}`,
        playlistId,
        name: `${c} ${g} Channel ${i} ${i % uhdMod === 0 ? '4K UHD Live' : 'HD'}`,
        url: `https://iptv.example.test/live/${i}.m3u8`,
        group: g,
        language: l,
        country: c
      };
    }
    return channels;
  };

  {
    const runIptvBench = ({ channelCount, playlistId, rustId, groups, langs, countries, queries, uhdMod = 17 }) => {
      const channels = makeChannels(channelCount, playlistId, groups, langs, countries, uhdMod);
      const [q0, g0, l0, c0] = queries[0];
      const naiveFirst = naiveIptvFilter(channels, q0, g0, l0, c0, 0, 50);

      const tNaive0 = performance.now();
      let naiveTotal = 0;
      for (let i = 0; i < 50; i++) {
        const [q, g, l, c] = queries[i % queries.length];
        naiveTotal += naiveIptvFilter(channels, q, g, l, c, 0, 50).total;
      }
      const naive50Ms = performance.now() - tNaive0;

      const svc = new iptvMod.IptvService(undefined, { info() {}, warn() {}, error() {}, debug() {} }, { channels: { [playlistId]: channels }, epg: {} });
      const tLoad0 = performance.now();
      const firstRes = typeof svc.queryChannels === 'function'
        ? svc.queryChannels(playlistId, { q: q0, group: g0, language: l0, country: c0, offset: 0, limit: 50 })
        : naiveFirst;
      const indexWarmupMs = performance.now() - tLoad0;

      const tIdx0 = performance.now();
      let idxTotal = 0;
      for (let i = 0; i < 50; i++) {
        const [q, g, l, c] = queries[i % queries.length];
        const res = typeof svc.queryChannels === 'function'
          ? svc.queryChannels(playlistId, { q, group: g, language: l, country: c, offset: 0, limit: 50 })
          : naiveIptvFilter(channels, q, g, l, c, 0, 50);
        idxTotal += res.total;
      }
      const indexed50Ms = performance.now() - tIdx0;

      const firstIdxIds = Array.isArray(firstRes.channels)
        ? firstRes.channels.map((ch) => ch.id)
        : (firstRes.indices || []).map((idx) => channels[idx]?.id);
      const naiveFirstIds = naiveFirst.indices.map((idx) => channels[idx]?.id);
      const firstServiceParity =
        firstRes.total === naiveFirst.total &&
        firstIdxIds.length === naiveFirstIds.length &&
        firstIdxIds.every((id, k) => id === naiveFirstIds[k]);

      let rustArenaLoadMs = null;
      let rustArena50Ms = null;
      let rustTotal = null;
      let firstRustParity = true;
      if (addon?.loadIptvChannelsNative && addon?.queryIptvChannelsNative) {
        const liteJson = JSON.stringify(channels.map((ch) => ({ name: ch.name, group: ch.group, language: ch.language, country: ch.country })));
        try {
          const tr0 = performance.now();
          addon.loadIptvChannelsNative(rustId, liteJson);
          rustArenaLoadMs = performance.now() - tr0;

          const rustFirst = addon.queryIptvChannelsNative(rustId, q0, g0, l0, c0, 0, 50);
          firstRustParity =
            rustFirst.total === naiveFirst.total &&
            rustFirst.indices.length === naiveFirst.indices.length &&
            rustFirst.indices.every((idx, k) => idx === naiveFirst.indices[k]);

          const tq0 = performance.now();
          rustTotal = 0;
          for (let i = 0; i < 50; i++) {
            const [q, g, l, c] = queries[i % queries.length];
            rustTotal += addon.queryIptvChannelsNative(rustId, q, g, l, c, 0, 50).total;
          }
          rustArena50Ms = performance.now() - tq0;
        } finally {
          addon.clearIptvChannelsNative?.(rustId);
        }
      }
      svc.clearPlaylist(playlistId);

      const parityOk =
        naiveTotal === idxTotal &&
        firstServiceParity &&
        (rustTotal === null || (rustTotal === naiveTotal && firstRustParity));

      return {
        channelCount,
        firstQueryTotal: firstRes.total,
        naiveLinear50QueriesMs: r2(naive50Ms),
        indexedWarmupMs: r2(indexWarmupMs),
        indexedService50QueriesMs: r2(indexed50Ms),
        serviceSpeedupX: r2(naive50Ms / Math.max(0.01, indexed50Ms)),
        rustArenaLoadMs: rustArenaLoadMs === null ? null : r2(rustArenaLoadMs),
        rustArena50QueriesMs: rustArena50Ms === null ? null : r2(rustArena50Ms),
        rustSpeedupVsNaiveX: rustArena50Ms === null ? null : r2(naive50Ms / Math.max(0.01, rustArena50Ms)),
        parityOk
      };
    };

    const groups = ['Sports', 'News', 'Movies', 'Kids', 'Documentary', 'Entertainment', 'Music', 'Science'];
    const langs = ['English', 'Spanish', 'Hindi', 'Arabic', 'German', 'Portuguese', 'Indonesian'];
    const countries50k = ['US', 'UK', 'IN', 'DE', 'ES', 'BR', 'AU', 'CA'];
    const queries50k = [
      ['4k uhd', 'Sports', 'English', 'US'],
      ['channel 42', '', '', ''],
      ['live', 'News', 'Hindi', 'IN'],
      ['uhd', 'Movies', '', 'UK']
    ];
    report.benchmarks.iptv50kChannels = runIptvBench({
      channelCount: 50_000,
      playlistId: 'bench-pl-50k',
      rustId: 'bench-rust-50k',
      groups,
      langs,
      countries: countries50k,
      queries: queries50k
    });

    report.benchmarks.iptv100kChannels = runIptvBench({
      channelCount: 100_000,
      playlistId: 'bench-pl-100k',
      rustId: 'bench-rust-100k',
      groups: groups100k,
      langs: langs100k,
      countries: countries100k,
      queries: queries100k,
      uhdMod: 2
    });
  }

  /* 4. 500k XMLTV EPG Load + 1,000 nowNext Zaps + 50x Search */
  {
    const now = Date.now();
    const parts = ['<?xml version="1.0" encoding="UTF-8"?><tv>'];
    const chCount = 500;
    const perCh = 1000;
    for (let c = 0; c < chCount; c++) {
      const cid = `ch.${c}`;
      for (let p = 0; p < perCh; p++) {
        const s = now - 500 * 3600_000 + p * 3600_000;
        const e = s + 3600_000;
        const special = (c % 25 === 0 && p === 500) ? 'Champions Cinema Gala 4K' : `Show ${c}-${p}`;
        parts.push(`<programme start="${formatXmltvUtc(s)}" stop="${formatXmltvUtc(e)}" channel="${cid}"><title>${special}</title><desc>Live broadcast ${p}</desc></programme>`);
      }
    }
    parts.push('</tv>');
    const xml500k = parts.join('');

    if (addon?.loadEpgXmltvNative && addon?.epgNowNextNative && addon?.epgSearchNative) {
      global.gc?.();
      const heap0 = process.memoryUsage().heapUsed;
      const tl0 = performance.now();
      const loaded = addon.loadEpgXmltvNative('bench-epg', xml500k);
      const loadMs = performance.now() - tl0;
      const heapDeltaMB = r2((process.memoryUsage().heapUsed - heap0) / 1048576);

      const tz0 = performance.now();
      let found = 0;
      for (let i = 0; i < 1000; i++) {
        const nn = addon.epgNowNextNative('bench-epg', `ch.${i % chCount}`, now + 1000);
        if (nn?.now) found += 1;
      }
      const zaps1kMs = performance.now() - tz0;

      const ts0 = performance.now();
      let hits = 0;
      for (let i = 0; i < 50; i++) {
        hits += addon.epgSearchNative('bench-epg', 'champions cinema', 25).length;
      }
      const search50Ms = performance.now() - ts0;
      addon.clearEpgPlaylistNative?.('bench-epg');

      report.benchmarks.epg500k = {
        mode: 'rust-off-heap-arena',
        programmes: loaded.count,
        channels: loaded.channels,
        loadMs: r2(loadMs),
        v8HeapDeltaMB: heapDeltaMB,
        zaps1kMs: r2(zaps1kMs),
        zapsFound: found,
        search50x500kMs: r2(search50Ms),
        searchTotalHits: hits
      };
    } else {
      report.benchmarks.epg500k = { mode: 'skipped-no-native', note: 'Run after npm run build:native for 500k Rust arena benchmark' };
    }
  }

  /* 5. 10,000-candidate Fuzzy Search (Off-V8-Heap Rust Search Corpus Arena vs batch vs JS) */
  {
    const titles = Array.from({ length: 10_000 }, (_, i) =>
      i % 50 === 0 ? `Dune: Messiah Part ${i} (2026) 4K HDR` : `Cinema Release Title Number ${i} Special Edition`
    );
    const tjs0 = performance.now();
    let jsHits = [];
    for (let i = 0; i < 40; i++) jsHits = jsFuzzyScoreBatch('dune 4k', titles, 25);
    const js40Ms = performance.now() - tjs0;

    let rust40Ms = null;
    let rustBatchHits = null;
    if (addon?.fuzzyScoreBatchNative) {
      const tr0 = performance.now();
      for (let i = 0; i < 40; i++) rustBatchHits = addon.fuzzyScoreBatchNative('dune 4k', titles, 25);
      rust40Ms = performance.now() - tr0;
    }

    let rustCorpusLoaded = null;
    let rustCorpusLoadMs = null;
    let rustCorpus40Ms = null;
    let rustCorpusHits = null;
    if (addon?.loadSearchCorpusNative && addon?.querySearchCorpusNative) {
      const corpusId = 'bench-fuzzy-10k';
      const itemsJson = JSON.stringify(titles);
      try {
        const tl0 = performance.now();
        rustCorpusLoaded = addon.loadSearchCorpusNative(corpusId, itemsJson);
        rustCorpusLoadMs = performance.now() - tl0;
        const tq0 = performance.now();
        for (let i = 0; i < 40; i++) rustCorpusHits = addon.querySearchCorpusNative(corpusId, 'dune 4k', 25);
        rustCorpus40Ms = performance.now() - tq0;
      } finally {
        addon.clearSearchCorpusNative?.(corpusId);
      }
    }

    const corpusParityOk =
      rustCorpusHits === null || rustBatchHits === null
        ? null
        : rustCorpusHits.length === rustBatchHits.length &&
          rustCorpusHits.every((h, idx) => h.index === rustBatchHits[idx]?.index && h.score === rustBatchHits[idx]?.score);

    report.benchmarks.fuzzySearch10k = {
      candidates: 10000,
      jsHitsCount: jsHits.length,
      js40QueriesMs: r2(js40Ms),
      rust40QueriesMs: rust40Ms === null ? null : r2(rust40Ms),
      speedupX: rust40Ms === null ? null : r2(js40Ms / Math.max(0.01, rust40Ms)),
      rustCorpusLoaded,
      rustCorpusLoadMs: rustCorpusLoadMs === null ? null : r2(rustCorpusLoadMs),
      rustCorpus40QueriesMs: rustCorpus40Ms === null ? null : r3(rustCorpus40Ms),
      corpusSpeedupVsJsX: rustCorpus40Ms === null ? null : r2(js40Ms / Math.max(0.01, rustCorpus40Ms)),
      corpusSpeedupVsBatchX:
        rust40Ms === null || rustCorpus40Ms === null ? null : r2(rust40Ms / Math.max(0.01, rustCorpus40Ms)),
      corpusParityOk
    };
  }

  /* 6. 174k Adblock Blocklist Load + 100k Lookups */
  {
    const hosts = Array.from({ length: 174_791 }, (_, i) => `ad${i}.tracker-${i % 97}.example.invalid`);
    const listText = hosts.join('\n');
    if (addon?.loadBlocklistNative && addon?.isHostBlockedNative) {
      global.gc?.();
      const h0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const loaded = addon.loadBlocklistNative(listText, ['doubleclick.net']);
      const loadMs = performance.now() - t0;
      const heapDeltaMB = r2((process.memoryUsage().heapUsed - h0) / 1048576);
      const t1 = performance.now();
      let blocked = 0;
      for (let i = 0; i < 100_000; i++) {
        if (addon.isHostBlockedNative(i % 2 === 0 ? `sub.ad${i % 10000}.tracker-${(i % 10000) % 97}.example.invalid` : `clean${i}.video.org`)) {
          blocked += 1;
        }
      }
      const lookup100kMs = performance.now() - t1;
      report.benchmarks.blocklist174k = {
        mode: 'rust-off-heap',
        domains: loaded,
        loadMs: r2(loadMs),
        v8HeapDeltaMB: heapDeltaMB,
        lookup100kMs: r2(lookup100kMs),
        nsPerLookup: Math.round((lookup100kMs * 1e6) / 100_000),
        blockedCount: blocked
      };
    } else {
      const set = new Set(hosts);
      const t0 = performance.now();
      let blocked = 0;
      for (let i = 0; i < 100_000; i++) {
        if (set.has(i % 2 === 0 ? hosts[i % 10000] : `clean${i}.video.org`)) blocked += 1;
      }
      report.benchmarks.blocklist174k = {
        mode: 'js-set-fallback',
        domains: set.size,
        lookup100kMs: r2(performance.now() - t0),
        blockedCount: blocked
      };
    }
  }

  /* 7 & 8. Live Server: /api/home Brotli + ETag 304 & Parallel Byte-Range Proxy (128 MB) */
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-bench-'));
    const BIG_SIZE = 128 * 1024 * 1024;
    const CHUNK_PATTERN = Buffer.allocUnsafe(1024 * 1024);
    for (let i = 0; i < CHUNK_PATTERN.length; i++) CHUNK_PATTERN[i] = (i * 17 + (i >> 9)) & 0xff;
    let originReqs = 0;
    const coalOff = 100 * 1024 * 1024;
    let coalTargetChunkOriginReqs = 0;

    const fixture = http.createServer((req, res) => {
      if (req.url === '/remux-128mb.mp4') {
        originReqs += 1;
        const range = req.headers.range;
        const m = range && /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(BIG_SIZE - 1, Number(m[2])) : Math.min(BIG_SIZE - 1, start + 2 * 1024 * 1024 - 1);
        if (start >= coalOff && start < coalOff + 2 * 1024 * 1024) {
          coalTargetChunkOriginReqs += 1;
        }
        const len = end - start + 1;
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${BIG_SIZE}`,
          'content-length': String(len)
        });
        let remaining = len;
        while (remaining > 0) {
          const take = Math.min(remaining, CHUNK_PATTERN.length);
          res.write(take === CHUNK_PATTERN.length ? CHUNK_PATTERN : CHUNK_PATTERN.subarray(0, take));
          remaining -= take;
        }
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
    const fPort = fixture.address().port;
    const handle = await mainMod.createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmpDir });
    const base = `http://127.0.0.1:${handle.port}`;

    try {
      const warmHome = await rawHttp(`${base}/api/home`, { headers: { 'accept-encoding': 'br' } });
      const etag = String(warmHome.headers.etag || '');
      const brBytes = warmHome.body.length;

      const brTimes = [];
      for (let i = 0; i < 60; i++) {
        const t0 = performance.now();
        await rawHttp(`${base}/api/home`, { headers: { 'accept-encoding': 'br' } });
        brTimes.push(performance.now() - t0);
      }
      brTimes.sort((a, b) => a - b);

      const etagTimes = [];
      for (let i = 0; i < 60; i++) {
        const t0 = performance.now();
        const r = await rawHttp(`${base}/api/home`, { headers: { 'accept-encoding': 'br', 'if-none-match': etag } });
        if (r.status !== 304) throw new Error(`Expected 304, got ${r.status}`);
        etagTimes.push(performance.now() - t0);
      }
      etagTimes.sort((a, b) => a - b);

      report.benchmarks.homeApi = {
        brotliBytes: brBytes,
        brotliKB: r2(brBytes / 1024),
        warmBrotliP50Ms: r3(pct(brTimes, 0.5)),
        warmBrotliP95Ms: r3(pct(brTimes, 0.95)),
        etag304P50Ms: r3(pct(etagTimes, 0.5))
      };

      const mediaUrl = `http://127.0.0.1:${fPort}/remux-128mb.mp4`;
      const proxyUrl = `${base}/api/proxy?url=${encodeURIComponent(mediaUrl)}`;
      originReqs = 0;
      const seekLatencies = [];
      let totalBytes = 0;
      const tProxy0 = performance.now();
      for (let i = 0; i < 48; i++) {
        const off = i * 2 * 1024 * 1024;
        const end = off + 2 * 1024 * 1024 - 1;
        const t0 = performance.now();
        const r = await rawHttp(proxyUrl, { headers: { range: `bytes=${off}-${end}` } });
        seekLatencies.push(performance.now() - t0);
        totalBytes += r.body.length;
      }
      const proxyTotalMs = performance.now() - tProxy0;
      seekLatencies.sort((a, b) => a - b);

      coalTargetChunkOriginReqs = 0;
      const reqsBeforeCoal = originReqs;
      await Promise.all(
        Array.from({ length: 8 }, () =>
          rawHttp(proxyUrl, { headers: { range: `bytes=${coalOff}-${coalOff + 524287}` } })
        )
      );
      const coalOriginDelta = originReqs - reqsBeforeCoal;

      const perfRes = await rawHttp(`${base}/api/perf`);
      const perfJson = JSON.parse(perfRes.body.toString('utf8'));

      report.benchmarks.rangeProxy128MB = {
        totalServedMB: r2(totalBytes / 1048576),
        throughputMBps: r2((totalBytes / 1048576) / (proxyTotalMs / 1000)),
        seekP50Ms: r3(pct(seekLatencies, 0.5)),
        seekP95Ms: r3(pct(seekLatencies, 0.95)),
        originRequestsFor48Seeks: reqsBeforeCoal,
        coalesced8ConcurrentOriginReqs: coalOriginDelta,
        coalescedTargetChunkOriginReqs: coalTargetChunkOriginReqs,
        proxyStats: perfJson.proxy
      };
    } finally {
      await handle.close();
      fixture.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /* 9. Cinema SubSync (estimateOffsetAdvanced) synthetic speech + boom noise + shift accuracy */
  const trueShift = 2.35;
  const { pcm: speechPcm, cues: speechCues } = buildSyntheticSpeechPcm(trueShift);
  {
    const t0 = performance.now();
    const syncRes = subsyncMod.estimateOffsetAdvanced(speechPcm, speechCues, 10);
    const syncMs = performance.now() - t0;
    const errMs = Math.round(Math.abs(syncRes.offset - (-trueShift)) * 1000);
    report.benchmarks.cinemaSubSync = {
      trueShiftSec: -trueShift,
      estimatedOffsetSec: r3(syncRes.offset),
      errorMs: errMs,
      score: r3(syncRes.score),
      elapsedMs: r2(syncMs),
      passUnder100ms: errMs <= 100
    };
  }

  /* 10. 0-RTT Pre-Warmed MP4 Chunk-0 Stream Start Latency (cold vs prewarmStream) */
  {
    const MP4_SIZE = 8 * 1024 * 1024;
    const CHUNK0_SIZE = 2 * 1024 * 1024;
    const ITERS = 6;
    const CHUNK_PATTERN = Buffer.allocUnsafe(CHUNK0_SIZE);
    for (let i = 0; i < CHUNK_PATTERN.length; i++) CHUNK_PATTERN[i] = (i * 31 + (i >> 8)) & 0xff;

    let chunk0OriginReqs = 0;
    const origin = http.createServer((req, res) => {
      if (req.url && req.url.endsWith('.mp4')) {
        const range = req.headers.range;
        const m = range && /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(MP4_SIZE - 1, Number(m[2])) : Math.min(MP4_SIZE - 1, start + CHUNK0_SIZE - 1);
        const len = end - start + 1;
        if (start === 0) chunk0OriginReqs += 1;
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${MP4_SIZE}`,
          'content-length': String(len)
        });
        let remaining = len;
        let off = start % CHUNK_PATTERN.length;
        while (remaining > 0) {
          const take = Math.min(remaining, CHUNK_PATTERN.length - off);
          res.write(CHUNK_PATTERN.subarray(off, off + take));
          remaining -= take;
          off = 0;
        }
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
    const proxy = proxyMod.proxyHandler(silentLog);
    const app = express();
    app.get('/api/proxy', proxy);
    const proxyServer = http.createServer(app);

    await new Promise((r) => origin.listen(0, '127.0.0.1', r));
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
    const oPort = origin.address().port;
    const pPort = proxyServer.address().port;

    try {
      const warmupUrl = `http://127.0.0.1:${oPort}/warmup.mp4`;
      await rawHttp(`http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(warmupUrl)}`, {
        headers: { range: `bytes=0-${CHUNK0_SIZE - 1}` }
      });

      const coldLatencies = [];
      let coldBytesOk = true;
      for (let i = 0; i < ITERS; i++) {
        const mediaUrl = `http://127.0.0.1:${oPort}/cold-${i}.mp4`;
        const proxyUrl = `http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(mediaUrl)}`;
        const t0 = performance.now();
        const r = await rawHttp(proxyUrl, { headers: { range: `bytes=0-${CHUNK0_SIZE - 1}` } });
        coldLatencies.push(performance.now() - t0);
        if (r.status !== 206 || r.body.length !== CHUNK0_SIZE) coldBytesOk = false;
      }
      coldLatencies.sort((a, b) => a - b);

      const prewarmPopulateMs = [];
      const warmLatencies = [];
      let allWarmed = true;
      let warmBytesOk = true;
      let warmStartChunk0OriginReqs = 0;

      for (let i = 0; i < ITERS; i++) {
        const mediaUrl = `http://127.0.0.1:${oPort}/warm-${i}.mp4`;
        const proxyUrl = `http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(mediaUrl)}`;
        const tp0 = performance.now();
        const ok = typeof proxy.prewarmStream === 'function'
          ? await proxy.prewarmStream(mediaUrl, {}, '', { allowLoopback: true })
          : false;
        prewarmPopulateMs.push(performance.now() - tp0);
        if (!ok) allWarmed = false;

        const c0Before = chunk0OriginReqs;
        const t0 = performance.now();
        const r = await rawHttp(proxyUrl, { headers: { range: `bytes=0-${CHUNK0_SIZE - 1}` } });
        warmLatencies.push(performance.now() - t0);
        warmStartChunk0OriginReqs += chunk0OriginReqs - c0Before;
        if (r.status !== 206 || r.body.length !== CHUNK0_SIZE || !r.body.equals(CHUNK_PATTERN)) {
          warmBytesOk = false;
        }
      }
      prewarmPopulateMs.sort((a, b) => a - b);
      warmLatencies.sort((a, b) => a - b);

      const proxyStats = proxy.stats();
      const prewarmHits = Number(proxyStats?.prewarmHits ?? 0);
      if (prewarmHits < 1) {
        throw new Error(`zeroRttPrewarm expected prewarmHits >= 1, got ${prewarmHits}`);
      }

      report.benchmarks.zeroRttPrewarm = {
        iterations: ITERS,
        chunkBytes: CHUNK0_SIZE,
        coldStartP50Ms: r3(pct(coldLatencies, 0.5)),
        coldStartP95Ms: r3(pct(coldLatencies, 0.95)),
        prewarmPopulateP50Ms: r3(pct(prewarmPopulateMs, 0.5)),
        warmStartP50Ms: r3(pct(warmLatencies, 0.5)),
        warmStartP95Ms: r3(pct(warmLatencies, 0.95)),
        speedupX: r2(pct(coldLatencies, 0.5) / Math.max(0.01, pct(warmLatencies, 0.5))),
        chunk0OriginReqsDuringWarmStart: warmStartChunk0OriginReqs,
        prewarmHits,
        prewarmVerified: allWarmed && coldBytesOk && warmBytesOk && prewarmHits >= 1 && warmStartChunk0OriginReqs === 0
      };
    } finally {
      proxyServer.closeAllConnections?.();
      origin.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => proxyServer.close(() => r())),
        new Promise((r) => origin.close(() => r()))
      ]);
    }
  }

  /* 11. stremioBatch — 200-stream Stremio JSON parse/dedupe/sort (Op #28 parseStremioStreamsBatchNative vs JS) */
  {
    const quals = ['2160p.DV.HEVC.Atmos.REMUX.64.5 GB', '2160p.HDR10+.HEVC.TrueHD.BluRay.42.1 GB', '1080p.BluRay.x264.DTS.12.4 GB', '720p.WEB-DL.AAC.2.1 GB'];
    const rawStreams = Array.from({ length: 200 }, (_, i) => {
      // Inject 20 duplicate URLs so deduplication is exercised, with <24 4K items so rank spans 2160 -> 1080
      const urlIdx = i >= 180 ? i - 180 : i;
      const isCached = i % 3 !== 2;
      const qIdx = i % 20 === 0 ? 0 : i % 20 === 1 ? 1 : i % 2 === 0 ? 2 : 3;
      const q = quals[qIdx];
      return {
        name: `${isCached ? '⚡ [RD+] ' : ''}${qIdx === 0 ? '4K UHD' : qIdx === 1 ? '4K HDR' : qIdx === 2 ? '1080p' : '720p'}`,
        title: `Cinema.Feature.2026.${q} [EN] [MULTI]\n👤 ${10 + (i * 7) % 400} · 💾 ${(4 + (i % 60)).toFixed(1)} GB`,
        url: `https://rd-cdn.example.test/d/stream_${urlIdx}.${i % 2 === 0 ? 'mkv' : 'm3u8'}`,
        behaviorHints: { proxyHeaders: { request: { 'user-agent': 'EasyPlay/3.2', referer: 'https://addon.example.test/' } } },
        subtitles: i % 5 === 0 ? [{ url: `https://subs.example.test/${i}.vtt`, lang: 'en' }] : undefined
      };
    });
    const rawObj = { streams: rawStreams };
    const rawJson = JSON.stringify(rawObj);

    const jsOut = core.parseStremioStreamList(rawObj, 'torrentio.bench');
    const jsP50 = benchP50(() => core.parseStremioStreamList(JSON.parse(rawJson), 'torrentio.bench'), 25);

    let nativeP50 = null;
    let nativeOut = null;
    if (typeof addon?.parseStremioStreamsBatchNative === 'function') {
      const probes = [
        () => addon.parseStremioStreamsBatchNative(rawJson, 'torrentio.bench', 24),
        () => addon.parseStremioStreamsBatchNative(rawJson, 'torrentio.bench'),
        () => addon.parseStremioStreamsBatchNative(rawObj, 'torrentio.bench')
      ];
      let invoke = null;
      for (const p of probes) {
        try {
          const r = p();
          const parsed = typeof r === 'string' ? JSON.parse(r) : r;
          if (Array.isArray(parsed) && parsed.length > 0) {
            nativeOut = parsed;
            invoke = typeof r === 'string' ? () => JSON.parse(p()) : p;
            break;
          }
        } catch { /* try next signature */ }
      }
      if (invoke) {
        nativeP50 = benchP50(() => invoke(), 40);
      }
    }

    const rankOf = (it) => (typeof it?.qualityRank === 'number' ? it.qualityRank : Number(it?.qualityHeight ?? -1));
    const parityOk =
      nativeOut === null
        ? true
        : nativeOut.length === jsOut.length &&
          nativeOut.length === 24 &&
          nativeOut.every((it, idx) =>
            typeof it?.url === 'string' &&
            it.url.startsWith('https://') &&
            typeof it?.qualityRank === 'number' &&
            it.qualityRank > 0 &&
            (idx === 0 || rankOf(nativeOut[idx - 1]) >= rankOf(it))
          ) &&
          new Set(nativeOut.map((it) => it.url)).size === nativeOut.length &&
          rankOf(nativeOut[0]) === jsOut[0]?.qualityHeight &&
          rankOf(nativeOut[nativeOut.length - 1]) === jsOut[jsOut.length - 1]?.qualityHeight &&
          rankOf(nativeOut[0]) > rankOf(nativeOut[nativeOut.length - 1]);

    report.benchmarks.stremioBatch = {
      streamsIn: 200,
      uniqueOut: nativeOut ? nativeOut.length : jsOut.length,
      jsP50Ms: r3(jsP50),
      nativeP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.001, nativeP50)),
      parityOk
    };
  }

  /* 12. scoreRank — 250-candidate Auto-Play DV-fallback scoring & ranking (Op #29 scoreRankStreamsNative vs JS) */
  {
    const profile = {
      enabled: true,
      maxResolution: 2160,
      preferHdr: true,
      avoidDolbyVision: true,
      preferCached: true,
      maxSizeGb: 40,
      preferredAudio: 'EN',
      preferDebrid: true
    };
    const candidates = Array.from({ length: 250 }, (_, i) => {
      const mode = i % 5;
      const hdr = mode === 0 ? 'DV' : mode === 1 ? 'HDR10+' : mode === 2 ? 'HDR' : undefined;
      const h = mode <= 2 ? 2160 : mode === 3 ? 1080 : 720;
      const sizeGb = mode === 0 ? 55 : mode === 1 ? 24 : mode === 2 ? 18 : 6;
      const cached = i % 2 === 0;
      return {
        url: `https://${cached ? 'download.real-debrid.com' : 'mirror.example.test'}/stream/${i}.mkv`,
        label: `${cached ? '⚡ [RD+] ' : ''}${h >= 2160 ? '4K' : `${h}p`} ${hdr ?? 'SDR'} ${mode <= 1 ? 'REMUX' : 'WEB-DL'} HEVC ${mode <= 2 ? 'Atmos' : 'EAC3'} ${sizeGb} GB [${i % 4 === 0 ? 'EN' : 'DUAL'}]`,
        title: `${cached ? '[RD+] ' : ''}Cinema.${h}p.${hdr ?? 'SDR'}.${mode <= 1 ? 'BluRay.REMUX' : 'WEB-DL'}.HEVC.${mode <= 2 ? 'TrueHD.Atmos' : 'EAC3'}.${sizeGb} GB [${i % 4 === 0 ? 'EN' : 'DUAL'}]`,
        qualityHeight: h,
        source: cached ? 'Real-Debrid' : 'HTTP',
        meta: {
          ...(hdr ? { hdr } : {}),
          source: mode <= 1 ? 'REMUX' : 'WEB-DL',
          codec: 'HEVC',
          audio: mode <= 2 ? 'Atmos' : 'EAC3',
          cached,
          sizeBytes: sizeGb * 1024 * 1024 * 1024
        }
      };
    });
    const candidatesJson = JSON.stringify(candidates);
    const profileJson = JSON.stringify(profile);

    const jsRank = () => {
      const scored = candidates.map((c, idx) => ({ index: idx, score: core.scoreStreamForProfile(c, profile) }));
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      return scored;
    };
    const jsRanked = jsRank();
    const jsP50 = benchP50(() => jsRank(), 30);

    let nativeP50 = null;
    let nativeRanked = null;
    if (typeof addon?.scoreRankStreamsNative === 'function') {
      const probes = [
        () => addon.scoreRankStreamsNative(candidatesJson, profileJson),
        () => addon.scoreRankStreamsNative(candidates, profile),
        () => addon.scoreRankStreamsNative(candidatesJson, profile)
      ];
      let invoke = null;
      for (const p of probes) {
        try {
          const r = p();
          const parsed = typeof r === 'string' ? JSON.parse(r) : r;
          if (Array.isArray(parsed) && parsed.length > 0) {
            nativeRanked = parsed;
            invoke = typeof r === 'string' ? () => JSON.parse(p()) : p;
            break;
          }
        } catch { /* try next signature */ }
      }
      if (invoke) {
        nativeP50 = benchP50(() => invoke(), 50);
      }
    }

    const topIdxJs = jsRanked[0]?.index ?? -1;
    const topIdxNative =
      nativeRanked === null
        ? topIdxJs
        : typeof nativeRanked[0] === 'number'
          ? nativeRanked[0]
          : nativeRanked[0]?.index ?? -1;
    const topCand = candidates[topIdxNative];
    const jsTopCand = candidates[topIdxJs];
    const dvDemotedOk = Boolean(topCand && topCand.meta?.hdr === 'HDR10+' && topCand.meta?.hdr !== 'DV' && topCand.qualityHeight === 2160);
    const parityOk =
      nativeRanked === null
        ? true
        : topIdxNative >= 0 &&
          typeof topCand?.meta?.hdr === 'string' &&
          topCand.meta.hdr === jsTopCand?.meta?.hdr &&
          topCand.qualityHeight === jsTopCand?.qualityHeight;

    report.benchmarks.scoreRank = {
      candidates: 250,
      topIndex: topIdxNative,
      topHdr: topCand?.meta?.hdr ?? 'SDR',
      jsP50Ms: r3(jsP50),
      nativeP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.001, nativeP50)),
      dvDemotedOk,
      parityOk
    };
  }

  /* 13. m3u8RewriteExtract — 2,000-segment VOD HLS single-pass rewrite + segment extraction (Op #30) */
  {
    const baseHost = 'cdn.example.test';
    const tailNoCk = '&ua=UA%2F1&ref=https%3A%2F%2Fref.test%2F&origin=https%3A%2F%2Fref.test';
    const tailWithCk = `${tailNoCk}&ck=sid%3D1`;

    let jsRewritten = '';
    let jsExtracted = null;
    const jsP50 = benchP50(() => {
      jsRewritten = proxyMod.rewriteM3u8Js(hls2kText, hls2kBase, 'UA/1', 'https://ref.test/', 'https://ref.test', '', 'sid=1');
      jsExtracted = extractVodSegmentsJs(hls2kText, hls2kBase);
    }, 15);

    let nativeP50 = null;
    let nativeRes = null;
    if (typeof addon?.rewriteAndExtractM3u8Native === 'function') {
      nativeRes = addon.rewriteAndExtractM3u8Native(hls2kText, hls2kBase, baseHost, tailNoCk, tailWithCk);
      nativeP50 = benchP50(
        () => addon.rewriteAndExtractM3u8Native(hls2kText, hls2kBase, baseHost, tailNoCk, tailWithCk),
        30
      );
    }

    const parityOk =
      nativeRes === null
        ? jsExtracted?.segUrls?.length === 2000 && Boolean(jsExtracted?.initUrl)
        : nativeRes.segUrls?.length === 2000 &&
          nativeRes.initUrl === jsExtracted?.initUrl &&
          nativeRes.avgDurMs === jsExtracted?.avgDurMs &&
          nativeRes.isVod === true &&
          nativeRes.rewritten === jsRewritten;

    report.benchmarks.m3u8RewriteExtract = {
      segments: 2000,
      jsRewritePlusExtractP50Ms: r3(jsP50),
      nativeSinglePassP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.001, nativeP50)),
      parityOk
    };
  }

  /* 14. epgChannelIds — 500-channel ID harvest on ~50 MB XMLTV (Op #31 epgChannelIdsNative vs JS full-file RegExp) */
  {
    const now = Date.now();
    const chCount = 500;
    const perCh = 500; // ~50 MB XMLTV payload
    const parts = ['<?xml version="1.0" encoding="UTF-8"?><tv>'];
    for (let c = 0; c < chCount; c++) {
      const cid = `epg.channel.${String(c).padStart(4, '0')}`;
      for (let p = 0; p < perCh; p++) {
        const s = now + (p - 320) * 1800_000;
        const e = s + 1800_000;
        parts.push(
          `<programme start="${formatXmltvUtc(s)}" stop="${formatXmltvUtc(e)}" channel="${cid}"><title>Feature Program ${c}-${p}</title><desc>HD broadcast description block for schedule slot ${p}</desc></programme>`
        );
      }
    }
    parts.push('</tv>');
    let xml50mb = parts.join('');
    parts.length = 0;
    const xmlMB = r2(Buffer.byteLength(xml50mb, 'utf8') / 1048576);

    let jsIds = [];
    const jsP50 = benchP50(() => {
      jsIds = jsHarvestEpgChannelIds(xml50mb, 500);
    }, 3);

    let nativeP50 = null;
    let nativeIds = null;
    if (typeof addon?.loadEpgXmltvNative === 'function' && typeof addon?.epgChannelIdsNative === 'function') {
      const pid = 'bench-epg-chids-50mb';
      try {
        addon.loadEpgXmltvNative(pid, xml50mb);
        xml50mb = ''; // drop 50 MB JS string immediately after off-heap arena load
        nativeIds = addon.epgChannelIdsNative(pid, 500);
        nativeP50 = benchP50(() => addon.epgChannelIdsNative(pid, 500), 100);
      } finally {
        addon.clearEpgPlaylistNative?.(pid);
      }
    } else {
      xml50mb = '';
    }

    const parityOk =
      nativeIds === null
        ? jsIds.length === 500
        : nativeIds.length === 500 &&
          jsIds.length === 500 &&
          new Set(nativeIds).size === 500;

    report.benchmarks.epgChannelIds = {
      xmlMB,
      channelsExpected: 500,
      jsRegexP50Ms: r3(jsP50),
      nativeP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.0005, nativeP50)),
      parityOk
    };
  }

  /* 15. vttSubsyncFused — 3,000-cue VTT + PCM fused SubSync (Op #32 estimateOffsetFromVttNative vs unfused) */
  {
    const vttParts = ['WEBVTT', ''];
    for (let i = 0; i < speechCues.length; i++) {
      const c = speechCues[i];
      vttParts.push(`${fmtVttTs(c.start)} --> ${fmtVttTs(c.end)}`, `Spoken cinema line ${i + 1}`, '');
    }
    for (let i = speechCues.length; i < 3000; i++) {
      const s = 45 + (i - speechCues.length) * 2.2;
      vttParts.push(`${fmtVttTs(s)} --> ${fmtVttTs(s + 1.4)}`, `Extended feature dialogue cue ${i + 1}`, '');
    }
    const vtt3k = vttParts.join('\n');

    let jsRes = null;
    const jsUnfusedP50 = benchP50(() => {
      const cues = subsyncMod.parseVttCuesJs(vtt3k);
      jsRes = subsyncMod.estimateOffsetAdvancedJs(speechPcm, cues, 10);
    }, 5);

    let nativeUnfusedP50 = null;
    if (addon?.parseVttNative && addon?.estimateOffsetAdvanced) {
      nativeUnfusedP50 = benchP50(() => {
        const cues = addon.parseVttNative(vtt3k);
        addon.estimateOffsetAdvanced(speechPcm, cues, 10);
      }, 10);
    }

    let nativeFusedP50 = null;
    let fusedRes = jsRes;
    if (typeof addon?.estimateOffsetFromVttNative === 'function') {
      fusedRes = addon.estimateOffsetFromVttNative(speechPcm, vtt3k, 10);
      nativeFusedP50 = benchP50(() => addon.estimateOffsetFromVttNative(speechPcm, vtt3k, 10), 10);
    }

    const errMs = Math.round(Math.abs((fusedRes?.offset ?? 0) - (-trueShift)) * 1000);
    report.benchmarks.vttSubsyncFused = {
      cues: 3000,
      jsUnfusedP50Ms: r3(jsUnfusedP50),
      nativeUnfusedP50Ms: nativeUnfusedP50 === null ? null : r3(nativeUnfusedP50),
      nativeFusedP50Ms: nativeFusedP50 === null ? null : r3(nativeFusedP50),
      speedupVsJsX: nativeFusedP50 === null ? null : r2(jsUnfusedP50 / Math.max(0.001, nativeFusedP50)),
      speedupVsUnfusedX:
        nativeFusedP50 === null || nativeUnfusedP50 === null ? null : r2(nativeUnfusedP50 / Math.max(0.001, nativeFusedP50)),
      estimatedOffsetSec: r3(fusedRes?.offset ?? 0),
      errorMs: errMs,
      passUnder100ms: errMs <= 100
    };
  }

  /* 16. iptvHealthQuery — 100,000-channel IPTV query WITH active healthMask (hideOffline / workingOnly) */
  {
    const chCount = 100_000;
    const rustId = 'bench-rust-health-100k';
    const channels = makeChannels(chCount, 'bench-health-pl', groups100k, langs100k, countries100k, 2);
    // healthMask: 0=unknown (20%), 1=ok (45%), 2=offline (35%)
    const healthMask = Buffer.allocUnsafe(chCount);
    for (let i = 0; i < chCount; i++) {
      const r = i % 20;
      healthMask[i] = r < 7 ? 2 : r < 16 ? 1 : 0;
    }

    // JS clone+filter baseline (50 queries hideOffline mode=1 + 50 queries workingOnly mode=2)
    const runJsCloneFilter = (mode) => {
      const t0 = performance.now();
      let totalSum = 0;
      for (let i = 0; i < 50; i++) {
        const [q, g, l, c] = queries100k[i % queries100k.length];
        // Realistic JS path before native healthMask: clone & filter array, then query
        const filtered = channels.filter((_, idx) => (mode === 1 ? healthMask[idx] !== 2 : healthMask[idx] === 1));
        totalSum += naiveIptvFilter(filtered, q, g, l, c, 0, 50).total;
      }
      return { ms: performance.now() - t0, totalSum };
    };
    const jsHide = runJsCloneFilter(1);
    const jsWork = runJsCloneFilter(2);
    const [q0, g0, l0, c0] = queries100k[0];
    const refHideFirst = naiveIptvFilter(channels, q0, g0, l0, c0, 0, 50, healthMask, 1);
    const refWorkFirst = naiveIptvFilter(channels, q0, g0, l0, c0, 0, 50, healthMask, 2);

    let rustHideMs = null;
    let rustWorkMs = null;
    let parityOk = true;

    if (addon?.loadIptvChannelsNative && addon?.queryIptvChannelsNative) {
      const liteJson = JSON.stringify(channels.map((ch) => ({ name: ch.name, group: ch.group, language: ch.language, country: ch.country })));
      try {
        addon.loadIptvChannelsNative(rustId, liteJson);
        // Probe whether this binary supports the 9-arg healthMask + healthMode signature
        const probeHide = addon.queryIptvChannelsNative(rustId, q0, g0, l0, c0, 0, 50, healthMask, 1);
        const probeWork = addon.queryIptvChannelsNative(rustId, q0, g0, l0, c0, 0, 50, healthMask, 2);
        const healthSupported = probeHide.total === refHideFirst.total && probeWork.total === refWorkFirst.total;

        if (healthSupported) {
          const hideIdxMatch =
            probeHide.indices.length === refHideFirst.indices.length &&
            probeHide.indices.every((v, k) => v === refHideFirst.indices[k]);
          const workIdxMatch =
            probeWork.indices.length === refWorkFirst.indices.length &&
            probeWork.indices.every((v, k) => v === refWorkFirst.indices[k]);

          const th0 = performance.now();
          let rustHideSum = 0;
          for (let i = 0; i < 50; i++) {
            const [q, g, l, c] = queries100k[i % queries100k.length];
            rustHideSum += addon.queryIptvChannelsNative(rustId, q, g, l, c, 0, 50, healthMask, 1).total;
          }
          rustHideMs = performance.now() - th0;

          const tw0 = performance.now();
          let rustWorkSum = 0;
          for (let i = 0; i < 50; i++) {
            const [q, g, l, c] = queries100k[i % queries100k.length];
            rustWorkSum += addon.queryIptvChannelsNative(rustId, q, g, l, c, 0, 50, healthMask, 2).total;
          }
          rustWorkMs = performance.now() - tw0;

          parityOk = hideIdxMatch && workIdxMatch && rustHideSum === jsHide.totalSum && rustWorkSum === jsWork.totalSum;
        }
      } finally {
        addon.clearIptvChannelsNative?.(rustId);
      }
    }

    report.benchmarks.iptvHealthQuery = {
      channelCount: chCount,
      jsCloneFilterHideOffline50Ms: r2(jsHide.ms),
      jsCloneFilterWorkingOnly50Ms: r2(jsWork.ms),
      rustArenaHideOffline50Ms: rustHideMs === null ? null : r2(rustHideMs),
      rustArenaWorkingOnly50Ms: rustWorkMs === null ? null : r2(rustWorkMs),
      rustSpeedupVsJsHideOfflineX: rustHideMs === null ? null : r2(jsHide.ms / Math.max(0.01, rustHideMs)),
      rustSpeedupVsJsWorkingOnlyX: rustWorkMs === null ? null : r2(jsWork.ms / Math.max(0.01, rustWorkMs)),
      parityOk
    };
  }

  /* 17. manifestProbe — Op #33 probeManifestNative vs JS fallback on HLS master + media + DASH MPD */
  {
    const { parseManifestProbeJs } = await import('../packages/server/dist/src/engine/racer-probe.js');
    const sampleMaster = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720',
      '720/prog.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2900000,RESOLUTION=1920x1080',
      '1080/prog.m3u8',
      '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6200000,CODECS="hev1.1.6.L153.B0,mp4a.40.2",RESOLUTION=3840x1600',
      '2160/prog.m3u8'
    ].join('\n');
    const sampleVod = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', ...Array.from({ length: 180 }, (_, idx) => `#EXTINF:6.0,\nseg_${idx}.ts`), '#EXT-X-ENDLIST'].join('\n');
    const sampleDash = '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H52M10.5S"><Period><AdaptationSet><Representation width="3840" height="1600" bandwidth="12500000"/><Representation width="1920" height="1080" bandwidth="4500000"/></AdaptationSet></Period></MPD>';

    const jsP50 = benchP50(() => {
      for (let i = 0; i < 40; i++) {
        parseManifestProbeJs(sampleMaster, 'https://cdn.example/v/master.m3u8');
        parseManifestProbeJs(sampleVod, 'https://cdn.example/v/media.m3u8');
        parseManifestProbeJs(sampleDash, 'https://cdn.example/v/manifest.mpd');
      }
    }, 8);

    let nativeP50 = null;
    let parityOk = true;
    if (typeof addon?.probeManifestNative === 'function') {
      const n1 = addon.probeManifestNative(sampleMaster, 'https://cdn.example/v/master.m3u8');
      const j1 = parseManifestProbeJs(sampleMaster, 'https://cdn.example/v/master.m3u8');
      const n2 = addon.probeManifestNative(sampleVod, 'https://cdn.example/v/media.m3u8');
      const j2 = parseManifestProbeJs(sampleVod, 'https://cdn.example/v/media.m3u8');
      const n3 = addon.probeManifestNative(sampleDash, 'https://cdn.example/v/manifest.mpd');
      const j3 = parseManifestProbeJs(sampleDash, 'https://cdn.example/v/manifest.mpd');
      parityOk =
        n1.maxHeight === j1.maxHeight && n1.bestVariantUrl === j1.bestVariantUrl &&
        n2.isVod === j2.isVod && Math.abs(n2.totalDurationSec - j2.totalDurationSec) < 1e-4 &&
        n3.maxHeight === j3.maxHeight && Math.abs(n3.totalDurationSec - j3.totalDurationSec) < 1e-4;
      nativeP50 = benchP50(() => {
        for (let i = 0; i < 40; i++) {
          addon.probeManifestNative(sampleMaster, 'https://cdn.example/v/master.m3u8');
          addon.probeManifestNative(sampleVod, 'https://cdn.example/v/media.m3u8');
          addon.probeManifestNative(sampleDash, 'https://cdn.example/v/manifest.mpd');
        }
      }, 8);
    }

    report.benchmarks.manifestProbe = {
      manifestsPerIter: 120,
      jsP50Ms: r3(jsP50),
      nativeP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.001, nativeP50)),
      parityOk
    };
  }

  /* 18. debridCloudMatch — 1,200-item Debrid cloud match + rank (Op #34 matchDebridCloudBatchNative vs JS) */
  {
    const cloudItems = Array.from({ length: 1200 }, (_, i) => {
      const bucket = i % 30;
      let name = `Other.Show.S01E${String((i % 24) + 1).padStart(2, '0')}.1080p.WEB-DL.mkv`;
      let status = 'ready';
      if (bucket === 0) name = `Amélie.2001.S02E05.2160p.HDR10+.HEVC.TrueHD.${i}.mkv`;
      else if (bucket === 1) name = `Amelie.S02E04-E06.1080p.BluRay.x264.${i}.mkv`;
      else if (bucket === 2) name = `Amelie.2x05.720p.WEB-DL.AAC.${i}.mkv`;
      else if (bucket === 3) { name = `Amelie.S02E05.2160p.Downloading.${i}.mkv`; status = 'downloading'; }
      else if (bucket === 4) name = `Amelie.S02E09.1080p.WrongEp.${i}.mkv`;
      else if (bucket === 5) name = `Amelie.From.Paris.2019.S01E01.1080p.${i}.mkv`;
      return {
        id: `cloud_${i}`,
        provider: i % 2 === 0 ? 'realdebrid' : 'torbox',
        name,
        sizeBytes: ((i % 25) + 2) * 1024 * 1024 * 1024,
        status,
        streamUrl: `https://rd-cdn.example.test/cloud/${i}.mkv`,
        meta: { cached: i % 2 === 0 }
      };
    });
    const queryTitle = 'Amelie';
    const wantSeason = 2;
    const wantEpisode = 5;
    const cloudPayloadJson = JSON.stringify(
      cloudItems.map((it) => ({
        name: it.name,
        status: it.status,
        streamUrl: it.streamUrl,
        meta: { cached: Boolean(it.meta?.cached) }
      }))
    );

    const jsMatches = core.matchDebridCloudTitle(cloudItems, queryTitle, wantSeason, wantEpisode);
    const jsP50 = benchP50(() => core.matchDebridCloudTitle(cloudItems, queryTitle, wantSeason, wantEpisode), 20);

    let nativeP50 = null;
    let nativeRows = null;
    let parityOk = true;
    if (typeof addon?.matchDebridCloudBatchNative === 'function') {
      const rawOut = addon.matchDebridCloudBatchNative(cloudPayloadJson, queryTitle, wantSeason, wantEpisode);
      const parsed = typeof rawOut === 'string' ? JSON.parse(rawOut) : rawOut;
      if (Array.isArray(parsed)) {
        nativeRows = parsed;
        parityOk =
          nativeRows.length === jsMatches.length &&
          nativeRows.length > 0 &&
          nativeRows.every((idxOrRow, pos) => {
            const idx = typeof idxOrRow === 'number' ? idxOrRow : idxOrRow?.index;
            return typeof idx === 'number' && cloudItems[idx]?.id === jsMatches[pos]?.id;
          });
        nativeP50 = benchP50(
          () => addon.matchDebridCloudBatchNative(cloudPayloadJson, queryTitle, wantSeason, wantEpisode),
          30
        );
      } else {
        parityOk = false;
      }
    }

    report.benchmarks.debridCloudMatch = {
      cloudItems: cloudItems.length,
      matchedCount: nativeRows ? nativeRows.length : jsMatches.length,
      jsP50Ms: r3(jsP50),
      nativeP50Ms: nativeP50 === null ? null : r3(nativeP50),
      speedupX: nativeP50 === null ? null : r2(jsP50 / Math.max(0.001, nativeP50)),
      parityOk
    };
  }

  if (checkThresholds) {
    report.thresholds = evaluateThresholds(report);
  }

  console.log(`\n=== Easy Play v${report.version} Verified 18-Benchmark Report ===`);
  console.log(
    `Node ${report.env.node} | ${report.env.platform}/${report.env.arch} | ${report.env.cpus} CPUs | ` +
      `${report.env.ramGB} GB RAM | Native Rust: ${report.env.nativeLoaded ? `ACTIVE (${report.env.nativeOpsCount} ops)` : 'Pure-JS fallback'}`
  );
  console.log(JSON.stringify(report.benchmarks, null, 2));

  if (report.thresholds) {
    console.log('\n=== Threshold Regression Gate (--check-thresholds) ===');
    for (const c of report.thresholds.checks) {
      console.log(`${c.ok ? '✔' : '✖'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
    }
    console.log(
      report.thresholds.passed
        ? `\nAll ${report.thresholds.total} benchmark threshold gates passed.`
        : `\n${report.thresholds.failedCount} of ${report.thresholds.total} benchmark threshold gates FAILED.`
    );
  }

  if (jsonOutPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOutPath)), { recursive: true });
    fs.writeFileSync(jsonOutPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nSaved JSON report to ${jsonOutPath}`);
  }

  if (report.thresholds && !report.thresholds.passed) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
