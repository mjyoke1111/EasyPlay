import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOpenSubtitlesDownloadPayload,
  buildOpenSubtitlesSearchUrl,
  buildWyzieSearchUrl,
  decodeSubtitleBytes,
  findActiveSubtitleCue,
  inferHeightFromBandwidth,
  interleave4kSites,
  matchesEpisodeName,
  normalizeAndConvertSubtitleToVtt,
  normalizeSubLang,
  parseStremioStreamList,
  parseStremioSubResponse,
  parseSubtitleCues,
  parseWyzieResponse,
  pickBestSubtitleEntry,
  scoreHostSpeedPriority,
  scoreRaceCandidate,
  subLangMatches
} from '../src/index';

test('normalizeSubLang and subLangMatches normalize BCP-47, ISO 639-2B, and full names without prefix collisions', () => {
  assert.equal(normalizeSubLang('eng'), 'en');
  assert.equal(normalizeSubLang('ger'), 'de');
  assert.equal(normalizeSubLang('fre'), 'fr');
  assert.equal(normalizeSubLang('chi'), 'zh');
  assert.equal(normalizeSubLang('pob'), 'pt-br');
  assert.equal(normalizeSubLang('pt_BR'), 'pt-br');
  assert.equal(normalizeSubLang('Brazilian Portuguese'), 'pt-br');
  assert.equal(normalizeSubLang('Spanish'), 'es');
  assert.equal(normalizeSubLang('English (HI)'), 'en');

  assert.equal(subLangMatches('es', 'est'), false);
  assert.equal(subLangMatches('en', 'English'), true);
  assert.equal(subLangMatches('de', 'ger'), true);
  assert.equal(subLangMatches('pt', 'pob'), true);
  assert.equal(subLangMatches('zh', 'zh-TW'), true);
});

test('matchesEpisodeName and pickBestSubtitleEntry handle TV, Season 0, anime, and season-pack ZIPs', () => {
  assert.equal(matchesEpisodeName('Show.S01E04.1080p.srt', 1, 4), true);
  assert.equal(matchesEpisodeName('Show.S1.Ep05.srt', 1, 5), true);
  assert.equal(matchesEpisodeName('Show - 1x02 - Pilot.srt', 1, 2), true);
  assert.equal(matchesEpisodeName('Show.S00E01.Special.srt', 0, 1), true);
  assert.equal(matchesEpisodeName('Anime - 042 [1080p].srt', 1, 42), true);
  assert.equal(matchesEpisodeName('Anime [42].srt', 1, 42), true);
  assert.equal(matchesEpisodeName('Season 1/04.srt', 1, 4), true);
  assert.equal(matchesEpisodeName('Show.S01E01.1080p.srt', 1, 4), false);
  assert.equal(matchesEpisodeName('Show.S02E04.1080p.srt', 1, 4), false);

  const pack = [
    '__MACOSX/._Show.S01E04.srt',
    'Show.S01E01.vtt',
    'Show.S01E02.srt',
    'Show.S01E04.srt',
    'Show.S01E04.sample.srt'
  ];
  assert.equal(pickBestSubtitleEntry(pack, 1, 4), 'Show.S01E04.srt');
});

test('decodeSubtitleBytes handles UTF-16 BOM and language-aware legacy codepages', () => {
  const utf16Le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
  assert.equal(decodeSubtitleBytes(utf16Le), 'Hi');

  const utf16Be = new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]);
  assert.equal(decodeSubtitleBytes(utf16Be), 'Hi');

  // Windows-1251 Cyrillic "Привет" (bytes 0xCF 0xF0 0xE8 0xE2 0xE5 0xF2)
  const cp1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  assert.equal(decodeSubtitleBytes(cp1251, 'ru'), 'Привет');

  // Windows-1256 Arabic "مرحبا" (0xE3 0xD1 0xCD 0xC8 0xC7)
  const cp1256 = new Uint8Array([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);
  assert.equal(decodeSubtitleBytes(cp1256, 'ar'), 'مرحبا');
});

