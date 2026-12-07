//! Single-pass Rust HLS (.m3u8) manifest URL rewriter.
//!
//! Replaces JS `split()` + thousands of `new URL()` / `encodeURIComponent()` allocations
//! with a single-pass zero-regex byte/slice scanner using WHATWG-compatible URL resolution.

use crate::url_util::{extract_host, parse_base, push_encode_uri_component, resolve_abs_into, ParsedBase};

#[cfg(not(test))]
use napi_derive::napi;

fn push_proxied(
    out: &mut String,
    raw: &str,
    base: &ParsedBase,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
    has_ck: bool,
    scratch: &mut String,
) {
    let resolved = if raw.trim().is_empty() {
        scratch.clear();
        scratch.push_str(&base.origin);
        scratch.push_str(&base.path);
        scratch.push_str(&base.query);
        true
    } else {
        resolve_abs_into(raw, base, scratch)
    };
    if !resolved {
        out.push_str(raw);
        return;
    }
    let tail = if has_ck
        && !base_host.is_empty()
        && extract_host(scratch)
            .map(|h| h.eq_ignore_ascii_case(base_host))
            .unwrap_or(false)
    {
        tail_with_ck
    } else {
        tail_no_ck
    };
    out.push_str("/api/proxy?url=");
    push_encode_uri_component(out, scratch);
    out.push_str(tail);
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
    let has_ck = tail_with_ck != tail_no_ck;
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
            if line.contains("URI=\"") {
                let lb = line.as_bytes();
                let mut cursor = 0usize;
                while let Some(attr_start) = find_uri_attr_icase(lb, cursor) {
                    let val_start = attr_start + 5;
                    if let Some(end_rel) = lb[val_start..].iter().position(|&c| c == b'"') {
                        let val_end = val_start + end_rel;
                        if val_end > val_start {
                            out.push_str(&line[cursor..attr_start]);
                            out.push_str("URI=\"");
                            push_proxied(
                                &mut out,
                                &line[val_start..val_end],
                                &base,
                                base_host,
                                tail_no_ck,
                                tail_with_ck,
                                has_ck,
                                &mut scratch,
                            );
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
            push_proxied(
                &mut out,
                trimmed,
                &base,
                base_host,
                tail_no_ck,
                tail_with_ck,
                has_ck,
                &mut scratch,
            );
        }
    }
    out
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
        assert!(out.contains("\n/api/proxy?url=https%3A%2F%2Fother.cdn.net%2Fseg3.ts&ref=https%3A%2F%2Fsite.test\n"));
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
        assert_eq!(rewrite_m3u8_core("", "https://a.test/p.m3u8", "a.test", "", ""), "");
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
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fcdn.test%2Fv1%2Fseg_%25E6%259D%25B1%25E4%25BA%25AC.ts"));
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
        let out = rewrite_m3u8_core(m3u8, "https://cdn.test/live/p.m3u8?k=1", "cdn.test", "&ref=a", "&ref=a");
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fcdn.test%2Flive%2Fp.m3u8%3Fpart%3D2&ref=a"));
        assert!(out.contains("/api/proxy?url=https%3A%2F%2Fcdn.test%2Flive%2Fseg.ts&ref=a"));
    }
}
