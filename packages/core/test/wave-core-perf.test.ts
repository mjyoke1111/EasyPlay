import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findActiveSubtitleCue,
  inferHeightFromTextLoose,
  isTrailerOrPromoLabel,
  isTrailerOrPromoUrl,
  matchDebridCloudTitle,
  matchesEpisodeName,
  normalizeAndConvertSubtitleToVtt,
  normalizeSubLang,
  parseStremioSubResponse,
  parseSubtitleCues,
  rankAndDedupeSubtitles,
  resolveDeeplinkTemplates,
  subLangMatches
} from '../src/index.js';
import type { DebridCloudItem, SubtitleItem } from '../src/index.js';

test('normalized language matching keeps BCP-47 and label fallbacks identical', () => {
  assert.equal(subLangMatches('pt-br', 'pt'), true);
  assert.equal(subLangMatches('pt', 'pt-br'), true);
  assert.equal(subLangMatches('pt', '', 'pt-br'), true);
  assert.equal(subLangMatches('pt-br', '', 'pt'), false);
  assert.equal(subLangMatches('zh', 'zh-Hant-TW'), true);
  assert.equal(subLangMatches('es', 'est'), false);

  const raw = {
    subtitles: [
      { url: 'https://subs.test/en.srt', lang: 'eng' },
      { url: 'https://subs.test/br.srt', lang: 'pob' },
      { url: 'https://subs.test/tw.srt', lang: 'zh-TW' }
    ]
  };
  const filtered = parseStremioSubResponse(raw, 'addon.test', ['pt', 'zh'], 10);
  assert.equal(filtered.length, 2);
  assert.equal(normalizeSubLang(filtered[0].lang), 'pt-br');
  assert.equal(normalizeSubLang(filtered[1].lang), 'zh-tw');
});

test('parseSubtitleCues sanitizes allowed tags without touching plain cues; findActiveSubtitleCue merges overlaps in order', () => {
  const cues = parseSubtitleCues(
    'WEBVTT\r\n\r\n00:00:01.000 --> 00:00:04.000\r\n<i>Hi</i>\r\n\r\n00:00:02.000 --> 00:00:05.000\r\nSecond\r\n\r\n00:00:06.000 --> 00:00:07.000\r\n<font>x</font>'
  );
  assert.equal(cues.length, 3);
  assert.equal(cues[0].text, '<i>Hi</i>');
  assert.equal(cues[2].text, 'x');
  assert.equal(findActiveSubtitleCue(cues, 3), '<i>Hi</i>\nSecond');
  assert.equal(findActiveSubtitleCue(cues, 4.5), 'Second');
  assert.equal(findActiveSubtitleCue(cues, 9), '');
  assert.equal(findActiveSubtitleCue(cues, NaN), '');
});

test('subtitle normalizer covers CRLF SRT, late SubViewer timing lines, and TTML unit durations', () => {
  const srt = '\uFEFF1\r\n0:00:01,5 --> 0:00:03,25\r\nHi {\\an8}there\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nLine two\r\n';
  const vtt = normalizeAndConvertSubtitleToVtt(srt);
  assert.ok(vtt.includes('00:00:01.500 --> 00:00:03.250'));
  assert.ok(vtt.includes('Hi there'));
  assert.ok(vtt.includes('00:00:04.000 --> 00:00:05.000'));
  assert.ok(vtt.includes('Line two'));

  const subviewer = Array.from({ length: 19 }, (_, i) => `junk ${i}`).concat(['00:00:01.00,00:00:03.50', 'First[br]Second']).join('\n');
  const sv = normalizeAndConvertSubtitleToVtt(subviewer);
  assert.ok(sv.includes('00:00:01.000 --> 00:00:03.500'));
  assert.ok(sv.includes('First\nSecond'));

  const ttml = '<tt><body><p begin="1.5s" dur="500ms">Clip</p></body></tt>';
  const tv = normalizeAndConvertSubtitleToVtt(ttml);
  assert.ok(tv.includes('00:00:01.500 --> 00:00:02.000'));
  assert.ok(tv.includes('Clip'));
});

test('matchesEpisodeName handles multi-episode ranges, folder seasons, and alternating season cache keys', () => {
  assert.equal(matchesEpisodeName('Show.S01E01-E03.1080p.mkv', 1, 2), true);
  assert.equal(matchesEpisodeName('Show.S01E05.1080p.mkv', 1, 5), true);
  assert.equal(matchesEpisodeName('Show.S02E05.1080p.mkv', 2, 5), true);
  assert.equal(matchesEpisodeName('Show.S03E05.1080p.mkv', 2, 5), false);
  assert.equal(matchesEpisodeName('Show.S01E05.1080p.mkv', 1, 5), true);
  assert.equal(matchesEpisodeName('Show.S02/Episode 03.mkv', 2, 3), true);
  assert.equal(matchesEpisodeName('Show - 2x03.mkv', 2, 3), true);
  assert.equal(matchesEpisodeName('Anime - 042 [1080p].mkv', 1, 42), true);
});

