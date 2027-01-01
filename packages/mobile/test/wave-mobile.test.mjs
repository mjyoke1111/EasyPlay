import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const javaDir = path.join(root, 'android/app/src/main/java/app/easyplay/mobile');
const swiftDir = path.join(root, 'ios/App/App');
const read = (p) => fs.readFileSync(p, 'utf8');
const java = (name) => read(path.join(javaDir, name));
const swift = (name) => read(path.join(swiftDir, name));

/** Strip comments and string literals so brace checks only inspect code structure. */
function stripCode(src, { swiftLang = false } = {}) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (swiftLang && c === '"' && src.startsWith('"""', i)) {
      i += 3;
      while (i < n && !src.startsWith('"""', i)) { if (src[i] === '\\') i++; i++; }
      i += 3;
      continue;
    }
    if (c === '"' || (!swiftLang && c === "'")) {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function assertBalanced(src, label, opts = {}) {
  const code = stripCode(src, opts);
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const closing = new Set(Object.values(pairs));
  const stack = [];
  for (const ch of code) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (closing.has(ch)) {
      assert.equal(stack.pop(), ch, `${label}: unbalanced ${ch}`);
    }
  }
  assert.deepEqual(stack, [], `${label}: unclosed brackets`);
}

// Simulates the Java ProxyTail URL builder and the previous proxyLink builder.
// Matches java.net.URLEncoder.encode(s, "UTF-8") for the characters used here.
function encodeQuery(s) {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}
function hostOf(u) {
  try { return new URL(u).host.toLowerCase(); } catch { return ''; }
}
function sameHostCookie(targetUrl, baseHost, ck) {
  if (!ck || !baseHost) return '';
  const h = hostOf(targetUrl);
  return h && (h === baseHost || h.endsWith('.' + baseHost) || baseHost.endsWith('.' + h)) ? ck : '';
}
function proxyTailLink(proxyBase, ua, ref, origin, ck, baseHost, targetUrl) {
  let tail = '';
  if (ua.trim()) tail += '&ua=' + encodeQuery(ua);
  if (ref.trim()) tail += '&ref=' + encodeQuery(ref);
  if (origin.trim()) tail += '&origin=' + encodeQuery(origin);
  const tailWithCk = ck.trim() ? tail + '&ck=' + encodeQuery(ck) : tail;
  const useCk = ck.trim() && sameHostCookie(targetUrl, baseHost, ck) !== '';
  return proxyBase + '/api/proxy?url=' + encodeQuery(targetUrl) + (useCk ? tailWithCk : tail);
}
function legacyProxyLink(proxyBase, targetUrl, ua, ref, origin, baseHost, ck) {
  let s = proxyBase + '/api/proxy?url=' + encodeQuery(targetUrl);
  const cookie = sameHostCookie(targetUrl, baseHost, ck);
  if (ua.trim()) s += '&ua=' + encodeQuery(ua);
  if (ref.trim()) s += '&ref=' + encodeQuery(ref);
  if (origin.trim()) s += '&origin=' + encodeQuery(origin);
  if (cookie.trim()) s += '&ck=' + encodeQuery(cookie);
  return s;
}

test('ProxyTail produces byte-identical proxy URLs to legacy per-URL builder', () => {
  const proxyBase = 'http://127.0.0.1:8099';
  const ua = 'Mozilla/5.0 (Test) & x=1';
  const ref = 'https://cdn.example.com/page?a=b c';
  const origin = 'https://cdn.example.com';
  const ck = 'sid=abc; path=/';
  const baseHost = 'cdn.example.com';
  const targets = [
    'https://cdn.example.com/hls/seg-1.ts',
    'https://cdn.example.com:8443/seg 2.m4s?x=1&y=2',
    'https://other.example.net/video.mp4',
    'https://sub.cdn.example.com/seg.ts',
  ];
  for (const target of targets) {
    assert.equal(
      proxyTailLink(proxyBase, ua, ref, origin, ck, baseHost, target),
      legacyProxyLink(proxyBase, target, ua, ref, origin, baseHost, ck),
      `mismatch for ${target}`
    );
  }
  assert.equal(
    proxyTailLink(proxyBase, '', '', '', '', baseHost, targets[0]),
    legacyProxyLink(proxyBase, targets[0], '', '', '', baseHost, '')
  );
});

