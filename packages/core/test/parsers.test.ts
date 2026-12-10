import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseM3U,
  parseHlsMaster,
  pickBestHlsVariant,
  parseXmltv,
  srtToVtt,
  assToVtt,
  subtitleToVtt,
  convertSubtitleTextToVtt,
  localMediaStreamType,
  detectStreamType,
  hostOf,
  cleanHost,
  cleanAioUrl,
  streamKey,
  mergeIptvCategory,
  mergeIptvCategories,
  sortIptvCategories
} from '../src/index.js';
import { siteStem } from '../src/library.js';
import { rankDeeplinks } from '../src/catalog.js';
import {
  unpackDeanEdwards,
  extractMediaUrlsFromHtml,
  extractIframeUrlsFromHtml,
  isChallengeHtml,
  parseStremioStreamList,
  countStremioTorrentOnlyStreams,
  parseStreamMetaTags,
  parseStreamMeta
} from '../src/extract.js';
import {
  BUNDLED_FALLBACK_DEEPLINKS,
  BUNDLED_FALLBACK_INDEX,
  BRAND_BASE_MIRRORS,
  COLLECTION_MIRRORS,
  DEEPLINK_MIRRORS,
  INDEX_MIRRORS
} from '../src/fallback-feeds.js';

const M3U_SAMPLE = `#EXTM3U
#EXTINF:-1 tvg-id="ch1" tvg-logo="http://l/1.png" group-title="News",Channel One
http://stream.example.com/one.m3u8
#EXTINF:-1 tvg-id="ch2" group-title="Sports",Channel Two
#EXTVLCOPT:http-user-agent=MyUA/1.0
#EXTVLCOPT:http-referrer=http://site.example/
http://stream.example.com/two.ts
`;

test('parseM3U extracts attributes and EXTVLCOPT headers', () => {
  const entries = parseM3U(M3U_SAMPLE);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, 'Channel One');
  assert.equal(entries[0].group, 'News');
  assert.equal(entries[0].logo, 'http://l/1.png');
  assert.equal(entries[0].epgId, 'ch1');
  assert.equal(entries[1].userAgent, 'MyUA/1.0');
  assert.equal(entries[1].referrer, 'http://site.example/');
  assert.equal(entries[1].url, 'http://stream.example.com/two.ts');
});

test('parseM3U splits the title on the first comma outside quotes', () => {
  // iptv-org playlists carry commas inside quoted attributes; splitting on the
  // first comma in the line swallowed the whole attribute list into the name
  const line = `#EXTM3U
#EXTINF:-1 tvg-name="BBC, World" group-title="News",BBC World News
http://stream.example.com/bbc.m3u8
`;
  const [entry] = parseM3U(line);
  assert.equal(entry.name, 'BBC World News');
  assert.equal(entry.group, 'News');
  assert.equal(entry.epgName, 'BBC, World');

  // a comma in the *title* is still the title's, not a second split
  const [titled] = parseM3U('#EXTM3U\n#EXTINF:-1 group-title="News",News, Live 24/7\nhttp://a/x.m3u8\n');
  assert.equal(titled.name, 'News, Live 24/7');
  assert.equal(titled.group, 'News');
});

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=640x360,CODECS="avc1.64001f"
360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4128000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080.m3u8
`;

test('parseHlsMaster finds variants and best variant wins', () => {
  const vars = parseHlsMaster(MASTER, 'https://v.example/master.m3u8');
  assert.equal(vars.length, 2);
  assert.equal(vars[1].resolution, '1920x1080');
  assert.equal(vars[1].codecs, 'avc1.640028,mp4a.40.2');
  assert.ok(vars[1].url.endsWith('1080.m3u8'));
  const best = pickBestHlsVariant(vars);
  assert.equal(best?.bandwidth, 4128000);
});

const XMLTV = `<tv>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="news.tv">
<title><![CDATA[Midday News]]></title><desc>World headlines</desc>
</programme>
</tv>`;

test('parseXmltv reads programmes with timezone offset', () => {
  const progs = parseXmltv(XMLTV);
  assert.equal(progs.length, 1);
  assert.equal(progs[0].channelId, 'news.tv');
  assert.equal(progs[0].title, 'Midday News');
  assert.equal(progs[0].start, '2024-01-01T12:00:00.000Z');
  assert.equal(progs[0].stop, '2024-01-01T13:00:00.000Z');
});

test('parseXmltv does not depend on attribute order', () => {
  // real guides emit `channel` first, or put clumpidx between stop and channel;
  // the old regex only matched start, stop, channel in that exact order
  const channelFirst = `<tv>
<programme channel="news.tv" start="20240101120000 +0000" stop="20240101130000 +0000">
<title>News</title>
</programme>
</tv>`;
  const between = `<tv>
