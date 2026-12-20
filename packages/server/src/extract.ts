import type { StreamCandidate, ExtractionResult } from '@easyplay/core';
import {
  filterStreamUrls,
  detectStreamType,
  DESKTOP_UA,
  inferHeightFromTextLoose,
  isChallengeHtml,
  extractMediaUrlsFromHtml,
  extractIframeUrlsFromHtml
} from '@easyplay/core';
import { getNativeAddon } from './native';
import { fetchBuffer, type Dispatcher, type Logger } from './util';
import { SsrfError, assertSafeUrl, hopSsrfOptions, isBlockedUrlTarget } from './ssrf';

export { isChallengeHtml };

const STATIC_CODE_CDN_RE =
  /(^|\.)(jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|raw\.githubusercontent\.com|esm\.sh|skypack\.dev)$/i;
const HTTP_RE = /^https?:\/\//i;

export interface ExtractPageResult extends ExtractionResult {
  /** True when the page served a Cloudflare / anti-bot verification challenge. */
  challenged?: boolean;
}

/**
 * Deep fetch-based stream extraction: unescapes links / packed JS / atob,
 * follows up to 2 hops of non-ad player iframes concurrently with first-hit
 * early exit (+ 80ms sibling merge grace), and detects anti-bot challenges.
 */
export async function extractFromPage(
  pageUrl: string,
  opts: {
    adblock: boolean;
    dispatcher?: Dispatcher;
    log: Logger;
    blocked?: (host: string) => boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    followIframes?: boolean;
    maxDepth?: number;
    allowLoopback?: boolean;
  }
): Promise<ExtractPageResult> {
  const { adblock, dispatcher, log, blocked, signal } = opts;
  const allowLoopback = Boolean(opts.allowLoopback);
  const blockedPage = isBlockedUrlTarget(pageUrl, { allowLoopback });
  if (blockedPage) {
    return { ok: false, pageUrl, streams: [], error: blockedPage, needsBrowser: false };
  }
  const iframeSsrf = hopSsrfOptions(pageUrl, { allowLoopback });
  const deadline = Date.now() + (opts.timeoutMs ?? 12_000);
  const remainingMs = () => Math.max(250, deadline - Date.now());
  const maxDepth = opts.followIframes === false ? 0 : Math.max(0, Math.min(2, opts.maxDepth ?? 2));
  const seenStreams = new Set<string>();
  const streams: StreamCandidate[] = [];
  let blockedCount = 0;

  const collectUrls = (html: string, baseUrl: string): number => {
    const nativeExtract = getNativeAddon()?.extractMediaUrlsNative;
    let raw: string[] | null = null;
    if (nativeExtract) {
      try { raw = nativeExtract(html, baseUrl); } catch { /* fall back to JS */ }
    }
    if (!raw) raw = extractMediaUrlsFromHtml(html, baseUrl);
    const kept = filterStreamUrls(raw, adblock).filter((u) => {
      try {
        const host = new URL(u).hostname.toLowerCase();
        return !STATIC_CODE_CDN_RE.test(host) && !(blocked && blocked(host));
      } catch {
        return true;
      }
    });
    blockedCount += raw.length - kept.length;
    if (!kept.length) return 0;
    const origin = new URL(baseUrl).origin;
    let added = 0;
    for (const u of kept) {
      if (seenStreams.has(u)) continue;
      seenStreams.add(u);
      streams.push({
        url: u,
        type: detectStreamType(u),
        label: `Found stream ${streams.length + 1}`,
        headers: { referer: `${origin}/`, origin, 'user-agent': DESKTOP_UA }
      });
      added++;
    }
    return added;
  };

  try {
    assertSafeUrl(pageUrl, { allowLoopback });
    const res = await fetchBuffer(pageUrl, {
      headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,*/*' },
      dispatcher,
      timeoutMs: remainingMs(),
      signal,
      allowLoopback
    });
    const finalUrl = res.finalUrl && HTTP_RE.test(res.finalUrl) ? res.finalUrl : pageUrl;
    const html = res.body.toString('utf8');
    if (isChallengeHtml(html)) {
      return { ok: false, pageUrl, streams: [], error: 'site challenged (anti-bot)', needsBrowser: false, challenged: true };
    }
    if (res.status >= 400) {
      return { ok: false, pageUrl, streams: [], error: `site returned HTTP ${res.status}` };
    }

    const origin = new URL(finalUrl).origin;
    collectUrls(html, finalUrl);
    const has4kStream = (): boolean => streams.some((s) => inferHeightFromTextLoose(s.url) >= 2160);

    if (!has4kStream() && maxDepth > 0 && !signal?.aborted && remainingMs() > 350) {
      const visited = new Set<string>([pageUrl, finalUrl]);
      const initialFrames = extractIframeUrlsFromHtml(html, finalUrl, { adblock, blocked, limit: 3 }).filter(
        (u) => !visited.has(u)
      );
      if (initialFrames.length) {
        const crawlAc = new AbortController();
        const onOuter = (): void => crawlAc.abort();
        signal?.addEventListener('abort', onOuter, { once: true });
        let totalScheduled = 0;

        await new Promise<void>((resolve) => {
          let active = 0;
          let settled = false;
          let graceTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            crawlAc.abort();
            resolve();
          };

          const launch = (frameUrl: string, referer: string, depth: number): void => {
            if (settled || crawlAc.signal.aborted || remainingMs() <= 250 || totalScheduled >= 6 || visited.has(frameUrl)) return;
            if (isBlockedUrlTarget(frameUrl, iframeSsrf)) return;
            visited.add(frameUrl);
            totalScheduled++;
            active++;
            void (async () => {
              try {
                const fRes = await fetchBuffer(frameUrl, {
                  headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,*/*', referer },
                  dispatcher,
                  timeoutMs: Math.min(depth === 1 ? 1800 : 1400, remainingMs()),
                  signal: crawlAc.signal,
                  allowLoopback: Boolean(iframeSsrf.allowLoopback)
                });
                if (settled || fRes.status >= 400) return;
                const fFinal = fRes.finalUrl && HTTP_RE.test(fRes.finalUrl) ? fRes.finalUrl : frameUrl;
                visited.add(fFinal);
                const fHtml = fRes.body.toString('utf8');
                if (isChallengeHtml(fHtml)) return;
                if (collectUrls(fHtml, fFinal) > 0) {
                  if (!graceTimer) graceTimer = setTimeout(finish, has4kStream() ? 80 : 250);
                  return;
                }
                if (depth < maxDepth && !settled && !crawlAc.signal.aborted) {
                  const fOrigin = new URL(fFinal).origin;
                  for (const nUrl of extractIframeUrlsFromHtml(fHtml, fFinal, { adblock, blocked, limit: 2 })) {
                    launch(nUrl, `${fOrigin}/`, depth + 1);
                  }
                }
              } catch {
                /* individual iframe failure is non-fatal */
              } finally {
                if (--active <= 0) finish();
              }
            })();
          };

          for (const fUrl of initialFrames) launch(fUrl, `${origin}/`, 1);
          if (active === 0) finish();
        });

        signal?.removeEventListener('abort', onOuter);
      }
    }

    log.info({ pageUrl, found: streams.length, blocked: blockedCount }, 'extraction done');
    return { ok: streams.length > 0, pageUrl: finalUrl, streams, needsBrowser: streams.length === 0, blockedCount };
  } catch (err) {
    if (err instanceof SsrfError) {
      return { ok: false, pageUrl, streams: [], error: err.message, needsBrowser: false };
    }
    return { ok: false, pageUrl, streams: [], error: (err as Error).message, needsBrowser: true };
  }
}
