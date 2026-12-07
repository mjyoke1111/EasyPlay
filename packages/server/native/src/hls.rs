//! Single-pass Rust HLS (.m3u8) manifest URL rewriter & fused VOD/master extractor.
//!
//! Replaces JS `split()` + thousands of `new URL()` / `encodeURIComponent()` allocations
//! with a single-pass zero-regex byte/slice scanner using WHATWG-compatible URL resolution.

use crate::url_util::{
    extract_host, parse_base, push_encode_uri_component, resolve_abs_into, ParsedBase,
};

#[cfg(not(test))]
use napi_derive::napi;

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct RewriteExtractM3u8Result {
    pub rewritten: String,
    #[cfg_attr(not(test), napi(js_name = "initUrl"))]
    pub init_url: Option<String>,
    #[cfg_attr(not(test), napi(js_name = "segUrls"))]
    pub seg_urls: Vec<String>,
    #[cfg_attr(not(test), napi(js_name = "avgDurMs"))]
    pub avg_dur_ms: f64,
    #[cfg_attr(not(test), napi(js_name = "isVod"))]
    pub is_vod: bool,
    #[cfg_attr(not(test), napi(js_name = "isMaster"))]
    pub is_master: bool,
}

struct RewriteCtx<'a> {
    base: &'a ParsedBase,
    base_host: &'a str,
    tail_no_ck: &'a str,
    tail_with_ck: &'a str,
    has_ck: bool,
}

fn push_proxied(out: &mut String, raw: &str, ctx: &RewriteCtx<'_>, scratch: &mut String) -> bool {
    let resolved = if raw.trim().is_empty() {
        scratch.clear();
        scratch.push_str(&ctx.base.origin);
        scratch.push_str(&ctx.base.path);
        scratch.push_str(&ctx.base.query);
        true
    } else {
        resolve_abs_into(raw, ctx.base, scratch)
    };
    if !resolved {
        out.push_str(raw);
        return false;
    }
    let same_host = ctx.has_ck
        && !ctx.base_host.is_empty()
        && matches!(extract_host(scratch), Some(h) if h.eq_ignore_ascii_case(ctx.base_host));
    let tail = if same_host {
        ctx.tail_with_ck
    } else {
        ctx.tail_no_ck
    };
    out.push_str("/api/proxy?url=");
    push_encode_uri_component(out, scratch);
    out.push_str(tail);
    true
}

#[inline(always)]
fn starts_icase(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay[..needle.len()].eq_ignore_ascii_case(needle)
}

#[inline(always)]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn parse_tag_positive_f64(rest: &str) -> Option<f64> {
    let b = rest.as_bytes();
    let mut i = 0usize;
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    let start = i;
    let mut seen_digit = false;
    while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'.') {
        if b[i].is_ascii_digit() {
            seen_digit = true;
        }
        i += 1;
    }
    if !seen_digit {
        return None;
    }
    rest[start..i]
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v > 0.0)
}