<programme start="20240101120000 +0000" clumpidx="0/1" channel="news.tv" stop="20240101130000 +0000">
<title>News</title>
</programme>
</tv>`;
  for (const doc of [channelFirst, between]) {
    const progs = parseXmltv(doc);
    assert.equal(progs.length, 1, doc.slice(0, 40));
    assert.equal(progs[0].channelId, 'news.tv');
    assert.equal(progs[0].start, '2024-01-01T12:00:00.000Z');
    assert.equal(progs[0].stop, '2024-01-01T13:00:00.000Z');
  }
});

test('parseXmltv survives a programme with no stop time', () => {
  const doc = `<tv><programme start="20240101120000 +0000" channel="news.tv"><title>News</title></programme></tv>`;
  const progs = parseXmltv(doc);
  assert.equal(progs.length, 1);
  assert.equal(progs[0].stop, '2024-01-01T13:00:00.000Z');
});

test('srtToVtt converts timestamps', () => {
  const srt = '1\n00:00:01,000 --> 00:00:03,500\nHello there\n';
  const vtt = srtToVtt(srt);
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:01.000 --> 00:00:03.500'));
});

test('srtToVtt keeps dialogue that is only a number', () => {
  // stripping every bare-integer line ate real cues ("42", a year, a countdown)
  const srt = '1\n00:00:01,000 --> 00:00:02,000\n42\n\n2\n00:00:03,000 --> 00:00:04,000\n1999\n';
  const vtt = srtToVtt(srt);
  assert.ok(vtt.includes('42'), vtt);
  assert.ok(vtt.includes('1999'), vtt);
  // and the sequence numbers (the bare integers that sat above a timing line) are gone
  const lines = vtt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const bare = /^\s*\d+\s*$/.test(lines[i]);
    if (bare) assert.ok(!/-->/.test(lines[i + 1] ?? ''), `sequence number kept above a cue:\n${vtt}`);
  }
});

test('assToVtt keeps timing and text, drops styling', () => {
  const ass = `[Script Info]
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.50,0:00:03.25,Default,,0,0,0,,{\\i1}Hello,{\\i0} world
Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,Two\\Nlines
`;
  const vtt = assToVtt(ass);
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:01.500 --> 00:00:03.250'));
  assert.ok(vtt.includes('Hello, world'));
  assert.ok(vtt.includes('Two\nlines'));
  assert.ok(!vtt.includes('{\\i1}'));
});

test('subtitleToVtt detects the format', () => {
  assert.ok(subtitleToVtt('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi').startsWith('WEBVTT'));
  assert.ok(subtitleToVtt('[Script Info]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi').includes('Hi'));
  assert.ok(subtitleToVtt('1\n00:00:01,000 --> 00:00:02,000\nHi').includes('00:00:01.000'));
});

test('detectStreamType', () => {
  assert.equal(detectStreamType('https://x/y/master.m3u8?tok=1'), 'hls');
  assert.equal(detectStreamType('https://x/y/manifest.mpd'), 'dash');
  assert.equal(detectStreamType('https://x/y/video.mp4'), 'mp4');
  assert.equal(detectStreamType('https://x/page.html'), 'unknown');
});

test('streamKey is stable', () => {
  assert.equal(streamKey('https://site.com/v/1.m3u8?t=2', 'site.com'), 'site.com/v/1.m3u8');
});

test('mergeIptvCategories and sortIptvCategories fold synonymous groups into canonical order', () => {
  assert.equal(mergeIptvCategory('Animation'), 'Kids');
  assert.equal(mergeIptvCategory('Family'), 'Kids');
  assert.equal(mergeIptvCategory('General'), 'Entertainment');
  assert.equal(mergeIptvCategory('Comedy'), 'Entertainment');
  assert.equal(mergeIptvCategory('Weather'), 'News');
  assert.equal(mergeIptvCategory('Science'), 'Documentary');
  assert.equal(mergeIptvCategory('Cooking'), 'Lifestyle');
  assert.equal(mergeIptvCategories('Animation; Family; Sports; Undefined'), 'Kids; Sports; Other');
  assert.deepEqual(
    sortIptvCategories(['Other', 'Zebra', 'Sports', 'Kids', 'Movies']),
    ['Movies', 'Kids', 'Sports', 'Zebra', 'Other']
  );
  assert.equal(siteStem('https://www.WatchFast.to/movie/123'), 'watchfast');
});

test('parseM3U accepts single-r #EXTVLCOPT:http-referer=', () => {
  const entries = parseM3U('#EXTM3U\n#EXTINF:-1,Ref Channel\n#EXTVLCOPT:http-referer=https://ref.example/\nhttps://cdn.example/live.m3u8\n');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].referrer, 'https://ref.example/');
});

test('hostOf and cleanHost normalize URLs and bare hosts safely', () => {
  assert.equal(hostOf('https://WWW.Example.com:8443/path'), 'www.example.com');
  assert.equal(hostOf('not a url', 'fallback'), 'fallback');
  assert.equal(cleanHost('https://www.Example.COM/watch'), 'example.com');
  assert.equal(cleanHost('WWW.Site.org'), 'site.org');
  assert.equal(cleanHost(''), '');
});

test('core deep extractor unpacks Dean Edwards JS, URL-encoded links, atob, srcdoc, and player iframes', () => {
  const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c]);return p}('0 1="2://3.4/5/6.7";',8,8,'var|src|https|cdn|packed|v|master|m3u8'.split('|'),0,{}))`;
  const unpacked = unpackDeanEdwards(packed);
  assert.ok(unpacked.includes('https://cdn.packed/v/master.m3u8'), unpacked);

  const encUrl = encodeURIComponent('https://cdn.enc.test/stream/hd.m3u8?tok=abc');
  const b64 = Buffer.from('https://cdn.b64.test/live/index.m3u8', 'utf8').toString('base64');
  const html = `
    <script>${packed}</script>
    <script>var u="${encUrl}"; var s=atob("${b64}");</script>
    <iframe src="https://embed.player.test/e/42"></iframe>
    <iframe src="https://www.googletagmanager.com/ns.html"></iframe>
    <iframe srcdoc="&lt;video src=&quot;https://cdn.srcdoc.test/clip.mp4&quot;&gt;&lt;/video&gt;"></iframe>
  `;
  const media = extractMediaUrlsFromHtml(html, 'https://origin.test/watch/1');
  assert.ok(media.includes('https://cdn.packed/v/master.m3u8'));
  assert.ok(media.includes('https://cdn.enc.test/stream/hd.m3u8?tok=abc'));
  assert.ok(media.includes('https://cdn.b64.test/live/index.m3u8'));
  assert.ok(media.includes('https://cdn.srcdoc.test/clip.mp4'));

  const iframes = extractIframeUrlsFromHtml(html, 'https://origin.test/watch/1', { adblock: true });
  assert.deepEqual(iframes, ['https://embed.player.test/e/42']);
  assert.equal(isChallengeHtml('<html><head><title>Just a moment...</title></head><body></body></html>'), true);
  assert.equal(isChallengeHtml(html), false);
});