test('matchDebridCloudTitle still expands SxxExx ranges and season-only matches after fast guards', () => {
  const cloud: DebridCloudItem[] = [
    { id: '1', provider: 'realdebrid', name: 'Severance.S02E01-E03.1080p.WEB-DL.mkv', status: 'ready', streamUrl: 'https://cdn.test/1.mkv' },
    { id: '2', provider: 'torbox', name: 'Severance.S02.1080p.WEB-DL.mkv', status: 'ready', streamUrl: 'https://cdn.test/2.mkv' },
    { id: '3', provider: 'alldebrid', name: 'Severance.S03E01.1080p.WEB-DL.mkv', status: 'ready', streamUrl: 'https://cdn.test/3.mkv' }
  ];
  const ep3 = matchDebridCloudTitle(cloud, 'Severance', 2, 3);
  assert.equal(ep3.length, 1);
  assert.equal(ep3[0].id, '1');
  const season2 = matchDebridCloudTitle(cloud, 'Severance', 2);
  assert.equal(season2.length, 2);
  assert.equal(season2[0].id, '1');
});

test('resolveDeeplinkTemplates replaces every placeholder across consecutive calls', () => {
  const entries = [
    { movie: 'https://a.test/m/{tmdb}/{TMDB}/{imdb}' },
    { tv: 'https://a.test/t/{tmdb}/{TMDB}/{imdb}/{season}/{episode}/{S}/{E}' }
  ];
  const series = resolveDeeplinkTemplates(entries, { tmdb: 123, imdb: 'tt1234567', type: 'series', season: 2, episode: 5 });
  assert.equal(series.length, 1);
  assert.equal(series[0].url, 'https://a.test/t/123/123/tt1234567/2/5/2/5');
  const movie = resolveDeeplinkTemplates(entries, { tmdb: 77, imdb: 'tt7654321', type: 'movie' });
  assert.equal(movie.length, 1);
  assert.equal(movie[0].url, 'https://a.test/m/77/77/tt7654321');
  const series2 = resolveDeeplinkTemplates(entries, { tmdb: 5, imdb: 'tt9999999', type: 'series', season: 1, episode: 2 });
  assert.equal(series2[0].url, 'https://a.test/t/5/5/tt9999999/1/2/1/2');
});

test('inferHeightFromTextLoose preserves WxH and bare-height fallbacks', () => {
  assert.equal(inferHeightFromTextLoose('Movie.3840x2160'), 2160);
  assert.equal(inferHeightFromTextLoose('Movie.2560x1440'), 1440);
  assert.equal(inferHeightFromTextLoose('Movie.1920x1080'), 1080);
  assert.equal(inferHeightFromTextLoose('Movie.1280x720'), 720);
  assert.equal(inferHeightFromTextLoose('Movie.480p.DVDRip'), 480);
  assert.equal(inferHeightFromTextLoose('Movie.360p'), 360);
  assert.equal(inferHeightFromTextLoose('Movie_2160p_HDR'), 2160);
  assert.equal(inferHeightFromTextLoose('Movie.unknown'), 0);
});

test('trailer titleHint token cache does not leak between different titles', () => {
  assert.equal(isTrailerOrPromoLabel('Official Trailer', 'Trailer Park Boys'), false);
  assert.equal(isTrailerOrPromoLabel('Official Trailer', 'Dune'), true);
  assert.equal(isTrailerOrPromoLabel('Official Trailer', 'Trailer Park Boys'), false);
  assert.equal(isTrailerOrPromoUrl('https://cdn.test/movie/teaser/clip.mp4', 'Teaser Time'), false);
  assert.equal(isTrailerOrPromoUrl('https://cdn.test/movie/trailer/clip.mp4', 'Teaser Time'), true);
  assert.equal(isTrailerOrPromoUrl('https://cdn.test/movie/teaser/clip.mp4'), true);
});

test('hot-path microbench: subtitle ranking stays fast across six 120-item providers', () => {
  const providers = ['opensubtitles', 'subdl', 'subsource', 'subtitledb', 'stremio', 'wyzie'] as const;
  const langs = ['en', 'es', 'fr', 'de'];
  const lists: SubtitleItem[][] = providers.map((provider, li) =>
    Array.from({ length: 120 }, (_, i) => ({
      id: `${li}:${i}`,
      provider,
      lang: langs[i % 4],
      label: `Release ${i} ${langs[i % 4]}`,
      url: `https://subs.test/${li}/${i}.${i % 3 ? 'srt' : 'vtt'}`,
      release: `Show.S02E${String((i % 10) + 1).padStart(2, '0')}.1080p.WEB-DL.${i}`,
      downloads: i * 10,
      hearingImpaired: i % 5 === 0
    }))
  );
  const t0 = Date.now();
  let ranked: SubtitleItem[] = [];
  for (let i = 0; i < 30; i++) {
    ranked = rankAndDedupeSubtitles(lists, { languages: ['en', 'es', 'fr', 'de'], season: 2, episode: 3, limit: 40 });
  }
  const elapsed = Date.now() - t0;
  assert.equal(ranked.length, 40);
  assert.equal(normalizeSubLang(ranked[0].lang), 'en');
  assert.ok(ranked[0].release && ranked[0].release.indexOf('S02E03') !== -1);
  assert.ok(elapsed < 4000, `subtitle ranking took ${elapsed}ms`);
});