#[inline]
fn find_uri_attr_icase(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    let mut i = start;
    while i + 5 <= len {
        if (bytes[i] | 0x20) == b'u'
            && (bytes[i + 1] | 0x20) == b'r'
            && (bytes[i + 2] | 0x20) == b'i'
            && bytes[i + 3] == b'='
            && bytes[i + 4] == b'"'
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

pub fn rewrite_m3u8_core(
    text: &str,
    base_url: &str,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
) -> String {
    let base = match parse_base(base_url) {
        Some(b) => b,
        None => return text.to_string(),
    };
    let ctx = RewriteCtx {
        base: &base,
        base_host,
        tail_no_ck,
        tail_with_ck,
        has_ck: tail_with_ck != tail_no_ck,
    };
    let cap = text
        .len()
        .saturating_mul(2)
        .min(text.len().saturating_add(16 * 1024 * 1024))
        .saturating_add(256);
    let mut out = String::with_capacity(cap);
    let mut scratch = String::with_capacity(256);
    let mut first = true;

    for raw_line in text.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        if trimmed.as_bytes()[0] == b'#' {
            let lb = line.as_bytes();
            if lb.contains(&b'"') {
                let mut cursor = 0usize;
                while let Some(attr_start) = find_uri_attr_icase(lb, cursor) {
                    let val_start = attr_start + 5;
                    if let Some(end_rel) = lb[val_start..].iter().position(|&c| c == b'"') {
                        let val_end = val_start + end_rel;
                        if val_end > val_start {
                            out.push_str(&line[cursor..attr_start]);
                            out.push_str("URI=\"");
                            push_proxied(&mut out, &line[val_start..val_end], &ctx, &mut scratch);
                            out.push('"');
                            cursor = val_end + 1;
                        } else {
                            out.push_str(&line[cursor..val_end + 1]);
                            cursor = val_end + 1;
                        }
                    } else {
                        break;
                    }
                }
                out.push_str(&line[cursor..]);
            } else {
                out.push_str(line);
            }
        } else {
            push_proxied(&mut out, trimmed, &ctx, &mut scratch);
        }
    }
    out
}

/// Fused single-pass HLS rewriter + VOD/master playlist metadata & segment extractor.
pub fn rewrite_and_extract_m3u8_core(
    text: &str,
    base_url: &str,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
    max_segs: Option<u32>,
) -> RewriteExtractM3u8Result {
    let max_segs_cap = match max_segs {
        Some(n) => n as usize,
        None => usize::MAX,
    };

    let base_opt = parse_base(base_url);
    let Some(base) = base_opt else {
        // Still extract VOD/master/duration flags even when base_url is unparseable
        let mut dur_sum = 0.0_f64;
        let mut dur_count = 0usize;
        let mut target_dur = 0.0_f64;
        let mut is_vod = false;
        let mut is_master = false;
        for raw_line in text.split('\n') {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let t0 = line.trim();
            let trimmed = t0.strip_prefix('\u{feff}').unwrap_or(t0);
            let tb = trimmed.as_bytes();
            if tb.first() == Some(&b'#') {
                if starts_icase(tb, b"#ext-x-endlist") && (tb.len() == 14 || !is_word_byte(tb[14]))
                {
                    is_vod = true;
                } else if starts_icase(tb, b"#ext-x-stream-inf")
                    && (tb.len() == 17 || !is_word_byte(tb[17]))
                {
                    is_master = true;
                } else if starts_icase(tb, b"#ext-x-playlist-type:")
                    && trimmed[21..].trim().eq_ignore_ascii_case("vod")
                {
                    is_vod = true;
                } else if starts_icase(tb, b"#extinf:") {
                    if let Some(v) = parse_tag_positive_f64(&trimmed[8..]) {
                        dur_sum += v;
                        dur_count += 1;
                    }
                } else if target_dur == 0.0 && starts_icase(tb, b"#ext-x-targetduration:") {
                    if let Some(v) = parse_tag_positive_f64(&trimmed[22..]) {
                        target_dur = v;
                    }
                }
            }
        }
        let avg_sec = if dur_count > 0 {
            dur_sum / (dur_count as f64)
        } else if target_dur > 0.0 {
            target_dur
        } else {
            4.0
        };
        return RewriteExtractM3u8Result {
            rewritten: text.to_string(),
            init_url: None,
            seg_urls: Vec::new(),
            avg_dur_ms: (avg_sec * 1000.0).round().clamp(1000.0, 30_000.0),
            is_vod,
            is_master,
        };
    };

    let ctx = RewriteCtx {
        base: &base,
        base_host,
        tail_no_ck,
        tail_with_ck,
        has_ck: tail_with_ck != tail_no_ck,
    };
    let cap = text
        .len()
        .saturating_mul(2)
        .min(text.len().saturating_add(16 * 1024 * 1024))
        .saturating_add(256);
    let mut out = String::with_capacity(cap);
    let mut scratch = String::with_capacity(256);
    let mut init_url: Option<String> = None;
    let mut seg_urls: Vec<String> = Vec::with_capacity(max_segs_cap.min(256));
    let mut dur_sum = 0.0_f64;
    let mut dur_count = 0usize;
    let mut target_dur = 0.0_f64;
    let mut is_vod = false;
    let mut is_master = false;
    let mut first = true;

    for raw_line in text.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        let tag_trimmed = trimmed.strip_prefix('\u{feff}').unwrap_or(trimmed);
        if tag_trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        let tb = tag_trimmed.as_bytes();
        if tb[0] == b'#' {
            let is_map_tag = init_url.is_none() && starts_icase(tb, b"#ext-x-map:");
            if !is_map_tag {
                if starts_icase(tb, b"#ext-x-endlist") && (tb.len() == 14 || !is_word_byte(tb[14]))
                {
                    is_vod = true;
                } else if starts_icase(tb, b"#ext-x-stream-inf")
                    && (tb.len() == 17 || !is_word_byte(tb[17]))
                {
                    is_master = true;
                } else if starts_icase(tb, b"#ext-x-playlist-type:")
                    && tag_trimmed[21..].trim().eq_ignore_ascii_case("vod")
                {
                    is_vod = true;
                } else if starts_icase(tb, b"#extinf:") {
                    if let Some(v) = parse_tag_positive_f64(&tag_trimmed[8..]) {
                        dur_sum += v;
                        dur_count += 1;
                    }
                } else if target_dur == 0.0 && starts_icase(tb, b"#ext-x-targetduration:") {
                    if let Some(v) = parse_tag_positive_f64(&tag_trimmed[22..]) {
                        target_dur = v;
                    }
                }
            }

            let lb = line.as_bytes();
            if lb.contains(&b'"') {
                let mut cursor = 0usize;
                while let Some(attr_start) = find_uri_attr_icase(lb, cursor) {
                    let val_start = attr_start + 5;
                    if let Some(end_rel) = lb[val_start..].iter().position(|&c| c == b'"') {
                        let val_end = val_start + end_rel;
                        if val_end > val_start {
                            out.push_str(&line[cursor..attr_start]);
                            out.push_str("URI=\"");
                            let ok = push_proxied(
                                &mut out,
                                &line[val_start..val_end],
                                &ctx,
                                &mut scratch,
                            );
                            if is_map_tag && ok && init_url.is_none() {
                                init_url = Some(scratch.clone());
                            }
                            out.push('"');
                            cursor = val_end + 1;
                        } else {
                            out.push_str(&line[cursor..val_end + 1]);
                            cursor = val_end + 1;
                        }
                    } else {
                        break;
                    }
                }
                out.push_str(&line[cursor..]);
            } else {
                out.push_str(line);
            }
        } else {
            let ok = push_proxied(&mut out, trimmed, &ctx, &mut scratch);
            if ok && seg_urls.len() < max_segs_cap {
                seg_urls.push(scratch.clone());
            }
        }
    }

    let avg_sec = if dur_count > 0 {
        dur_sum / (dur_count as f64)
    } else if target_dur > 0.0 {
        target_dur
    } else {
        4.0
    };
    let avg_dur_ms = (avg_sec * 1000.0).round().clamp(1000.0, 30_000.0);

    RewriteExtractM3u8Result {
        rewritten: out,
        init_url,
        seg_urls,
        avg_dur_ms,
        is_vod,
        is_master,
    }
}

