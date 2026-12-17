/**
 * Deterministic local HTTP fixture server for Autonomous End-User Agent QA.
 *
 * Supplies valid H.264 MP4/HLS streams, multi-resource Stremio addons,
 * VTT subtitles, SVG posters & cast portraits, M3U/XMLTV IPTV fixtures,
 * and intentional error endpoints (/bad-500, /invalid-json) so agents can test
 * real playback, Watch Party, error feedback, and offline recovery in CI with
 * zero dependency on third-party video CDNs.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

function makeMediaFixtures(dir) {
  const mp4 = path.join(dir, 'feature.mp4');
  const hlsM3u8 = path.join(dir, 'live.m3u8');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=duration=6:size=480x270:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
        mp4
      ],
      { timeout: 25000 }
    );
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-i', mp4,
        '-c', 'copy',
        '-f', 'hls', '-hls_time', '3', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(dir, 'live%d.ts'),
        hlsM3u8
      ],
      { timeout: 25000 }
    );
    const segs = {};
    for (const f of fs.readdirSync(dir)) {
      if (/^live\d+\.ts$/.test(f)) segs[f] = fs.readFileSync(path.join(dir, f));
    }
    return {
      mp4: fs.readFileSync(mp4),
      m3u8: fs.readFileSync(hlsM3u8, 'utf8'),
      segs
    };
  } catch {
    return {
      mp4: Buffer.alloc(4096),
      m3u8: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3.0,\nlive0.ts\n#EXT-X-ENDLIST\n',
      segs: { 'live0.ts': Buffer.alloc(1880) }
    };
  }
}

export async function startFixtureServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-agent-fixture-'));
  const media = makeMediaFixtures(tmpDir);
  let baseUrl = '';

  const posterSvg = (title = 'The Matrix', accent = '#FF3B5C') =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480" viewBox="0 0 320 480">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#141826"/><stop offset="100%" stop-color="${accent}"/></linearGradient></defs>` +
    `<rect width="320" height="480" fill="url(#g)"/>` +
    `<text x="160" y="245" fill="#fff" font-family="sans-serif" font-size="24" font-weight="700" text-anchor="middle">${title.replace(/[<>&]/g, '')}</text></svg>`;

  const portraitSvg = (name = 'Actor') =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180">` +
    `<rect width="180" height="180" rx="90" fill="#232036"/>` +
    `<circle cx="90" cy="68" r="32" fill="#ff3b5c" fill-opacity="0.78"/>` +
    `<path d="M36 164c6-30 28-46 54-46s48 16 54 46z" fill="#8b5cf6" fill-opacity="0.78"/>` +
    `<text x="90" y="168" fill="#ffffff" font-family="sans-serif" font-size="13" text-anchor="middle">${name.slice(0, 14).replace(/[<>&]/g, '')}</text></svg>`;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    const u = rawUrl.split('?')[0];
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (u === '/bad-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Intentional fixture upstream failure' }));
      return;
    }
    if (u === '/invalid-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{not-valid-json');
      return;
    }

    if (u === '/poster.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(posterSvg('The Matrix'));
      return;
    }
    if (u.startsWith('/cast/')) {
      const personName = decodeURIComponent(u.slice('/cast/'.length).replace(/\.svg$/, '')) || 'Cast';
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(portraitSvg(personName));
      return;
    }

    // Stremio direct + catalog + meta + subtitle addon
    if (u === '/direct/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'org.easyplay.agentqa.direct',
        version: '1.0.0',
        name: 'AgentQA Cinema Addon',
        resources: ['catalog', 'meta', 'stream', 'subtitles'],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [
          { type: 'movie', id: 'agentqa-movies', name: 'AgentQA Movies', extra: [{ name: 'search' }] }
        ]
      }));
      return;
    }

    if (u.startsWith('/direct/catalog/movie/agentqa-movies')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        metas: [
          { id: 'tt0133093', type: 'movie', name: 'The Matrix', year: '1999', poster: `${baseUrl}/poster.svg`, imdbRating: '8.7' },
          { id: 'tt0234215', type: 'movie', name: 'The Matrix Reloaded', year: '2003', poster: `${baseUrl}/poster.svg`, imdbRating: '7.2' }
        ]
      }));
      return;
    }

    if (u === '/direct/meta/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        meta: {
          id: 'tt0133093',
          type: 'movie',
          name: 'The Matrix',
          year: '1999',
          poster: `${baseUrl}/poster.svg`,
          background: `${baseUrl}/poster.svg`,
          description: 'A hacker learns from mysterious rebels about the true nature of his reality.',
          imdbRating: '8.7',
          runtime: '136 min',
          genres: ['Action', 'Sci-Fi'],
          cast: ['Keanu Reeves', 'Laurence Fishburne', 'Carrie-Anne Moss'],
          app_extras: {
            cast: [
              { name: 'Keanu Reeves', character: 'Neo', photo: `${baseUrl}/cast/Keanu%20Reeves.svg` },
              { name: 'Laurence Fishburne', character: 'Morpheus', photo: `${baseUrl}/cast/Laurence%20Fishburne.svg` },
              { name: 'Carrie-Anne Moss', character: 'Trinity', photo: `${baseUrl}/cast/Carrie-Anne%20Moss.svg` }
            ]
          }
        }
      }));
      return;
    }

    if (u.startsWith('/direct/stream/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streams: [
          { name: 'AgentQA 1080p\nMP4', title: 'Deterministic AgentQA 1080p MP4', url: 'https://mjyoke1111.github.io/EasyPlay/assets/demos/demo-web-pwa.mp4' },
          { name: 'AgentQA HLS\n720p', title: 'Deterministic AgentQA 720p HLS', url: `${baseUrl}/media/live.m3u8` }
        ]
      }));
      return;
    }

    if (u.startsWith('/direct/subtitles/movie/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        subtitles: [
          { id: 'en-qa', url: `${baseUrl}/subs/en.vtt`, lang: 'eng' },
          { id: 'ar-qa', url: `${baseUrl}/subs/ar.vtt`, lang: 'ara' }
        ]
      }));
      return;
    }

    if (u === '/bundle.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        streamAddons: [`${baseUrl}/direct/manifest.json`],
        catalogAddons: [{ url: `${baseUrl}/direct/manifest.json`, name: 'AgentQA Catalog' }],
        subtitleAddons: [`${baseUrl}/direct/manifest.json`]
      }));
      return;
    }

    if (u === '/subs/en.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8' });
      res.end('WEBVTT\n\n00:00:00.200 --> 00:00:05.000\nWelcome to the AgentQA Cinema test.\n');
      return;
    }
    if (u === '/subs/ar.vtt') {
      res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8' });
      res.end('WEBVTT\n\n00:00:00.200 --> 00:00:05.000\nمرحبًا بكم في اختبار العرض التجريبي\n');
      return;
    }

    if (u === '/media/live.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(media.m3u8);
      return;
    }
    if (u.startsWith('/media/live') && u.endsWith('.ts')) {
      const key = u.slice('/media/'.length);
      const buf = media.segs[key] || Object.values(media.segs)[0] || Buffer.alloc(1880);
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(buf.length) });
      res.end(buf);
      return;
    }
    if (u === '/media/feature.mp4') {
      const buf = media.mp4;
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
          const chunk = buf.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${buf.length}`,
            'content-length': String(chunk.length)
          });
          res.end(chunk);
          return;
        }
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': String(buf.length) });
      res.end(buf);
      return;
    }

    if (u === '/iptv/playlist.m3u') {
      res.writeHead(200, { 'content-type': 'application/x-mpegurl; charset=utf-8' });
      res.end(
        `#EXTM3U url-tvg="${baseUrl}/iptv/epg.xml"\n` +
        `#EXTINF:-1 tvg-id="qa.one" tvg-logo="${baseUrl}/poster.svg" group-title="Cinema",AgentQA Cinema HD\n` +
        `${baseUrl}/media/live.m3u8\n` +
        `#EXTINF:-1 tvg-id="qa.two" group-title="News",AgentQA World 24\n` +
        `${baseUrl}/media/feature.mp4\n`
      );
      return;
    }
    if (u === '/iptv/epg.xml') {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const fmt = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00 +0000`;
      const end = new Date(now.getTime() + 3600_000);
      res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><tv>` +
        `<channel id="qa.one"><display-name>AgentQA Cinema HD</display-name></channel>` +
        `<programme start="${fmt(now)}" stop="${fmt(end)}" channel="qa.one"><title lang="en">Late Night Feature</title></programme>` +
        `</tv>`
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}
