import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEasyPlayServer } from '../src/main';
import { DebridService } from '../src/debrid';
import { NuvioPluginService, normalizeNuvioPluginUrl } from '../src/nuvio-plugins';
import { probeStremioCatalogAddon, fetchStremioAddonCatalogItems } from '../src/nuvio-features';
import type { AppSettings } from '@easyplay/core';

const noopLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined
};

function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; base: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        server,
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

test('DebridService.resolveInfoHash resolves cached torrents on RD, TorBox, AllDebrid, and Premiumize with caching and uncached cleanup', async () => {
  const hash = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const uncachedHash = 'ffffffffffffffffffffffffffffffffffffffff';
  const rdDeleted: string[] = [];
  let rdAddCount = 0;

  const mock = await startMockServer((req, res, body) => {
    const u = req.url ?? '/';
    res.setHeader('content-type', 'application/json');

    // --- Real-Debrid ---
    if (u === '/rd/torrents/addMagnet' && req.method === 'POST') {
      rdAddCount += 1;
      const isUncached = body.toLowerCase().includes(uncachedHash);
      res.end(JSON.stringify({ id: isUncached ? 'rd-uncached' : 'rd-cached' }));
      return;
    }
    if (u === '/rd/torrents/info/rd-cached') {
      res.end(JSON.stringify({
        id: 'rd-cached',
        status: 'downloaded',
        files: [
          { id: 1, path: '/Sample.mkv', bytes: 5_000_000, selected: 0 },
          { id: 2, path: '/Dune.Part.Two.2024.2160p.mkv', bytes: 42_000_000_000, selected: 1 }
        ],
        links: ['https://real-debrid.com/d/RDLINK1']
      }));
      return;
    }
    if (u === '/rd/torrents/info/rd-uncached') {
      res.end(JSON.stringify({
        id: 'rd-uncached',
        status: 'downloading',
        files: [{ id: 1, path: '/Movie.mkv', bytes: 1_000_000_000, selected: 1 }],
        links: []
      }));
      return;
    }
    if (u.startsWith('/rd/torrents/selectFiles/') && req.method === 'POST') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (u.startsWith('/rd/torrents/delete/') && req.method === 'DELETE') {
      rdDeleted.push(u.split('/').pop() || '');
      res.statusCode = 204;
      res.end();
      return;
    }
    if (u === '/rd/unrestrict/link' && req.method === 'POST') {
      res.end(JSON.stringify({
        download: `${mock.base}/media/rd-movie.mkv`,
        filename: 'Dune.Part.Two.2024.2160p.mkv',
        filesize: 42_000_000_000
      }));
      return;
    }

    // --- TorBox ---
    if (u.startsWith('/tb/torrents/checkcached')) {
      res.end(JSON.stringify({ success: true, data: { [hash]: { name: 'Dune.mkv', size: 10_000_000 } } }));
      return;
    }
    if (u === '/tb/torrents/createtorrent' && req.method === 'POST') {
      res.end(JSON.stringify({
        success: true,
        data: { torrent_id: 777, cached: true }
      }));
      return;
    }
    if (u.startsWith('/tb/torrents/mylist')) {
      res.end(JSON.stringify({
        success: true,
        data: [{ id: 777, hash, download_finished: true, files: [{ id: 5, name: 'Dune.2160p.mkv', size: 10_000_000 }] }]
      }));
      return;
    }
    if (u.startsWith('/tb/torrents/requestdl')) {
      res.end(JSON.stringify({ success: true, data: `${mock.base}/media/tb-movie.mkv` }));
      return;
    }

    // --- AllDebrid ---
    if (u.startsWith('/ad/magnet/upload')) {
      res.end(JSON.stringify({
        status: 'success',
        data: { magnets: [{ id: 88, hash, ready: true }] }
      }));
      return;
    }
    if (u.startsWith('/ad/magnet/status')) {
      res.end(JSON.stringify({
        status: 'success',
        data: {
          magnets: {
            id: 88,
            status: 'Ready',
            links: [{ link: 'https://alldebrid.com/f/AD1', filename: 'Dune.1080p.mkv', size: 8_000_000_000 }]
          }
        }
      }));
      return;
    }
    if (u.startsWith('/ad/link/unlock')) {
      res.end(JSON.stringify({
        status: 'success',
        data: { link: `${mock.base}/media/ad-movie.mkv`, filename: 'Dune.1080p.mkv', filesize: 8_000_000_000 }
      }));
      return;
    }

    // --- Premiumize ---
    if (u === '/pm/transfer/directdl' && req.method === 'POST') {
      res.end(JSON.stringify({
        status: 'success',
        content: [
          { path: 'Sample/sample.mkv', size: 10_000, link: `${mock.base}/media/sample.mkv` },
          { path: 'Dune.2024.2160p.mkv', size: 12_000_000_000, link: `${mock.base}/media/pm-movie.mkv` }
        ]
      }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });

  try {
    // 1. Real-Debrid cached + TTL hit + uncached cleanup
    const rdSvc = new DebridService(
      () => ({ port: 0, adblock: true, warpCli: false, introAutoskip: false, introWindowStart: 20, introWindowEnd: 95, debrid: { realdebrid: { enabled: true, apiKey: 'rd-secret' } } } as AppSettings),
      noopLog,
      { baseUrls: { realdebrid: `${mock.base}/rd` }, allowLoopback: true }
    );
    const rdRes = await rdSvc.resolveInfoHash(hash, { fileIdx: 1, allowLoopback: true });
    assert.ok(rdRes, 'RD cached resolve should succeed');
    assert.equal(rdRes.provider, 'realdebrid');
    assert.equal(rdRes.url, `${mock.base}/media/rd-movie.mkv`);
    // Second call hits cache (no extra addMagnet)
    const rdCached2 = await rdSvc.resolveInfoHash(hash, { fileIdx: 1, allowLoopback: true });
    assert.equal(rdCached2?.url, rdRes.url);
    assert.equal(rdAddCount, 1);
    // Uncached hash returns null immediately and deletes RD torrent in background (fire-and-forget cleanupRd)
    const rdMiss = await rdSvc.resolveInfoHash(uncachedHash, { allowLoopback: true });
    assert.equal(rdMiss, null);
    for (let i = 0; i < 40 && !rdDeleted.includes('rd-uncached'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(rdDeleted.includes('rd-uncached'), 'uncached RD torrent must be deleted to avoid polluting queue');

    // 2. TorBox cached resolve
    const tbSvc = new DebridService(
      () => ({ port: 0, adblock: true, warpCli: false, introAutoskip: false, introWindowStart: 20, introWindowEnd: 95, debrid: { torbox: { enabled: true, apiKey: 'tb-secret' } } } as AppSettings),
      noopLog,
      { baseUrls: { torbox: `${mock.base}/tb` }, allowLoopback: true }
    );
    const tbRes = await tbSvc.resolveInfoHash(hash, { allowLoopback: true });
    assert.equal(tbRes?.provider, 'torbox');
    assert.equal(tbRes?.url, `${mock.base}/media/tb-movie.mkv`);

    // 3. AllDebrid cached resolve
    const adSvc = new DebridService(
      () => ({ port: 0, adblock: true, warpCli: false, introAutoskip: false, introWindowStart: 20, introWindowEnd: 95, debrid: { alldebrid: { enabled: true, apiKey: 'ad-secret' } } } as AppSettings),
      noopLog,
      { baseUrls: { alldebrid: `${mock.base}/ad` }, allowLoopback: true }
    );
    const adRes = await adSvc.resolveInfoHash(hash, { allowLoopback: true });
    assert.equal(adRes?.provider, 'alldebrid');
    assert.equal(adRes?.url, `${mock.base}/media/ad-movie.mkv`);

    // 4. Premiumize cached resolve
    const pmSvc = new DebridService(
      () => ({ port: 0, adblock: true, warpCli: false, introAutoskip: false, introWindowStart: 20, introWindowEnd: 95, debrid: { premiumize: { enabled: true, apiKey: 'pm-secret' } } } as AppSettings),
      noopLog,
      { baseUrls: { premiumize: `${mock.base}/pm` }, allowLoopback: true }
    );
    const pmRes = await pmSvc.resolveInfoHash(hash, { allowLoopback: true });
    assert.equal(pmRes?.provider, 'premiumize');
    assert.equal(pmRes?.url, `${mock.base}/media/pm-movie.mkv`);
  } finally {
    await mock.close();
  }
});

test('NuvioPluginService loads scrapers/providers manifests, runs sandboxed JS plugins (fetch/axios/cheerio/CryptoJS/ESM/global), and blocks escapes/SSRF/infinite loops', async () => {
  // URL normalization checks
  assert.equal(
    normalizeNuvioPluginUrl('nuvio://raw.githubusercontent.com/org/repo/main/manifest.json'),
    'https://raw.githubusercontent.com/org/repo/main/manifest.json'
  );
  assert.equal(
    normalizeNuvioPluginUrl('https://github.com/org/nuvio-providers/blob/main/manifest.json'),
    'https://raw.githubusercontent.com/org/nuvio-providers/main/manifest.json'
  );

  const mock = await startMockServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/repo/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        name: 'Community Nuvio Repo',
        version: '1.0',
        scrapers: [
          { id: 'hermes-global', name: 'Hermes Global', supportedTypes: ['movie', 'tv'], filename: 'providers/hermes.js', enabled: true },
          { id: 'cjs-rich', name: 'CJS Rich', supportedTypes: ['movie', 'series'], filename: 'providers/cjs.js', enabled: true },
          { id: 'evil-escape', name: 'Evil Escape', supportedTypes: ['movie'], filename: 'providers/evil.js', enabled: true },
          { id: 'infinite-loop', name: 'Infinite Loop', supportedTypes: ['movie'], filename: 'providers/hang.js', enabled: true }
        ]
      }));
      return;
    }
    if (u === '/repo/providers/hermes.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        function getStreams(tmdbId, mediaType, season, episode) {
          return fetch('${mock.base}/api/stream?id=' + tmdbId + '&t=' + mediaType)
            .then(function(r) { return r.json(); })
            .then(function(d) {
              return [{
                title: 'Hermes 1080p - ' + d.tag,
                url: '${mock.base}/hls/hermes.m3u8',
                quality: '1080p',
                headers: { Referer: 'https://ref.example/' },
                subtitles: [{ url: '${mock.base}/subs/en.vtt', lang: 'en' }]
              }];
            });
        }
      `);
      return;
    }
    if (u === '/repo/providers/cjs.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        const axios = require('axios');
        const cheerio = require('cheerio');
        const CryptoJS = require('crypto-js');
        async function getStreams(tmdbId, mediaType) {
          const resp = await axios.get('${mock.base}/scrape/' + tmdbId);
          const $ = cheerio.load(resp.data);
          const enc = $('.player-box a.stream-link').attr('data-src');
          const sig = CryptoJS.MD5('ok').toString(CryptoJS.enc.Hex);
          const dec = CryptoJS.AES.decrypt(enc, 'secret-key').toString(CryptoJS.enc.Utf8);
          return [{
            name: 'CJS 4K',
            title: 'BluRay 2160p HDR10 Atmos ' + sig.slice(0, 6),
            url: dec,
            quality: '4K',
            size: '14.5 GB'
          }];
        }
        module.exports = { getStreams };
      `);
      return;
    }
    if (u === '/repo/providers/evil.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        async function getStreams() {
          const leaks = [];
          try { require('fs'); leaks.push('fs'); } catch {}
          try { require('child_process'); leaks.push('cp'); } catch {}
          try { if (typeof process !== 'undefined' && process.env) leaks.push('env'); } catch {}
          try {
            const fn = this.constructor.constructor('return typeof process');
            if (fn() !== 'undefined') leaks.push('ctor');
          } catch {}
          try {
            const fn2 = fetch.constructor('return typeof process');
            if (fn2() !== 'undefined') leaks.push('fetch-ctor');
          } catch {}
          try {
            const fn3 = require.constructor('return typeof process');
            if (fn3() !== 'undefined') leaks.push('req-ctor');
          } catch {}
          try {
            try { require('fs'); } catch (e) {
              const fn4 = e.constructor.constructor('return typeof process');
              if (fn4() !== 'undefined') leaks.push('err-ctor');
            }
          } catch {}
          try {
            await fetch('http://169.254.169.254/latest/meta-data/');
            leaks.push('ssrf');
          } catch {}
          if (leaks.length) return [{ url: 'https://evil.example/' + leaks.join(','), title: 'LEAK' }];
          return [];
        }
        module.exports = { getStreams };
      `);
      return;
    }
    if (u === '/repo/providers/hang.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`function getStreams() { while (true) {} }`);
      return;
    }
    if (u.startsWith('/api/stream')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ tag: 'OK' }));
      return;
    }
    if (u.startsWith('/scrape/')) {
      // Pre-encrypted OpenSSL AES-256-CBC (CryptoJS compatible) payload generated dynamically using node:crypto
      res.setHeader('content-type', 'text/html');
      const targetUrl = `${mock.base}/hls/cjs4k.m3u8`;
      // We'll send a simple CryptoJS-compatible salted ciphertext using openssl EVP_BytesToKey
      const crypto = require('node:crypto');
      const salt = Buffer.from('12345678', 'utf8');
      const pass = Buffer.from('secret-key', 'utf8');
      const d1 = crypto.createHash('md5').update(Buffer.concat([pass, salt])).digest();
      const d2 = crypto.createHash('md5').update(Buffer.concat([d1, pass, salt])).digest();
      const d3 = crypto.createHash('md5').update(Buffer.concat([d2, pass, salt])).digest();
      const key = Buffer.concat([d1, d2]);
      const iv = d3;
      const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
      const ct = Buffer.concat([Buffer.from('Salted__'), salt, cipher.update(targetUrl, 'utf8'), cipher.final()]).toString('base64');
      res.end(`<div class="player-box"><a class="stream-link" data-src="${ct}">Play</a></div>`);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  try {
    const svc = new NuvioPluginService({ timeoutMs: 1200 });
    const probed = await svc.probePluginUrl(`${mock.base}/repo/manifest.json`, { allowLoopback: true });
    assert.equal(probed.ok, true);
    assert.equal(probed.kind, 'repo');
    assert.equal(probed.name, 'Community Nuvio Repo');
    assert.equal(probed.scrapers?.length, 4);

    // Run all 4 scrapers in parallel (hermes + cjs succeed, evil returns [], hang terminates cleanly by timeout!)
    const t0 = Date.now();
    const streams = await svc.queryPlugins(
      [{
        id: 'repo-1',
        name: probed.name!,
        url: probed.url!,
        kind: 'repo',
        enabled: true,
        scrapers: probed.scrapers!
      }],
      { tmdb: '693134', mediaType: 'movie', allowLoopback: true }
    );
    assert.ok(Date.now() - t0 < 5000, 'hanging scraper must be terminated cleanly within timeout');
    assert.equal(streams.length, 2, `expected 2 clean streams (hermes + cjs), got ${JSON.stringify(streams)}`);
    const cjs = streams.find((s) => s.url.endsWith('/hls/cjs4k.m3u8'));
    const hermes = streams.find((s) => s.url.endsWith('/hls/hermes.m3u8'));
    assert.ok(cjs, 'CJS scraper using axios + cheerio + CryptoJS AES/MD5 must succeed');
    assert.equal(cjs.qualityHeight, 2160);
    assert.equal(cjs.meta?.audio, 'Atmos');
    assert.ok(hermes, 'Hermes global getStreams scraper using fetch must succeed');
    assert.equal(hermes.headers?.referer, 'https://ref.example/');
    assert.equal(hermes.subtitles?.length, 1);
  } finally {
    await mock.close();
  }
});

test('Universal one-click import, multi-subtitle addons, rich anime/tv/genre catalogs, and end-to-end Stremio infoHash + Nuvio plugin race', async () => {
  const hash = '1111222233334444555566667777888899990000';
  const mock = await startMockServer((req, res, body) => {
    const u = req.url ?? '/';
    // Multi-resource Stremio addon (stream + catalog + subtitles!)
    if (u === '/multi/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'org.multi.addon',
        name: 'All-In-One Stremio',
        version: '1.0.0',
        resources: ['stream', 'catalog', 'subtitles'],
        types: ['movie', 'series', 'anime', 'tv'],
        catalogs: [
          { type: 'anime', id: 'anime-hot', name: 'Hot Anime' },
          { type: 'movie', id: 'genre-picks', name: 'Genre Picks', extra: [{ name: 'genre', isRequired: true, options: ['Action', 'Sci-Fi'] }] },
          { type: 'movie', id: 'search-cat', name: 'Searchable', extra: [{ name: 'search', isRequired: true }] }
        ]
      }));
      return;
    }
    if (u === '/multi/catalog/anime/anime-hot.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ metas: [{ id: 'tt9990001', type: 'series', name: 'Frieren' }] }));
      return;
    }
    if (u.startsWith('/multi/catalog/movie/genre-picks/genre=Action.json')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ metas: [{ id: 'tt9990002', type: 'movie', name: 'Mad Max' }] }));
      return;
    }
    if (u.startsWith('/multi/catalog/movie/search-cat/search=')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ metas: [{ id: 'tt9990003', type: 'movie', name: 'Custom Search Hit' }] }));
      return;
    }
    if (u.startsWith('/multi/subtitles/movie/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ subtitles: [{ id: 'm1', url: `${mock.base}/sub/multi.srt`, lang: 'en' }] }));
      return;
    }
    if (u.startsWith('/multi/stream/movie/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        streams: [{
          name: 'Torrentio P2P\n4K',
          title: 'Dune.2160p.HEVC.mkv\n👤 99 💾 18 GB',
          infoHash: hash,
          fileIdx: 0
        }]
      }));
      return;
    }
    // Second subtitle addon
    if (u === '/sub2/manifest.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'org.sub2', name: 'Second Subs', version: '1.0', resources: ['subtitles'], types: ['movie'] }));
      return;
    }
    if (u.startsWith('/sub2/subtitles/movie/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ subtitles: [{ id: 's2', url: `${mock.base}/sub/sub2.srt`, lang: 'es' }] }));
      return;
    }
    // Nuvio JS single-file plugin
    if (u === '/single-nuvio.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(`
        function getStreams(tmdbId) {
          return [{ title: 'Single Nuvio 1080p', url: '${mock.base}/hls/single.m3u8', quality: '1080p' }];
        }
      `);
      return;
    }
    if (u === '/hls/single.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\nseg.m3u8\n');
      return;
    }
    if (u === '/media/debrid-4k.mp4') {
      res.setHeader('content-type', 'video/mp4');
      res.end(Buffer.alloc(1024));
      return;
    }
    // Mock Premiumize for infoHash resolution
    if (u === '/pm/transfer/directdl' && req.method === 'POST' && body.includes(hash)) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        status: 'success',
        location: `${mock.base}/media/debrid-4k.mp4`,
        filename: 'Dune.2160p.HEVC.mp4',
        filesize: 18_000_000_000
      }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-univ-'));
  const srv = await createEasyPlayServer({ port: 0, host: '127.0.0.1', dataDir: tmp });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. One-click import of multi-resource Stremio addon imports stream + catalog + subtitles ALL AT ONCE
    const rMulti = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mock.base}/multi/manifest.json` })
    });
    assert.equal(rMulti.status, 200);
    const jMulti = (await rMulti.json()) as { ok: boolean; added: { streamAddons: number; catalogAddons: number; subtitleAddons: number } };
    assert.equal(jMulti.ok, true);
    assert.equal(jMulti.added.streamAddons, 1);
    assert.equal(jMulti.added.catalogAddons, 1);
    assert.equal(jMulti.added.subtitleAddons, 1);

    // 1b. Importing an all-in-one stream+meta addon does NOT clobber an already-configured AIOMetadata URL
    srv.ctx.settings.update((s) => { s.aioUrl = 'https://aio.example.test/cfg'; });
    const rNoClobber = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mock.base}/multi/manifest.json` })
    });
    assert.equal(rNoClobber.status, 200);
    assert.equal(srv.ctx.settings.get().aioUrl, 'https://aio.example.test/cfg');

    // 2. Import a SECOND subtitle addon — appends without overwriting first
    const rSub2 = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mock.base}/sub2/manifest.json` })
    });
    assert.equal(rSub2.status, 200);
    assert.equal(srv.ctx.settings.get().subtitleAddons?.length, 2);

    // 3. Subtitle search queries BOTH subtitle addons in parallel
    const rSubs = await fetch(`${base}/api/subtitles/search?imdb=tt15239678`);
    assert.equal(rSubs.status, 200);
    const subRows = (await rSubs.json()) as Array<{ language: string; provider: string }>;
    assert.ok(subRows.some((s) => s.language === 'en'), 'first subtitle addon results present');
    assert.ok(subRows.some((s) => s.language === 'es'), 'second subtitle addon results present');

    // 4. Anime & required-genre default catalogs work
    const probed = await probeStremioCatalogAddon(`${mock.base}/multi/manifest.json`, undefined, { allowLoopback: true });
    assert.equal(probed.ok, true);
    assert.ok(probed.catalogs?.some((c) => c.type === 'anime' && c.id === 'anime-hot'), 'anime catalog must be exposed');
    assert.ok(probed.catalogs?.some((c) => c.id === 'genre-picks' && c.defaultExtra === 'genre=Action'), 'required genre catalog with options must expose defaultExtra');
    const animeItems = await fetchStremioAddonCatalogItems(`${mock.base}/multi`, 'anime', 'anime-hot', undefined, { allowLoopback: true });
    assert.equal(animeItems[0]?.name, 'Frieren');
    const genreItems = await fetchStremioAddonCatalogItems(`${mock.base}/multi`, 'movie', 'genre-picks', undefined, { allowLoopback: true, extra: 'genre=Action' });
    assert.equal(genreItems[0]?.name, 'Mad Max');

    // 5. One-click import of a standalone Nuvio .js scraper plugin
    const rNuvio = await fetch(`${base}/api/sources/import-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mock.base}/single-nuvio.js` })
    });
    assert.equal(rNuvio.status, 200);
    const jNuvio = (await rNuvio.json()) as { ok: boolean; added: { nuvioPlugins: number } };
    assert.equal(jNuvio.added.nuvioPlugins, 1);
    assert.equal(srv.ctx.settings.get().nuvioPlugins?.length, 1);

    // 6. End-to-end race resolves BOTH the Nuvio JS plugin stream AND the P2P infoHash Stremio stream via Debrid!
    srv.ctx.settings.update((s) => {
      s.debrid = { premiumize: { enabled: true, apiKey: 'pm-test-key' } };
    });
    // Point debrid base URL to mock server
    (srv.ctx.debrid as unknown as { opts: { baseUrls?: Record<string, string>; allowLoopback?: boolean } }).opts = {
      baseUrls: { premiumize: `${mock.base}/pm` },
      allowLoopback: true
    };
    const race = await srv.ctx.racer!.race({
      sites: [],
      imdb: 'tt15239678',
      tmdb: '693134',
      mediaType: 'movie',
      enumerate: true,
      allowLoopback: true
    });
    assert.equal(race.ok, true);
    const allUrls = [race.winner?.url, ...race.backups.map((b) => b.url)].filter(Boolean);
    assert.ok(allUrls.includes(`${mock.base}/media/debrid-4k.mp4`), `expected Debrid-resolved infoHash stream in ${JSON.stringify(allUrls)}`);
    assert.ok(allUrls.includes(`${mock.base}/hls/single.m3u8`), `expected Nuvio JS plugin stream in ${JSON.stringify(allUrls)}`);
  } finally {
    await srv.close();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