test('parseStremioStreamList parses direct HTTP streams with headers and skips torrent-only entries', () => {
  const parsed = parseStremioStreamList(
    {
      streams: [
        { name: 'TorrentOnly', infoHash: 'abcdef1234567890' },
        {
          name: 'FastAddon 4K',
          title: 'Movie.2160p.WEB-DL',
          url: 'https://cdn.addon.test/movie/4k.m3u8',
          behaviorHints: { proxyHeaders: { request: { Referer: 'https://addon.test/' } } },
          subtitles: [{ url: 'https://cdn.addon.test/en.vtt', lang: 'eng' }]
        },
        {
          name: 'FastAddon 720p',
          url: 'https://cdn.addon.test/movie/720.mp4'
        }
      ]
    },
    'addon.test'
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].qualityHeight, 2160);
  assert.equal(parsed[0].qualityLabel, '4K');
  assert.equal(parsed[0].headers?.referer, 'https://addon.test/');
  assert.equal(parsed[0].subtitles?.[0].url, 'https://cdn.addon.test/en.vtt');
  assert.equal(parsed[1].qualityHeight, 720);
  assert.equal(parsed[1].type, 'mp4');
  assert.equal(
    countStremioTorrentOnlyStreams({
      streams: [
        { name: 'TorrentOnly', infoHash: '0123456789abcdef0123456789abcdef01234567' },
        { name: 'DebridDirect', url: 'https://debrid.example/movie.mkv', infoHash: '0123456789abcdef0123456789abcdef01234567' }
      ]
    }),
    1
  );
  const many = Array.from({ length: 20 }, (_, i) => ({
    name: `Debrid #${i} 1080p`,
    url: `https://debrid.example/stream-${i}.mkv`
  }));
  assert.equal(parseStremioStreamList({ streams: many }, 'debrid.example').length, 20);
});

test('parseStreamMetaTags extracts HDR/DV, codec, audio, source, size, Debrid cache, and languages', () => {
  const m1 = parseStreamMetaTags('[RD+] Torrentio 4K · Dune.Part.Two.2024.2160p.REMUX.DV.HEVC.TrueHD.Atmos.7.1.Dual Audio.Hindi.English 64.5 GB');
  assert.equal(m1.hdr, 'DV');
  assert.equal(m1.codec, 'HEVC');
  assert.equal(m1.audio, 'Atmos');
  assert.equal(m1.channels, '7.1');
  assert.equal(m1.source, 'REMUX');
  assert.equal(m1.cached, true);
  assert.equal(m1.sizeLabel, '64.5 GB');
  assert.ok((m1.sizeBytes ?? 0) > 60 * 1024 ** 3);
  assert.ok(m1.languages?.includes('Dual') && m1.languages?.includes('HI') && m1.languages?.includes('EN'));

  const m2 = parseStreamMetaTags('⚡ Comet 1080p WEB-DL HDR10+ AV1 DDP 5.1 2.4GB');
  assert.equal(m2.hdr, 'HDR10+');
  assert.equal(m2.codec, 'AV1');
  assert.equal(m2.audio, 'EAC3');
  assert.equal(m2.channels, '5.1');
  assert.equal(m2.source, 'WEB-DL');
  assert.equal(m2.cached, true);
  assert.equal(m2.sizeLabel, '2.4 GB');
});

test('bundled fallback feeds and mirror chains point to segregated EasyPlay-Feeds repo with zero hardcoded site domains or AnantPlay URLs', () => {
  assert.ok(INDEX_MIRRORS.length >= 1);
  assert.ok(DEEPLINK_MIRRORS.length >= 1);
  assert.ok(COLLECTION_MIRRORS.length >= 1);
  assert.ok(BRAND_BASE_MIRRORS.length >= 1);
  assert.ok(BUNDLED_FALLBACK_INDEX.sources.length >= 3);
  assert.equal(Object.keys(BUNDLED_FALLBACK_DEEPLINKS).length, 0);
  const allMirrors = [...INDEX_MIRRORS, ...DEEPLINK_MIRRORS, ...COLLECTION_MIRRORS, ...BRAND_BASE_MIRRORS];
  assert.equal(allMirrors.some((u) => /anantplay/i.test(u)), false);
  assert.equal(allMirrors.every((u) => u.includes('/EasyPlay-Feeds/main/')), true);
});

test('unpackDeanEdwards resists backslash ReDoS and handles spaced function signatures', () => {
  const adversarial = "eval(function(p,a,c,k,e,d){return p+a+c;}('" + '\\'.repeat(42) + "x',10,10,'a|b'";
  const t0 = Date.now();
  assert.equal(unpackDeanEdwards(adversarial), '');
  assert.ok(Date.now() - t0 < 200, 'unpackDeanEdwards took too long on backslash input (ReDoS)');

  const spaced =
    "eval(function (p, a, c, k, e, d){return p+a+c;}('0://1.2/3/4.5',6,6,'https|cdn|ok|v|master|m3u8'.split('|'),0,{}))";
  assert.ok(unpackDeanEdwards(spaced).includes('https://cdn.ok/v/master.m3u8'));
});

test('extractMediaUrlsFromHtml caps nested srcdoc recursion depth', () => {
  let html = '<video src="/deep.m3u8"></video>';
  for (let i = 0; i < 4; i++) {
    const esc = html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    html = `<iframe srcdoc="${esc}"></iframe>`;
  }
  assert.deepEqual(extractMediaUrlsFromHtml(html, 'https://origin.test/'), []);
});