test('Java sources stay structurally balanced and keep proxy/security contracts', () => {
  for (const f of ['ManifestRewriter.java', 'LocalProxyServer.java', 'ProxySsrfGuard.java', 'NativeDownloader.java']) {
    assertBalanced(java(f), f);
  }
  const mr = java('ManifestRewriter.java');
  assert.match(mr, /private static final class ProxyTail/);
  assert.match(mr, /String link\(String targetUrl\)/);
  assert.doesNotMatch(mr, /proxyLinkPrecomputed\(/);
  assert.match(mr, /new ProxyTail\(proxyBase, baseHost, ua, ref, origin, ck\)/);
  assert.match(mr, /"&ck="/);
  assert.match(mr, /static String rewriteM3u8\(/);
  assert.match(mr, /static String rewriteMpd\(/);

  const lps = java('LocalProxyServer.java');
  assert.match(lps, /isDisallowedAddress\(InetAddress a\)/);
  assert.match(lps, /ProxySsrfGuard\.validateUpstreamTarget\(/);
  assert.match(lps, /regionMatches\(true, 0, "#EXT-X-ENDLIST", 0, 14\)/);
  assert.match(lps, /regionMatches\(true, 0, "#EXT-X-PLAYLIST-TYPE:", 0, 21\)/);
  assert.doesNotMatch(lps, /toUpperCase\(Locale\.US\)\.startsWith\("#EXT-X-ENDLIST"\)/);
  assert.match(lps, /ManifestRewriter\.heightFromBandwidth\(bw, modernCodec\)/);
  assert.match(lps, /"\/api\/proxy"\.equals\(pathOnly\)/);
  assert.match(lps, /"\/api\/fetch"\.equals\(pathOnly\)/);
  assert.match(lps, /"\/api\/health"\.equals\(pathOnly\)/);
  assert.match(lps, /pathOnly\.startsWith\("\/stremio"\)/);

  const guard = java('ProxySsrfGuard.java');
  assert.match(guard, /b0 == 0 \|\| b0 == 127/);
  assert.match(guard, /b0 == 169 && b1 == 254/);
  assert.match(guard, /"fd00:ec2::254"/);
  assert.match(guard, /Blocked self-proxy port/);
  assert.match(guard, /DNS_SAFETY_CACHE/);

  const dl = java('NativeDownloader.java');
  assert.doesNotMatch(dl, /manifest\.split\("\\\\r\?\\\\n"\)/);
  assert.equal((dl.match(/ManifestRewriter\.LINE_SPLIT_RE\.split\(manifest\)/g) || []).length, 2);
});

test('Swift proxy stays structurally balanced and keeps optimized parsing + SSRF guards', () => {
  for (const f of ['LocalIosProxy.swift', 'NativeAvPlayer.swift']) {
    assertBalanced(swift(f), f, { swiftLang: true });
  }
  const proxy = swift('LocalIosProxy.swift');
  assert.match(proxy, /static func splitLines\(_ text: String\) -> \[Substring\]/);
  assert.doesNotMatch(proxy, /replacingOccurrences\(of: "\\r\\n", with: "\\n"\)/);
  assert.match(proxy, /let lines = Self\.splitLines\(text\)/);
  assert.match(proxy, /joined \+= "\\n"/);
  assert.match(proxy, /private static func sanitizeHeader\(_ val: String\) -> String/);
  assert.match(proxy, /out\.unicodeScalars\.append\(scalar\)/);
  assert.match(proxy, /fileprivate static func isAllowedUpstreamUrl\(/);
  assert.match(proxy, /private static let dnsCacheLock = NSLock\(\)/);
  assert.match(proxy, /isDisallowedIpv4Bytes/);
  assert.match(proxy, /Blocked|blocked/);

  const av = swift('NativeAvPlayer.swift');
  assert.doesNotMatch(av, /replacingOccurrences\(of: "\\r\\n", with: "\\n"\)/);
  assert.match(av, /for rawLine in LocalIosProxy\.splitLines\(text\)/);
  assert.match(av, /easyplay:av/);
  assert.match(av, /case "avPlay":/);
  assert.match(av, /case "avPrewarm":/);
  assert.match(av, /case "setNowPlaying":/);
});

test('Android native engine, ExoPlayer, updater and LAN/discovery contracts survive', () => {
  const engine = java('NativeSiteEngine.java');
  assert.match(engine, /static String buildAutoPlayJs\(/);
  assert.match(engine, /isDisallowedWebViewTarget/);
  assert.match(engine, /shouldBlockNavigationUrl/);
  assert.match(engine, /unpackDeanEdwards/);
  const exo = java('NativeExoPlayer.java');
  assert.match(exo, /public boolean load\(/);
  assert.match(exo, /easyplay:exo/);
  const main = java('MainActivity.java');
  assert.match(main, /_easyplay\._tcp/);
  assert.match(main, /isTrustedAppOrigin/);
  const updater = java('AppUpdater.java');
  assert.match(updater, /SHA-256/);
  const cast = java('NativeCast.java');
  assert.match(cast, /M-SEARCH/);
  assert.match(cast, /decodeCastMessage/);
});
