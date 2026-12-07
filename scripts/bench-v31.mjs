#!/usr/bin/env node
/**
 * Easy Play v3.2.0 Reproducible End-to-End Benchmark Suite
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
 *
 * Usage:
 *   npm run build && [npm run build:native]
 *   node scripts/bench-v31.mjs [--json out.json]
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

function naiveIptvFilter(channels, q, group, language, country, offset, limit) {
  const qTokens = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const gl = group.trim().toLowerCase();
  const ll = language.trim().toLowerCase();
  const cl = country.trim().toLowerCase();
  let total = 0;
  const out = [];
  for (let i = 0; i < channels.length; i++) {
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
  {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:4', '#EXT-X-MAP:URI="init.mp4"'];
    for (let i = 0; i < 2000; i++) {
      lines.push('#EXTINF:4.000,', `seg_${String(i).padStart(5, '0')}.ts?tok=abc${i % 7}`);
    }
    lines.push('#EXT-X-ENDLIST');
    const hlsText = lines.join('\n');
    const base = 'https://cdn.example.test/vod/stream/master.m3u8';

    const jsTimes = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      proxyMod.rewriteM3u8Js(hlsText, base, 'UA/1', 'https://ref.test/', 'https://ref.test', '', 'sid=1');
      jsTimes.push(performance.now() - t0);
    }
    jsTimes.sort((a, b) => a - b);

    const activeTimes = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      proxyMod.rewriteM3u8(hlsText, base, 'UA/1', 'https://ref.test/', 'https://ref.test', '', 'sid=1');
      activeTimes.push(performance.now() - t0);
    }
    activeTimes.sort((a, b) => a - b);

    const mpd = `<?xml version="1.0"?><MPD type="static"><Period><BaseURL>https://cdn.example.test/dash/</BaseURL>` +
      Array.from({ length: 12 }, (_, a) =>
        `<AdaptationSet id="${a}"><SegmentTemplate initialization="init_$RepresentationID$.mp4" media="seg_$RepresentationID$_$Number$.m4s" startNumber="1"/>` +
        Array.from({ length: 4 }, (_, r) => `<Representation id="v${a}_${r}" bandwidth="${(r + 1) * 1500000}"/>`).join('') +
        `</AdaptationSet>`
      ).join('') + `</Period></MPD>`;

    const mpdJsTimes = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      proxyMod.rewriteMpdJs(mpd, 'https://cdn.example.test/dash/manifest.mpd', 'UA', 'https://ref.test/');
      mpdJsTimes.push(performance.now() - t0);
    }
    mpdJsTimes.sort((a, b) => a - b);

    const mpdActiveTimes = [];
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      proxyMod.rewriteMpd(mpd, 'https://cdn.example.test/dash/manifest.mpd', 'UA', 'https://ref.test/');
      mpdActiveTimes.push(performance.now() - t0);
    }
    mpdActiveTimes.sort((a, b) => a - b);

    report.benchmarks.manifestRewrite = {
      hls2000SegJsP50Ms: r3(pct(jsTimes, 0.5)),
      hls2000SegActiveP50Ms: r3(pct(activeTimes, 0.5)),
      hlsSpeedupX: r2(pct(jsTimes, 0.5) / Math.max(0.001, pct(activeTimes, 0.5))),
      mpdJsP50Ms: r3(pct(mpdJsTimes, 0.5)),
      mpdActiveP50Ms: r3(pct(mpdActiveTimes, 0.5)),
      mpdSpeedupX: r2(pct(mpdJsTimes, 0.5) / Math.max(0.001, pct(mpdActiveTimes, 0.5)))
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

    const benchFn = (fn, iters = 10) => {
      const ts = [];
      for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        fn();
        ts.push(performance.now() - t0);
      }
      ts.sort((a, b) => a - b);
      return pct(ts, 0.5);
    };

    const srtJs = benchFn(() => core.srtToVtt(srtText), 10);
    const srtNative = addon?.srtToVttNative ? benchFn(() => addon.srtToVttNative(srtText), 15) : srtJs;
    const assJs = benchFn(() => core.assToVtt(assText), 10);
    const assNative = addon?.assToVttNative ? benchFn(() => addon.assToVttNative(assText), 15) : assJs;
    const vttJs = benchFn(() => subsyncMod.parseVttCues(vttText), 10);
    const vttNative = addon?.parseVttNative ? benchFn(() => addon.parseVttNative(vttText), 15) : vttJs;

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
  {
    const runIptvBench = ({ channelCount, playlistId, rustId, groups, langs, countries, queries, uhdMod = 17 }) => {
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

      const [q0, g0, l0, c0] = queries[0];
      const naiveFirst = naiveIptvFilter(channels, q0, g0, l0, c0, 0, 50);

      // Naive linear baseline (50 queries)
      const tNaive0 = performance.now();
      let naiveTotal = 0;
      for (let i = 0; i < 50; i++) {
        const [q, g, l, c] = queries[i % queries.length];
        naiveTotal += naiveIptvFilter(channels, q, g, l, c, 0, 50).total;
      }
      const naive50Ms = performance.now() - tNaive0;

      // Indexed JS + Rust Arena via IptvService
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

    // 100,000 channels with realistic global IPTV cardinality (19 canonical groups x 29 langs x 71 countries) & multi-facet inverted-index queries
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
    const perCh = 1000; // 500,000 programmes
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

  /* 7. Live Server: /api/home Brotli + ETag 304 & Parallel Byte-Range Proxy (128 MB) */
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-bench31-'));
    const BIG_SIZE = 128 * 1024 * 1024;
    const CHUNK_PATTERN = Buffer.allocUnsafe(1024 * 1024);
    for (let i = 0; i < CHUNK_PATTERN.length; i++) CHUNK_PATTERN[i] = (i * 17 + (i >> 9)) & 0xff;
    let originReqs = 0;

    const fixture = http.createServer((req, res) => {
      if (req.url === '/remux-128mb.mp4') {
        originReqs += 1;
        const range = req.headers.range;
        const m = range && /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(BIG_SIZE - 1, Number(m[2])) : Math.min(BIG_SIZE - 1, start + 2 * 1024 * 1024 - 1);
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
      // Warm /api/home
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

      // Parallel multi-connection byte-range ring cache (48x 2 MB seeks + concurrent coalescing)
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

      // Concurrent overlapping chunk fetch coalescing test (8 simultaneous clients requesting same uncached chunk)
      const coalOff = 100 * 1024 * 1024;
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
        proxyStats: perfJson.proxy
      };
    } finally {
      await handle.close();
      fixture.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /* 8. Cinema SubSync (estimateOffsetAdvanced) synthetic speech + boom noise + shift accuracy */
  {
    const SR = 8000;
    const durSec = 40;
    const pcm = Buffer.alloc(SR * durSec * 2);
    const cues = [];
    const trueShift = 2.35; // subtitles 2.35s late
    for (let i = 0; i < 12; i++) {
      const start = 3 + i * 2.8;
      const end = start + 1.4;
      cues.push({ start: start + trueShift, end: end + trueShift });
      const s0 = Math.floor(start * SR);
      const s1 = Math.floor(end * SR);
      for (let n = s0; n < s1 && n < SR * durSec; n++) {
        // Simulated vocal formants (450Hz + 1250Hz + 2100Hz)
        const t = n / SR;
        const v = (Math.sin(2 * Math.PI * 450 * t) * 0.5 + Math.sin(2 * Math.PI * 1250 * t) * 0.35 + Math.sin(2 * Math.PI * 2100 * t) * 0.15) * 14000;
        pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v))), n * 2);
      }
    }
    // Add loud 60Hz cinema explosion boom at t=1.0..2.2s (should be rejected by 3-biquad bandpass!)
    for (let n = SR; n < Math.floor(2.2 * SR); n++) {
      const v = Math.sin(2 * Math.PI * 60 * (n / SR)) * 28000;
      pcm.writeInt16LE(Math.round(v), n * 2);
    }
    const t0 = performance.now();
    const syncRes = subsyncMod.estimateOffsetAdvanced(pcm, cues, 10);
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
      // Warm up HTTP/undici stack once (excluded from timings)
      const warmupUrl = `http://127.0.0.1:${oPort}/warmup.mp4`;
      await rawHttp(`http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(warmupUrl)}`, {
        headers: { range: `bytes=0-${CHUNK0_SIZE - 1}` }
      });

      // Cold MP4 chunk-0 stream starts (no prewarm)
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

      // 0-RTT pre-warmed MP4 chunk-0 stream starts (prewarmStream() -> first 2 MB range response)
      const prewarmPopulateMs = [];
      const warmLatencies = [];
      let allWarmed = true;
      let warmBytesOk = true;
      let warmStartChunk0OriginReqs = 0;

      for (let i = 0; i < ITERS; i++) {
        const mediaUrl = `http://127.0.0.1:${oPort}/warm-${i}.mp4`;
        const proxyUrl = `http://127.0.0.1:${pPort}/api/proxy?url=${encodeURIComponent(mediaUrl)}`;
        const tp0 = performance.now();
        const ok = typeof proxy.prewarmStream === 'function' ? await proxy.prewarmStream(mediaUrl) : false;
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

  console.log(`\n=== Easy Play v${report.version} Verified Benchmark Report ===`);
  console.log(`Node ${report.env.node} | ${report.env.platform}/${report.env.arch} | ${report.env.cpus} CPUs | ${report.env.ramGB} GB RAM | Native Rust: ${report.env.nativeLoaded ? `ACTIVE (${report.env.nativeOpsCount} ops)` : 'Pure-JS fallback'}`);
  console.log(JSON.stringify(report.benchmarks, null, 2));

  if (jsonOutPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOutPath)), { recursive: true });
    fs.writeFileSync(jsonOutPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nSaved JSON report to ${jsonOutPath}`);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