test('normalizeAndConvertSubtitleToVtt handles relaxed SRT, ASS vector drawing drop, MicroDVD, SubViewer, and TTML', () => {
  const relaxedSrt = '1\n0:01:02,50 --> 0:01:05,250\nHello {\\an8}world!\n';
  const srtVtt = normalizeAndConvertSubtitleToVtt(relaxedSrt);
  assert.match(srtVtt, /^WEBVTT/);
  assert.match(srtVtt, /00:01:02\.500 --> 00:01:05\.250/);
  assert.ok(!srtVtt.includes('{\\an8}'));

  const ass = [
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100{\\p0}',
    'Dialogue: 0,0:00:05.00,0:00:08.00,Default,,0,0,0,,Real dialogue'
  ].join('\n');
  const assVtt = normalizeAndConvertSubtitleToVtt(ass);
  assert.ok(!assVtt.includes('m 0 0 l 100'));
  assert.ok(assVtt.includes('Real dialogue'));

  const microdvd = '{25}{75}Hello|MicroDVD';
  const mdvdVtt = normalizeAndConvertSubtitleToVtt(microdvd);
  assert.match(mdvdVtt, /-->/);
  assert.match(mdvdVtt, /Hello\nMicroDVD/);

  const subviewer = '[INFORMATION]\n00:00:01.00,00:00:03.50\nFirst[br]Second\n';
  const svVtt = normalizeAndConvertSubtitleToVtt(subviewer);
  assert.match(svVtt, /00:00:01\.000 --> 00:00:03\.500/);
  assert.match(svVtt, /First\nSecond/);

  const ttml = '<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:00:02.000" end="00:00:05.000">TTML line</p></div></body></tt>';
  const ttmlVtt = normalizeAndConvertSubtitleToVtt(ttml);
  assert.match(ttmlVtt, /00:00:02\.000 --> 00:00:05\.000/);
  assert.match(ttmlVtt, /TTML line/);
});

test('parseSubtitleCues preserves <3 and findActiveSubtitleCue handles overlapping cues', () => {
  const vtt = [
    '\uFEFFWEBVTT',
    '',
    'NOTE ignore this',
    '',
    '00:00:05.000 --> 00:00:10.000',
    'Second <3',
    '',
    '00:00:01.000 --> 00:00:08.000',
    'First long cue'
  ].join('\r\n');
  const cues = parseSubtitleCues(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'First long cue');
  assert.equal(cues[1].text, 'Second <3');
  assert.equal(findActiveSubtitleCue(cues, 6.0), 'First long cue\nSecond <3');
});

test('OpenSubtitles v1, Stremio v3 filter-before-slice, and Wyzie helpers build clean requests and deduped labels', () => {
  const osUrl = buildOpenSubtitlesSearchUrl({
    imdbId: 'tt0903747',
    type: 'series',
    season: 1,
    episode: 2,
    query: 'Breaking Bad · 4K HDR S01E02',
    languages: ['English', 'ger']
  });
  assert.match(osUrl, /parent_imdb_id=903747/);
  assert.match(osUrl, /season_number=1/);
  assert.match(osUrl, /episode_number=2/);
  assert.ok(!osUrl.includes('query='));
  assert.match(osUrl, /languages=en%2Cde/);
  assert.equal(buildOpenSubtitlesDownloadPayload('12345'), '{"file_id":12345}');

  const rawSubs = Array.from({ length: 40 }, (_, i) => ({
    url: `https://subs.test/fr-${i}.srt`,
    lang: 'fre'
  })).concat([
    { url: 'https://subs.test/en-1.srt', lang: 'eng' },
    { url: 'https://subs.test/en-2.srt', lang: 'eng' }
  ]);
  const stremio = parseStremioSubResponse({ subtitles: rawSubs }, 'opensubs.test', ['en'], 10);
  assert.equal(stremio.length, 2);
  assert.notEqual(stremio[0].label, stremio[1].label);

  const wyzieUrl = buildWyzieSearchUrl({ imdbId: 'tt0903747', season: 1, episode: 2, languages: ['en'] });
  assert.match(wyzieUrl, /id=tt0903747/);
  assert.match(wyzieUrl, /season=1/);
  assert.match(wyzieUrl, /episode=2/);
  const wyzie = parseWyzieResponse([{ url: 'https://wyz.test/en.srt', language: 'en', display: 'English', isHearingImpaired: true }], ['en']);
  assert.equal(wyzie.length, 1);
  assert.equal(wyzie[0].hearingImpaired, true);
});

