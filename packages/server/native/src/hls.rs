//! Single-pass Rust HLS (.m3u8) manifest URL rewriter.
//!
//! Replaces JS `split()` + thousands of `new URL()` / `encodeURIComponent()` allocations
//! with a single-pass zero-regex byte/slice scanner.

#[cfg(not(test))]
use napi_derive::napi;

const HEX: &[u8; 16] = b"0123456789ABCDEF";

#[inline(always)]
fn is_uri_component_safe(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')')
}

fn push_encode_uri_component(out: &mut String, s: &str) {
    for &b in s.as_bytes() {
        if is_uri_component_safe(b) {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
}

struct ParsedBase<'a> {
    scheme: &'a str,    // "http" or "https"
    origin: &'a str,    // "https://host:port"
    dir_path: &'a str,  // "/a/b/"
}

fn parse_base(base_url: &str) -> Option<ParsedBase<'_>> {
    let scheme_end = base_url.find("://")?;
    let scheme = &base_url[..scheme_end];
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let after_scheme = scheme_end + 3;
    let rest = &base_url[after_scheme..];
    let path_rel = rest.find(|c| c == '/' || c == '?' || c == '#').unwrap_or(rest.len());
    let origin_end = after_scheme + path_rel;
    let origin = &base_url[..origin_end];

    let after_origin = &base_url[origin_end..];
    let path_only_end = after_origin.find(|c| c == '?' || c == '#').unwrap_or(after_origin.len());
    let path_only = &after_origin[..path_only_end];
    let dir_path = if path_only.is_empty() {
        "/"
    } else if let Some(slash) = path_only.rfind('/') {
        &path_only[..=slash]
    } else {
        "/"
    };
    Some(ParsedBase { scheme, origin, dir_path })
}

fn normalize_path(raw: &str) -> String {
    if !raw.contains("/.") && !raw.ends_with("/.") && !raw.ends_with("/..") {
        return raw.to_string();
    }
    let trailing_slash = raw.ends_with('/') || raw.ends_with("/.") || raw.ends_with("/..");
    let mut segs: Vec<&str> = Vec::with_capacity(16);
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segs.pop();
            }
            other => segs.push(other),
        }
    }
    let mut out = String::with_capacity(raw.len() + 1);
    out.push('/');
    for (i, s) in segs.iter().enumerate() {
        if i > 0 {
            out.push('/');
        }
        out.push_str(s);
    }
    if trailing_slash && out.len() > 1 && !out.ends_with('/') {
        out.push('/');
    }
    out
}

fn extract_host(url: &str) -> Option<&str> {
    let scheme_end = url.find("://")?;
    let rest = &url[scheme_end + 3..];
    let auth_end = rest.find(|c| c == '/' || c == '?' || c == '#').unwrap_or(rest.len());
    let auth = &rest[..auth_end];
    let host_port = match auth.rfind('@') {
        Some(at) => &auth[at + 1..],
        None => auth,
    };
    if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        Some(&host_port[..=close])
    } else {
        Some(host_port.split(':').next().unwrap_or(host_port))
    }
}

fn resolve_abs<'a>(raw: &str, base: &ParsedBase<'a>, buf: &mut String) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    buf.clear();
    // Already http:// or https://
    if trimmed.len() > 8 {
        let b = trimmed.as_bytes();
        if (b[0] | 0x20) == b'h'
            && (b[1] | 0x20) == b't'
            && (b[2] | 0x20) == b't'
            && (b[3] | 0x20) == b'p'
        {
            if trimmed[4..].starts_with("://") || ((b[4] | 0x20) == b's' && trimmed[5..].starts_with("://")) {
                // Strip fragment if present
                let clean = trimmed.split('#').next().unwrap_or(trimmed);
                buf.push_str(clean);
                return true;
            }
        }
    }
    // Reject non-http schemes like data:, blob:, javascript:
    if let Some(colon) = trimmed.find(':') {
        let before = &trimmed[..colon];
        if !before.is_empty()
            && !before.contains('/')
            && !before.contains('?')
            && !before.contains('#')
            && before.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))
        {
            return false;
        }
    }
    let clean = trimmed.split('#').next().unwrap_or(trimmed);
    if let Some(proto_rel) = clean.strip_prefix("//") {
        buf.push_str(base.scheme);
        buf.push_str("://");
        buf.push_str(proto_rel);
        return true;
    }
    if clean.starts_with('/') {
        let q_idx = clean.find('?').unwrap_or(clean.len());
        let norm = normalize_path(&clean[..q_idx]);
        buf.push_str(base.origin);
        buf.push_str(&norm);
        buf.push_str(&clean[q_idx..]);
        return true;
    }
    if clean.starts_with('?') {
        buf.push_str(base.origin);
        buf.push_str(base.dir_path);
        buf.push_str(clean);
        return true;
    }
    let q_idx = clean.find('?').unwrap_or(clean.len());
    let mut joined = String::with_capacity(base.dir_path.len() + q_idx);
    joined.push_str(base.dir_path);
    joined.push_str(&clean[..q_idx]);
    let norm = normalize_path(&joined);
    buf.push_str(base.origin);
    buf.push_str(&norm);
    buf.push_str(&clean[q_idx..]);
    true
}

fn push_proxied(
    out: &mut String,
    raw: &str,
    base: &ParsedBase<'_>,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
    has_ck: bool,
    scratch: &mut String,
) {
    if !resolve_abs(raw, base, scratch) {
        out.push_str(raw);
        return;
    }
    let tail = if has_ck
        && !base_host.is_empty()
        && extract_host(scratch).map(|h| h.eq_ignore_ascii_case(base_host)).unwrap_or(false)
    {
        tail_with_ck
    } else {
        tail_no_ck
    };
    out.push_str("/api/proxy?url=");
    push_encode_uri_component(out, scratch);
    out.push_str(tail);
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
    let mut out = String::with_capacity(text.len() * 2 + 256);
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
                let mut cursor = 0usize;
                while let Some(rel) = line[cursor..].find("URI=\"") {
                    let attr_start = cursor + rel;
                    let val_start = attr_start + 5;
                    if let Some(end_rel) = line[val_start..].find('"') {
                        let val_end = val_start + end_rel;
                        out.push_str(&line[cursor..val_start]);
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
}