test('parseStremioStreamList sanitizes proxyHeaders against arrays, CRLF, and hop-by-hop headers', () => {
  const parsed = parseStremioStreamList(
    {
      streams: [
        {
          url: 'https://cdn.addon.test/a.m3u8',
          behaviorHints: {
            proxyHeaders: {
              request: {
                Referer: 'https://addon.test/',
                Host: 'evil.internal',
                Connection: 'keep-alive',
                'Content-Length': '999',
                'Transfer-Encoding': 'chunked',
                'X-Bad-Val': 'ok\r\nInjected: 1',
                'Bad Header': 'nope'
              }
            }
          }
        },
        {
          url: 'https://cdn.addon.test/b.m3u8',
          behaviorHints: { proxyHeaders: { request: ['not-an-object'] as unknown as Record<string, unknown> } }
        }
      ]
    },
    'addon.test'
  );
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].headers, { referer: 'https://addon.test/' });
  assert.equal(parsed[1].headers, undefined);
});

test('parseHlsMaster, IPTV categories, subtitles, and detectStreamType handle parser edge cases', () => {
  const hls = '#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1000000,BANDWIDTH=5000000\nhi.m3u8\n';
  assert.equal(parseHlsMaster(hls, 'https://a.test/m.m3u8')[0]?.bandwidth, 5000000);

  const dangling = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n#EXT-X-STREAM-INF:BANDWIDTH=5000\nhi.m3u8\n';
  assert.equal(parseHlsMaster(dangling, 'https://a.test/m.m3u8').length, 1);

  assert.equal(mergeIptvCategory('constructor'), 'constructor');
  assert.equal(mergeIptvCategories('News;'), 'News');

  assert.equal(assToVtt('Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Line1\\N\\NLine2'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nLine1\nLine2');
  assert.equal(subtitleToVtt('\n  WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi').startsWith('WEBVTT\n\n00:00:01'), true);
  assert.ok(srtToVtt('1\r00:00:01,000 --> 00:00:02,000\rHello').includes('00:00:01.000 --> 00:00:02.000\nHello'));

  assert.equal(detectStreamType('https://cdn.test/video.mp4#t=10'), 'mp4');
});

test('rankDeeplinks prioritizes stable hosts ahead of alphabetical hosts and demotes challenged/Cloudflare hosts', () => {
  const ranked = rankDeeplinks([
    { host: '1alpha.test', url: 'https://1alpha.test/m/1', support: 1 },
    { host: 'cf-site.test', url: 'https://cf-site.test/m/1', support: 1, stable: true, challenged: true },
    { host: 'zeta-stable.test', url: 'https://zeta-stable.test/m/1', support: 1, stable: true },
    { host: '2beta.test', url: 'https://2beta.test/m/1', support: 1 }
  ]);
  assert.deepEqual(
    ranked.map((x) => x.host),
    ['zeta-stable.test', '1alpha.test', '2beta.test', 'cf-site.test']
  );
  assert.equal(ranked[3].challenged, true);
});

test('parseStreamMeta extracts resolution, HDR, audio, codec, source, seeders, cached, sizeBytes, languages, and composite score', () => {
  const top = parseStreamMeta(
    '[RD+] Torrentio 4K',
    'Dune.Part.Two.2024.2160p.REMUX.DV.HEVC.TrueHD.Atmos.7.1.Dual Audio.Hindi.English\n👤 180 💾 64.5 GB',
    'https://debrid.example/movie.mkv'
  );
  assert.equal(top.resolution, '4K');
  assert.equal(top.height, 2160);
  assert.equal(top.hdr, 'DV');
  assert.equal(top.codec, 'HEVC');
  assert.equal(top.audio, 'Atmos');
  assert.equal(top.source, 'REMUX');
  assert.equal(top.cached, true);
  assert.equal(top.seeders, 180);
  assert.ok((top.sizeBytes ?? 0) > 60 * 1024 ** 3);
  assert.deepEqual(top.languages, ['Dual', 'HI', 'EN']);
  assert.ok(top.score > 800);

  const mid = parseStreamMeta('Comet 1080p', 'Movie.1080p.WEB-DL.DD+.5.1.x264 3.2 GB 45 seeds');
  assert.equal(mid.resolution, '1080p');
  assert.equal(mid.height, 1080);
  assert.equal(mid.audio, 'EAC3');
  assert.equal(mid.codec, 'AVC');
  assert.equal(mid.source, 'WEB-DL');
  assert.equal(mid.cached, false);
  assert.equal(mid.seeders, 45);
  assert.ok(top.score > mid.score);
});

test('extractMediaUrlsFromHtml also extracts .mkv direct and encoded links', () => {
  const html = `<script>var a="https://cdn.test/movie.mkv?sig=1"; var b="https%3A%2F%2Fcdn.test%2Fclip.mkv";</script>`;
  const urls = extractMediaUrlsFromHtml(html, 'https://origin.test/');
  assert.ok(urls.includes('https://cdn.test/movie.mkv?sig=1'));
  assert.ok(urls.includes('https://cdn.test/clip.mkv'));
});

test('optimized srtToVtt, assToVtt, parseM3U, and parseXmltv handle multi-blank lines, custom ASS formats, and timezone rollovers', () => {
  const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nHello\r\n\r\n\r\n\r\n2\r\n00:00:03,500 --> 00:00:04,750\r\nWorld\r\n';
  assert.equal(srtToVtt(srt), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n\n00:00:03.500 --> 00:00:04.750\nWorld');

  const ass = '[Events]\nFormat: Text, End, Start\nDialogue: {\\an8}Swapped\\horder,0:00:05.5,0:00:02.25\n';
  assert.equal(assToVtt(ass), 'WEBVTT\n\n00:00:02.250 --> 00:00:05.500\nSwapped order');

  const xml = `<tv>
<programme start="20240229233000 -0200" stop="20240301003000 -0200" channel="ch.leap">
  <title>Leap &amp; Night</title><desc>Desc &lt;1&gt;</desc>
</programme>
<programme start="20240229233000 -0200" stop="20240301003000 -0200" channel="ch.leap2">
  <title>Cached Date</title>
</programme>
</tv>`;
  const progs = parseXmltv(xml);
  assert.equal(progs.length, 2);
  assert.equal(progs[0].start, '2024-03-01T01:30:00.000Z');
  assert.equal(progs[0].stop, '2024-03-01T02:30:00.000Z');
  assert.equal(progs[0].title, 'Leap & Night');
  assert.equal(progs[1].start, '2024-03-01T01:30:00.000Z');

  const m3u = '#EXTM3U\n#EXTINF:-1 tvg-id="" group-title="Movies"\nhttp://a/no-comma.m3u8\n';
  const entries = parseM3U(m3u);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'Unknown channel');
  assert.equal(entries[0].epgId, undefined);
  assert.equal(entries[0].group, 'Movies');
});

test('parseXmltv, parseM3U, and srtToVtt stay O(N) on large descless/attributeless documents', () => {
  const n = 5000;
  const xml = '<tv>\n' + Array.from({ length: n }, (_, i) =>
    `<programme start="20240101120000 +0000" channel="c${i % 50}"><title lang="en">Show ${i}</title></programme>\n`
  ).join('') + '</tv>';
  const m3u = '#EXTM3U\n' + Array.from({ length: n }, (_, i) => `#EXTINF:-1,Chan ${i}\nhttp://a/${i}.m3u8\n`).join('');
  const srt = Array.from({ length: n }, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nPlain line ${i} without punctuation\n`).join('\n');

  const t0 = Date.now();
  assert.equal(parseXmltv(xml).length, n);
  assert.equal(parseM3U(m3u).length, n);
  assert.ok(srtToVtt(srt).startsWith('WEBVTT\n\n'));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `expected linear O(N) parsing (<1500ms), took ${elapsed}ms`);
});

test('localMediaStreamType normalizes extensions, leading dots, uppercase, paths, and full filenames', () => {
  // Transport streams
  for (const input of ['ts', '.ts', 'm2ts', '.m2ts', 'clip.ts', 'movie.2024.m2ts', 'CLIP.TS', '.M2TS', '/videos/dir.mp4/clip.ts', 'C:\\Videos\\stream.M2TS', 'Movie #1.ts']) {
    assert.equal(localMediaStreamType(input), 'ts', `expected ts for "${input}"`);
  }
  // WebM
  for (const input of ['webm', '.webm', 'clip.webm', 'CLIP.WEBM', '/media/demo.WebM']) {
    assert.equal(localMediaStreamType(input), 'webm', `expected webm for "${input}"`);
  }
  // HLS
  for (const input of ['m3u8', '.m3u8', 'master.m3u8', '.M3U8', '/live/playlist.M3U8']) {
    assert.equal(localMediaStreamType(input), 'hls', `expected hls for "${input}"`);
  }
  // DASH
  for (const input of ['mpd', '.mpd', 'manifest.mpd', 'DASH.MPD']) {
    assert.equal(localMediaStreamType(input), 'dash', `expected dash for "${input}"`);
  }
  // Progressive/container fallback -> mp4
  for (const input of ['mp4', '.mp4', 'mkv', '.mkv', 'mov', '.mov', 'm4v', '.m4v', 'avi', 'movie.mkv', '', '   ', 'noext', '/dir.ts/video', 'clip.', undefined as unknown as string]) {
    assert.equal(localMediaStreamType(input), 'mp4', `expected mp4 for "${String(input)}"`);
  }
});

test('convertSubtitleTextToVtt handles VTT passthrough + BOM, SRT, ASS/SSA, and empty/malformed inputs', () => {
  // WebVTT passthrough + BOM + CRLF + leading whitespace normalization
  assert.equal(
    convertSubtitleTextToVtt('\uFEFF  \r\nWEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHello\r\n'),
    'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n'
  );
  assert.equal(
    convertSubtitleTextToVtt('\uFEFFWEBVTT - English\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHi'),
    'WEBVTT - English\n\n00:00:01.000 --> 00:00:02.000\nHi'
  );

  // ASS/SSA via [Script Info] with BOM
  const assFull = '\uFEFF[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.20,0:00:03.40,Default,,0,0,0,,{\\b1}Bold\\NLine';
  assert.equal(convertSubtitleTextToVtt(assFull), 'WEBVTT\n\n00:00:01.200 --> 00:00:03.400\nBold\nLine');

  // ASS/SSA via [Events] header without [Script Info]
  const assEventsOnly = '[Events]\nFormat: Start, End, Text\nDialogue: 0:00:02.00,0:00:04.50,Events section only';
  assert.equal(convertSubtitleTextToVtt(assEventsOnly), 'WEBVTT\n\n00:00:02.000 --> 00:00:04.500\nEvents section only');

  // ASS/SSA via bare Dialogue: line
  const assDialogueOnly = 'Dialogue: 0,0:00:05.00,0:00:06.25,Default,,0,0,0,,Bare dialogue';
  assert.equal(convertSubtitleTextToVtt(assDialogueOnly), 'WEBVTT\n\n00:00:05.000 --> 00:00:06.250\nBare dialogue');

  // SRT with BOM & CRLF & dialogue containing "Dialogue:"
  const srtWithDialogueWord = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\nDialogue: not an ASS file\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nSecond cue\r\n';
  const srtOut = convertSubtitleTextToVtt(srtWithDialogueWord);
  assert.ok(srtOut.startsWith('WEBVTT\n\n'));
  assert.ok(srtOut.includes('00:00:01.000 --> 00:00:02.500\nDialogue: not an ASS file'), srtOut);
  assert.ok(srtOut.includes('00:00:03.000 --> 00:00:04.000\nSecond cue'), srtOut);

  // Empty / malformed inputs
  assert.equal(convertSubtitleTextToVtt(''), 'WEBVTT\n\n');
  assert.equal(convertSubtitleTextToVtt('   \r\n\t '), 'WEBVTT\n\n');
  assert.equal(convertSubtitleTextToVtt('\uFEFF'), 'WEBVTT\n\n');
  assert.equal(convertSubtitleTextToVtt(undefined as unknown as string), 'WEBVTT\n\n');
  assert.ok(convertSubtitleTextToVtt('not a valid subtitle format').startsWith('WEBVTT\n\n'));
});

test('parseStreamMetaTags covers DV, HDR10+, AV1, TrueHD Atmos, REMUX, cached markers, GB/MB sizes, and multi-audio edge cases', () => {
  // DV beats HDR10+ and HDR; TrueHD Atmos -> Atmos; REMUX; GiB
  const dvRemux = parseStreamMetaTags('[TB+] Movie.2024.2160p.UHD.BluRay.REMUX.DoVi.HDR10+.HEVC.TrueHD.Atmos.7.1.Multi.English.Japanese 78.2 GiB');
  assert.equal(dvRemux.hdr, 'DV');
  assert.equal(dvRemux.codec, 'HEVC');
  assert.equal(dvRemux.audio, 'Atmos');
  assert.equal(dvRemux.channels, '7.1');
  assert.equal(dvRemux.source, 'REMUX');
  assert.equal(dvRemux.cached, true);
  assert.equal(dvRemux.sizeLabel, '78.2 GB');
  assert.deepEqual(dvRemux.languages, ['Multi', 'EN', 'JA']);

  // HDR10Plus / HDR10+ + AV1 + TrueHD (without Atmos) + BluRay
  const hdr10pAv1 = parseStreamMetaTags('[AD+] Show.2160p.BluRay.HDR10Plus.AV1.TrueHD.7.1 18 GB');
  assert.equal(hdr10pAv1.hdr, 'HDR10+');
  assert.equal(hdr10pAv1.codec, 'AV1');
  assert.equal(hdr10pAv1.audio, 'TrueHD');
  assert.equal(hdr10pAv1.channels, '7.1');
  assert.equal(hdr10pAv1.source, 'BluRay');
  assert.equal(hdr10pAv1.cached, true);
  assert.equal(hdr10pAv1.sizeLabel, '18 GB');

  // Compact DDP5.1 / DD+5.1 & MB/MiB sizes & non-channel size guard ("5.1 GB" is NOT 5.1 channels)
  const ddpCompact = parseStreamMetaTags('instant Show.S01E01.1080p.WEB-DL.DDP5.1.H.264 750 MiB');
  assert.equal(ddpCompact.audio, 'EAC3');
  assert.equal(ddpCompact.channels, '5.1');
  assert.equal(ddpCompact.codec, 'AVC');
  assert.equal(ddpCompact.source, 'WEB-DL');
  assert.equal(ddpCompact.cached, true);
  assert.equal(ddpCompact.sizeLabel, '750 MB');
  assert.equal(ddpCompact.sizeBytes, 750 * 1024 * 1024);

  const ddPlusCompact = parseStreamMetaTags('cached Film.1080p.WEBRip.DD+5.1.x265 5.1 GB');
  assert.equal(ddPlusCompact.audio, 'EAC3');
  assert.equal(ddPlusCompact.channels, '5.1');
  assert.equal(ddPlusCompact.source, 'WEBRip');
  assert.equal(ddPlusCompact.cached, true);

  const sizeNotChannels = parseStreamMetaTags('Film.1080p.HDTV.AAC.x264 5.1 GB');
  assert.equal(sizeNotChannels.audio, 'AAC');
  assert.equal(sizeNotChannels.channels, undefined);
  assert.equal(sizeNotChannels.source, 'HDTV');
  assert.equal(sizeNotChannels.sizeLabel, '5.1 GB');
  assert.equal(sizeNotChannels.cached, undefined);

  // DTS-HD / DTS / AC3 & multi-language cap (max 4, deduplicated, canonical order)
  const dtsMulti = parseStreamMetaTags('⚡ Movie.DTS-HD.MA.2.0.Dual-Audio.English.Hindi.Spanish.French.German.Tamil 900 MB');
  assert.equal(dtsMulti.audio, 'DTS-HD');
  assert.equal(dtsMulti.channels, '2.0');
  assert.equal(dtsMulti.cached, true);
  assert.equal(dtsMulti.sizeLabel, '900 MB');
  assert.deepEqual(dtsMulti.languages, ['Dual', 'HI', 'EN', 'ES']);

  // All cached markers and uncached check
  for (const marker of ['⚡', '[RD+]', '[TB+]', '[AD+]', '[PM+]', '[ED+]', '[DL+]', '[OC+]', 'instant', 'cached']) {
    assert.equal(parseStreamMetaTags(`${marker} Movie 1080p`).cached, true, `expected cached for ${marker}`);
  }
  assert.equal(parseStreamMetaTags('[RD] Movie 1080p 0 GB').cached, undefined);
  assert.equal(parseStreamMetaTags('[RD] Movie 1080p 0 GB').sizeBytes, undefined);
  assert.deepEqual(parseStreamMetaTags(''), {});
});

test('O(N) large-input performance regression: 20k-channel M3U and 10k-cue SRT/ASS stay fast', () => {
  const m3uCount = 20_000;
  const m3uLines = new Array<string>(m3uCount + 1);
  m3uLines[0] = '#EXTM3U';
  for (let i = 0; i < m3uCount; i++) {
    m3uLines[i + 1] = `#EXTINF:-1 tvg-id="ch${i}" tvg-logo="https://img.test/${i}.png" group-title="Group ${i % 20}" tvg-language="English",Channel ${i}\nhttp://cdn.test/live/${i}.m3u8`;
  }
  const m3uDoc = m3uLines.join('\n') + '\n';

  const cueCount = 10_000;
  const srtBlocks = new Array<string>(cueCount);
  const assLines = new Array<string>(cueCount + 3);
  assLines[0] = '[Script Info]';
  assLines[1] = '[Events]';
  assLines[2] = 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
  for (let i = 0; i < cueCount; i++) {
    const hh = String((i / 3600) | 0).padStart(2, '0');
    const mm = String(((i % 3600) / 60) | 0).padStart(2, '0');
    const ss = String(i % 60).padStart(2, '0');
    srtBlocks[i] = `${i + 1}\r\n${hh}:${mm}:${ss},100 --> ${hh}:${mm}:${ss},900\r\nHello, cue number ${i}!`;
    assLines[i + 3] = `Dialogue: 0,${(i / 3600) | 0}:${mm}:${ss}.10,${(i / 3600) | 0}:${mm}:${ss}.90,Default,,0,0,0,,{\\i1}Cue ${i}\\NLine 2`;
  }
  const srtDoc = srtBlocks.join('\r\n\r\n') + '\r\n';
  const assDoc = assLines.join('\n') + '\n';

  const t0 = Date.now();
  const channels = parseM3U(m3uDoc);
  const srtVtt = convertSubtitleTextToVtt(srtDoc);
  const assVtt = convertSubtitleTextToVtt(assDoc);
  const elapsed = Date.now() - t0;

  assert.equal(channels.length, m3uCount);
  assert.equal(channels[m3uCount - 1].epgId, `ch${m3uCount - 1}`);
  assert.ok(srtVtt.startsWith('WEBVTT\n\n'));
  assert.ok(srtVtt.includes(`Hello, cue number ${cueCount - 1}!`));
  assert.ok(assVtt.startsWith('WEBVTT\n\n'));
  assert.ok(assVtt.includes(`Cue ${cueCount - 1}\nLine 2`));
  assert.ok(elapsed < 2500, `expected O(N) 20k M3U + 10k SRT + 10k ASS under 2500ms, took ${elapsed}ms`);

  // Also check hot-path throughput for rankDeeplinks, parseStreamMetaTags, and extractMediaUrlsFromHtml
  const manySites = Array.from({ length: 1000 }, (_, i) => ({
    host: `site${i}.example`,
    url: `https://site${i}.example/m/1`,
    stable: (i & 1) === 0,
    support: i % 5
  }));
  const t1 = Date.now();
  const ranked = rankDeeplinks(manySites, { 'site5.example': { wins: 8 }, 'site9.example': { challenged: true } }, { favorites: ['site42.example'] });
  for (let i = 0; i < 2000; i++) {
    parseStreamMetaTags(`[RD+] Movie.${i}.2160p.REMUX.DV.HEVC.TrueHD.Atmos.7.1.Dual Audio.Hindi.English 45.2 GB`);
  }
  const uppercaseHtml = `<VIDEO SRC="https://cdn.upper.test/clip.mp4"></VIDEO><IFRAME SRCDOC="&lt;source src=&quot;https://cdn.upper.test/nested.m3u8&quot;&gt;"></IFRAME>`;
  const upperMedia = extractMediaUrlsFromHtml(uppercaseHtml, 'https://origin.test/');
  const hotElapsed = Date.now() - t1;
  assert.equal(ranked.length, 1000);
  assert.equal(ranked[0].host, 'site42.example');
  assert.equal(ranked[999].host, 'site9.example');
  assert.ok(upperMedia.includes('https://cdn.upper.test/clip.mp4'));
  assert.equal(upperMedia.includes('https://cdn.upper.test/nested.m3u8'), true);
  assert.ok(hotElapsed < 1500, `expected hot-path parsers under 1500ms, took ${hotElapsed}ms`);
});

test('cleanAioUrl normalizes stremio/manifest/configure URLs and rejects credentials, queries, CRLF, and non-HTTP schemes', () => {
  assert.equal(cleanAioUrl('stremio://aio.example.com/stremio/abc/manifest.json'), 'https://aio.example.com/stremio/abc');
  assert.equal(cleanAioUrl('https://aio.example.com/stremio/abc/configure/'), 'https://aio.example.com/stremio/abc');
  assert.equal(cleanAioUrl('  http://aio.example.com:8080/path///  '), 'http://aio.example.com:8080/path');
  assert.equal(cleanAioUrl('https://aio.example.com/?bad=1'), '');
  assert.equal(cleanAioUrl('https://aio.example.com/#frag'), '');
  assert.equal(cleanAioUrl('https://user:pass@aio.example.com/stremio/abc'), '');
  assert.equal(cleanAioUrl('https://user@aio.example.com/stremio/abc'), '');
  assert.equal(cleanAioUrl('javascript:alert(1)'), '');
  assert.equal(cleanAioUrl('file:///etc/passwd'), '');
  assert.equal(cleanAioUrl('https://aio.example.com/a\r\nX-Injected: 1'), '');
  assert.equal(cleanAioUrl('not a url'), '');
  assert.equal(cleanAioUrl(''), '');
  assert.equal(cleanAioUrl(undefined as unknown as string), '');
});

test('core parsers survive malformed-input chaos fuzzing and resist prototype pollution', () => {
  const fuzzInputs: string[] = [
    '',
    '\0\0\0',
    '\uFEFF',
    '__proto__',
    'constructor',
    'prototype',
    '#EXTM3U\n#EXTINF:-1 tvg-id="__proto__" group-title="__proto__;constructor;prototype",\nnot-a-url\n',
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=NaN,RESOLUTION=999999x0\n::::\n',
    '<tv><programme start="99999999999999 +9999" stop="invalid" channel="__proto__"><title><![CDATA[unclosed',
    '1\n99:99:99,999 --> 00:00:00,000\n\r\r\r\n',
    '[Script Info]\n[Events]\nFormat: __proto__,constructor,prototype\nDialogue: ,,,,,\n',
    '<iframe src="javascript:alert(1)" srcdoc="&lt;iframe srcdoc=&quot;&lt;video src=x&gt;&quot;&gt;">',
    'eval(function(p,a,c,k,e,d){return p}("' + '\\'.repeat(80) + '",62,99999,"a|b|c".split("|"),0,{}))',
    'A'.repeat(200_000)
  ];

  // Deterministic pseudo-random fuzz generator (200 adversarial strings)
  let seed = 0x51a7c0de;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = '#EXTM3U\n\r\t\0<>"\'\\/:?&=%[]{}().,;0123456789abcdefXYZ-->__proto__';
  for (let i = 0; i < 200; i++) {
    const len = 1 + (nextRand() % 256);
    let s = '';
    for (let j = 0; j < len; j++) s += alphabet[nextRand() % alphabet.length];
    fuzzInputs.push(s);
  }

  const t0 = Date.now();
  for (const sample of fuzzInputs) {
    assert.ok(Array.isArray(parseM3U(sample)));
    assert.ok(Array.isArray(parseHlsMaster(sample, 'https://example.test/m.m3u8')));
    assert.ok(Array.isArray(parseXmltv(sample)));
    assert.equal(typeof srtToVtt(sample), 'string');
    assert.equal(typeof assToVtt(sample), 'string');
    assert.equal(typeof convertSubtitleTextToVtt(sample), 'string');
    assert.ok(Array.isArray(extractMediaUrlsFromHtml(sample, 'https://example.test/')));
    assert.ok(Array.isArray(extractIframeUrlsFromHtml(sample, 'https://example.test/')));
    assert.equal(typeof parseStreamMetaTags(sample), 'object');
    assert.equal(typeof parseStreamMeta(sample, sample, sample), 'object');
    assert.equal(typeof cleanAioUrl(sample), 'string');
    assert.equal(typeof mergeIptvCategories(sample), 'string');
  }
  assert.ok(Date.now() - t0 < 3000, 'core parser fuzz batch must stay bounded');

  // Prototype pollution check via parseStremioStreamList
  const pollutedInput = JSON.parse(
    '{"streams":[{"url":"https://cdn.test/a.m3u8","behaviorHints":{"proxyHeaders":{"request":{"__proto__":"bad","constructor":"bad","prototype":"bad","Referer":"https://ok.test/"}}}}]}'
  );
  const parsed = parseStremioStreamList(pollutedInput, 'cdn.test');
  assert.equal(parsed.length, 1);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed[0].headers ?? {}, '__proto__'), false);
});