#[cfg(not(test))]
#[napi(js_name = "rewriteM3u8Native")]
pub fn rewrite_m3u8_native(
    text: String,
    base_url: String,
    base_host: String,
    tail_no_ck: String,
    tail_with_ck: String,
) -> String {
    rewrite_m3u8_core(&text, &base_url, &base_host, &tail_no_ck, &tail_with_ck)
}

#[cfg(not(test))]
#[napi(js_name = "rewriteAndExtractM3u8Native")]
pub fn rewrite_and_extract_m3u8_native(
    text: String,
    base_url: String,
    base_host: String,
    tail_no_ck: String,
    tail_with_ck: String,
    max_segs: Option<u32>,
) -> RewriteExtractM3u8Result {
    rewrite_and_extract_m3u8_core(
        &text,
        &base_url,
        &base_host,
        &tail_no_ck,
        &tail_with_ck,
        max_segs,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_segments_keys_and_strips_cross_host_cookie() {
        let m3u8 = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"keys/enc.key\"\n#EXTINF:6,\nseg1.ts?t=1\n#EXTINF:6,\n../other/seg2.ts\n#EXTINF:6,\nhttps://other.cdn.net/seg3.ts\n";
        let out = rewrite_m3u8_core(
            m3u8,
            "https://cdn.example.com/hls/v1/master.m3u8",
            "cdn.example.com",
            "&ref=https%3A%2F%2Fsite.test",
            "&ref=https%3A%2F%2Fsite.test&ck=sid%3D9",
        );
        assert!(out.contains("URI=\"/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fv1%2Fkeys%2Fenc.key&ref=https%3A%2F%2Fsite.test&ck=sid%3D9\""));
        assert!(out.contains("\n/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fv1%2Fseg1.ts%3Ft%3D1&ref=https%3A%2F%2Fsite.test&ck=sid%3D9\n"));
        assert!(out.contains("\n/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fhls%2Fother%2Fseg2.ts&ref=https%3A%2F%2Fsite.test&ck=sid%3D9\n"));
        // Cross-host segment MUST NOT receive cookie tail
        assert!(out.contains(
            "\n/api/proxy?url=https%3A%2F%2Fother.cdn.net%2Fseg3.ts&ref=https%3A%2F%2Fsite.test\n"
        ));
        assert!(!out.contains("other.cdn.net%2Fseg3.ts&ref=https%3A%2F%2Fsite.test&ck="));
    }

    #[test]
    fn preserves_data_uris_and_root_relative_paths() {
        let m3u8 = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"data:text/plain;base64,AAAA\"\n/live/chunk.ts\n//mirror.test/a.ts\n";
        let out = rewrite_m3u8_core(m3u8, "https://a.test/dir/p.m3u8", "a.test", "", "");
        assert!(out.contains("URI=\"data:text/plain;base64,AAAA\""));
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fa.test%2Flive%2Fchunk.ts"));
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fmirror.test%2Fa.ts"));
    }

    #[test]
    fn handles_empty_and_invalid_base_url() {
        assert_eq!(
            rewrite_m3u8_core("", "https://a.test/p.m3u8", "a.test", "", ""),
            ""
        );
        let raw = "#EXTM3U\nseg.ts\n";
        assert_eq!(rewrite_m3u8_core(raw, "not-a-url", "", "", ""), raw);
    }

    #[test]
    fn handles_crlf_utf8_comments_and_multiple_uri_attrs() {
        let m3u8 = "#EXTM3U\r\n#EXT-X-MEDIA:NAME=\"日本語\",URI=\"sub/jp.m3u8\",ALT-URI=\"sub/alt.m3u8\"\r\nseg_東京.ts\r\n";
        let out = rewrite_m3u8_core(m3u8, "https://cdn.test/v1/master.m3u8", "cdn.test", "", "");
        assert!(!out.contains('\r'));
        assert!(out.contains("NAME=\"日本語\""));
        assert!(out.contains("URI=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fv1%2Fsub%2Fjp.m3u8\""));
        assert!(out.contains("URI=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fv1%2Fsub%2Falt.m3u8\""));
        assert!(out.contains(
            "/api/proxy?url=https%3A%2F%2Fcdn.test%2Fv1%2Fseg_%25E6%259D%25B1%25E4%25BA%25AC.ts"
        ));
    }

    #[test]
    fn handles_empty_uri_and_unclosed_quote_without_panic() {
        let m3u8 = "#EXTM3U\n#EXT-X-KEY:URI=\"\"\n#EXT-X-MAP:URI=\"unclosed_日本語\n";
        let out = rewrite_m3u8_core(m3u8, "https://cdn.test/m.m3u8", "cdn.test", "", "");
        assert!(out.contains("#EXT-X-KEY:URI=\"\""));
        assert!(out.contains("#EXT-X-MAP:URI=\"unclosed_日本語"));
    }

    #[test]
    fn handles_query_and_fragment_relative_segments() {
        let m3u8 = "#EXTM3U\n?part=2\n#comment\n  seg.ts  \n";
        let out = rewrite_m3u8_core(
            m3u8,
            "https://cdn.test/live/p.m3u8?k=1",
            "cdn.test",
            "&ref=a",
            "&ref=a",
        );
        assert!(
            out.contains("/api/proxy?url=https%3A%2F%2Fcdn.test%2Flive%2Fp.m3u8%3Fpart%3D2&ref=a")
        );
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fcdn.test%2Flive%2Fseg.ts&ref=a"));
    }

    #[test]
    fn rewrites_lowercase_and_mixed_case_uri_attributes() {
        let m3u8 = "#EXTM3U\n#EXT-X-MAP:uri=\"init/seg0.mp4\"\n#EXT-X-KEY:METHOD=AES-128,Uri=\"keys/k.bin\"\nseg1.m4s\n";
        let out = rewrite_m3u8_core(
            m3u8,
            "https://cdn.test/hls/play.m3u8",
            "cdn.test",
            "&ref=r",
            "&ref=r",
        );
        assert!(
            out.contains(
                "URI=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fhls%2Finit%2Fseg0.mp4&ref=r\""
            ),
            "got {out}"
        );
        assert!(
            out.contains(
                "URI=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fhls%2Fkeys%2Fk.bin&ref=r\""
            ),
            "got {out}"
        );
    }

    #[test]
    fn rewrite_and_extract_vod_manifest_with_init_avg_dur_and_max_segs() {
        let m3u8 = concat!(
            "#EXTM3U\r\n",
            "#EXT-X-TARGETDURATION:6\r\n",
            "#EXT-X-MAP:uri=\"init.mp4\"\r\n",
            "#EXTINF:4.5,\r\n",
            "seg1.m4s\r\n",
            "#EXTINF:5.5,\r\n",
            "seg2.m4s\r\n",
            "#EXTINF:5.0,\r\n",
            "https://other.cdn.net/seg3.m4s\r\n",
            "#EXT-X-ENDLIST\r\n"
        );
        let res = rewrite_and_extract_m3u8_core(
            m3u8,
            "https://cdn.test/v1/media.m3u8",
            "cdn.test",
            "&ref=x",
            "&ref=x&ck=s",
            Some(2),
        );
        assert_eq!(
            res.rewritten,
            rewrite_m3u8_core(
                m3u8,
                "https://cdn.test/v1/media.m3u8",
                "cdn.test",
                "&ref=x",
                "&ref=x&ck=s"
            )
        );
        assert_eq!(
            res.init_url.as_deref(),
            Some("https://cdn.test/v1/init.mp4")
        );
        assert_eq!(
            res.seg_urls,
            vec![
                "https://cdn.test/v1/seg1.m4s".to_string(),
                "https://cdn.test/v1/seg2.m4s".to_string(),
            ]
        );
        assert_eq!(res.avg_dur_ms, 5000.0);
        assert!(res.is_vod);
        assert!(!res.is_master);
    }

    #[test]
    fn rewrite_and_extract_master_live_and_edge_cases() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\n1080p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\n720p/index.m3u8\n";
        let mres = rewrite_and_extract_m3u8_core(
            master,
            "https://cdn.test/master.m3u8",
            "cdn.test",
            "",
            "",
            None,
        );
        assert!(mres.is_master);
        assert!(!mres.is_vod);
        assert_eq!(mres.init_url, None);
        assert_eq!(mres.avg_dur_ms, 4000.0);
        assert_eq!(
            mres.seg_urls,
            vec![
                "https://cdn.test/1080p/index.m3u8".to_string(),
                "https://cdn.test/720p/index.m3u8".to_string(),
            ]
        );

        // Zero max_segs, clamped durations, and invalid base_url never panic
        let huge_dur = "#EXTM3U\n#EXTINF:999.0,\nseg.ts\n#EXT-X-PLAYLIST-TYPE:VOD\n";
        let zres = rewrite_and_extract_m3u8_core(
            huge_dur,
            "https://cdn.test/p.m3u8",
            "cdn.test",
            "",
            "",
            Some(0),
        );
        assert!(zres.seg_urls.is_empty());
        assert_eq!(zres.avg_dur_ms, 30_000.0);
        assert!(zres.is_vod);

        let bad_base = rewrite_and_extract_m3u8_core(
            "#EXTM3U\n#EXTINF:0.1,\nseg.ts\n#EXT-X-ENDLIST",
            "not-a-url",
            "",
            "",
            "",
            None,
        );
        assert!(bad_base.seg_urls.is_empty());
        assert!(bad_base.is_vod);
        assert_eq!(bad_base.avg_dur_ms, 1000.0);
    }

    #[test]
    fn rewrite_and_extract_chaos_bom_duplicate_map_non_http_and_unclosed_quotes() {
        let chaos = concat!(
            "\u{feff}#EXTM3U\n",
            "#EXT-X-MAP:URI=\"data:video/mp4;base64,AAAA\"\n",
            "#EXT-X-MAP:uri=\"real/init.mp4\"\n",
            "#EXT-X-MAP:uri=\"second/init.mp4\"\n",
            "#EXT-X-KEY:METHOD=AES-128,uri=\"unclosed_日本語\n",
            "#EXTINF:not-a-number,\n",
            "#EXTINF:-5.0,\n",
            "#EXT-X-TARGETDURATION:8\n",
            "ftp://ignored.test/a.ts\n",
            "seg_a.ts\n",
            "   \u{feff}   \n",
            "seg_b.ts\n"
        );
        let res = rewrite_and_extract_m3u8_core(
            chaos,
            "https://cdn.test/live/p.m3u8",
            "cdn.test",
            "",
            "",
            None,
        );
        assert_eq!(
            res.init_url.as_deref(),
            Some("https://cdn.test/live/real/init.mp4")
        );
        assert_eq!(res.avg_dur_ms, 8000.0);
        assert!(!res.is_vod);
        assert!(!res.is_master);
        assert_eq!(
            res.seg_urls,
            vec![
                "https://cdn.test/live/seg_a.ts".to_string(),
                "https://cdn.test/live/seg_b.ts".to_string(),
            ]
        );
    }

    #[test]
    fn rewrite_and_extract_parity_with_rewrite_m3u8_across_100_synthetic_playlists() {
        for i in 0..100usize {
            let m3u8 = format!(
                "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:uri=\"init_{i}.mp4\"\n#EXTINF:{}.5,\nseg_{i}_0.m4s?tok={i}\n#EXTINF:{}.5,\nhttps://other.cdn.test/seg_{i}_1.m4s\n{}",
                2 + (i % 8),
                2 + (i % 8),
                if i % 2 == 0 { "#EXT-X-ENDLIST\n" } else { "" }
            );
            let a = rewrite_m3u8_core(
                &m3u8,
                "https://cdn.test/h/p.m3u8",
                "cdn.test",
                "&ref=a",
                "&ref=a&ck=1",
            );
            let b = rewrite_and_extract_m3u8_core(
                &m3u8,
                "https://cdn.test/h/p.m3u8",
                "cdn.test",
                "&ref=a",
                "&ref=a&ck=1",
                Some(10),
            );
            assert_eq!(a, b.rewritten);
            assert_eq!(b.is_vod, i % 2 == 0);
            assert_eq!(b.seg_urls.len(), 2);
            let expected_init = format!("https://cdn.test/h/init_{i}.mp4");
            assert_eq!(b.init_url.as_deref(), Some(expected_init.as_str()));
        }
    }
}