test('strict tier-dominant scoreRaceCandidate, inferHeightFromBandwidth, Stremio 4K promotion, maxHeight telemetry, and interleave4kSites', () => {
  const worst4k = scoreRaceCandidate({ height: 2160, probeMs: 9000, winRate: 0, profileScore: -999 });
  const best1440 = scoreRaceCandidate({ height: 1440, bandwidth: 90_000_000, probeMs: 1, winRate: 1, manifestVerified: true, cached: true, isDebrid: true, isAddon: true, directPlay: true, hdr: 'DV', profileScore: 999 });
  const worst1080 = scoreRaceCandidate({ height: 1080, probeMs: 9000, winRate: 0, profileScore: -999 });
  const best720 = scoreRaceCandidate({ height: 720, bandwidth: 90_000_000, probeMs: 1, winRate: 1, manifestVerified: true, cached: true, isDebrid: true, isAddon: true, directPlay: true, hdr: 'DV', profileScore: 999 });
  const bestAuto = scoreRaceCandidate({ height: 0, bandwidth: 90_000_000, probeMs: 1, winRate: 1, manifestVerified: true, cached: true, isDebrid: true, isAddon: true, directPlay: true, hdr: 'DV', profileScore: 999 });
  assert.ok(worst4k > best1440, `4K (${worst4k}) must beat maxed 1440p (${best1440})`);
  assert.ok(worst1080 > best720, `1080p (${worst1080}) must beat maxed 720p (${best720})`);
  assert.ok(best720 > bestAuto, `720p (${best720}) must beat maxed Auto/0 (${bestAuto})`);

  assert.equal(inferHeightFromBandwidth(6_000_000, 'hvc1.1.6.L150.B0'), 2160);
  assert.equal(inferHeightFromBandwidth(10_000_000, 'avc1.640033'), 2160);
  assert.equal(inferHeightFromBandwidth(6_000_000, 'avc1.640028'), 1440);

  const manyStreams = Array.from({ length: 65 }, (_, i) => ({
    name: i === 60 ? '[RD+] Torrentio 2160p' : `Stream #${i} 1080p`,
    title: i === 60 ? 'Show.S01E01.2160p.DV.HEVC.mkv 18 GB' : `Show.S01E01.1080p.${i}.mkv 2 GB`,
    url: `https://cdn.test/s-${i}.mkv`
  }));
  const parsed = parseStremioStreamList({ streams: manyStreams }, 'torrentio.test');
  assert.equal(parsed[0].qualityHeight, 2160, 'Cached 4K stream past index 48 must be sorted before slice');

  const now = Date.now();
  const sMax4k = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, avgHeight: 1080, maxHeight: 2160 }, undefined, now);
  const s1080Only = scoreHostSpeedPriority({ wins: 2, fails: 0, avgMs: 900, avgHeight: 1080, maxHeight: 1080 }, undefined, now);
  assert.ok(sMax4k > s1080Only, 'maxHeight telemetry must boost 4K-capable host');

  const sites = [
    { host: 'a.test', has4k: false },
    { host: 'b.test', has4k: false },
    { host: 'c.test', has4k: false },
    { host: 'd.test', has4k: false },
    { host: 'e.test', has4k: true },
    { host: 'f.test', has4k: true },
    { host: 'g.test', has4k: true },
    { host: 'h.test', has4k: true },
    { host: 'i.test', has4k: true }
  ];
  const promoted = interleave4kSites(sites, { is4k: (s) => s.has4k, maxPromoted: 4 });
  const top4kCount = promoted.slice(0, 8).filter((s) => s.has4k).length;
  assert.equal(top4kCount, 4);
});