test('parseStremioStreamList({ includeInfoHash: true }) extracts P2P infoHash streams alongside HTTP streams', () => {
  const raw = {
    streams: [
      {
        name: 'Torrentio\n4k HDR',
        title: 'Dune.Part.Two.2024.2160p.REMUX.DV.Atmos.mkv\n👤 342 💾 58.4 GB',
        infoHash: '0123456789abcdef0123456789abcdef01234567',
        fileIdx: 2,
        sources: ['tracker:udp://tracker.example:6969'],
        behaviorHints: { filename: 'Dune.Part.Two.2024.2160p.REMUX.mkv' }
      },
      {
        name: 'Torrentio\n4k HDR dup',
        title: 'duplicate same hash + fileIdx',
        infoHash: '0123456789ABCDEF0123456789ABCDEF01234567',
        fileIdx: 2
      },
      {
        name: 'Direct CDN\n1080p',
        title: 'Fast HLS',
        url: 'https://cdn.example.com/movie.m3u8'
      },
      {
        name: 'Bad hash',
        infoHash: 'not-a-valid-hash'
      }
    ]
  };
  // Default remains HTTP-only for backward compatibility
  const httpOnly = parseStremioStreamList(raw, 'torrentio.strem.fun');
  assert.equal(httpOnly.length, 1);
  assert.equal(httpOnly[0].url, 'https://cdn.example.com/movie.m3u8');

  // Opt-in includeInfoHash surfaces both HTTP and P2P infoHash candidates
  const withTorrents = parseStremioStreamList(raw, 'torrentio.strem.fun', { includeInfoHash: true });
  assert.equal(withTorrents.length, 2);
  const hashItem = withTorrents.find((x) => x.infoHash);
  assert.ok(hashItem, 'expected infoHash item');
  assert.equal(hashItem.infoHash, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(hashItem.fileIdx, 2);
  assert.equal(hashItem.filename, 'Dune.Part.Two.2024.2160p.REMUX.mkv');
  assert.deepEqual(hashItem.sources, ['tracker:udp://tracker.example:6969']);
  assert.equal(hashItem.qualityHeight, 2160);
  assert.equal(hashItem.meta?.hdr, 'DV');
  assert.equal(hashItem.meta?.audio, 'Atmos');
});

test('parseM3U derives ISO country from iptv-org tvg-id suffix when tvg-country is absent', () => {
  const m3u = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="00sReplay.us@SD" group-title="Movies",00s Replay',
    'https://example.test/a.m3u8',
    '#EXTINF:-1 tvg-id="DubaiOne.ae" group-title="General",Dubai One',
    'https://example.test/b.m3u8',
    '#EXTINF:-1 tvg-id="Foo.bar.baz" tvg-country="IN" group-title="General",Explicit',
    'https://example.test/c.m3u8',
    '#EXTINF:-1 tvg-id="NoCountry" group-title="General",None',
    'https://example.test/d.m3u8'
  ].join('\n');
  const out = parseM3U(m3u);
  assert.equal(out[0].country, 'US');
  assert.equal(out[1].country, 'AE');
  assert.equal(out[2].country, 'IN');
  assert.equal(out[3].country, undefined);
});
