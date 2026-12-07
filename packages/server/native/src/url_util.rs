//! Fast, zero-dependency WHATWG-compatible HTTP(S) URL resolver and encoder.

const HEX: &[u8; 16] = b"0123456789ABCDEF";

/// 256-byte LUT: `1` for bytes safe in `encodeURIComponent`, `0` if percent-encoding is required.
const URI_SAFE_LUT: [u8; 256] = {
    let mut lut = [0u8; 256];
    let mut i = 0usize;
    while i < 256 {
        let b = i as u8;
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            lut[i] = 1;
        }
        i += 1;
    }
    lut
};

/// 256-byte LUT: `1` for bytes safe in WHATWG URL path segments, `0` if percent-encoding is required.
const PATH_SAFE_LUT: [u8; 256] = {
    let mut lut = [0u8; 256];
    let mut i = 0usize;
    while i < 256 {
        let b = i as u8;
        if b > 0x20
            && b <= 0x7e
            && !matches!(b, b'"' | b'#' | b'<' | b'>' | b'?' | b'`' | b'{' | b'}')
        {
            lut[i] = 1;
        }
        i += 1;
    }
    lut
};

#[inline(always)]
pub fn is_uri_component_safe(b: u8) -> bool {
    URI_SAFE_LUT[b as usize] != 0
}

pub fn push_encode_uri_component(out: &mut String, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut run = 0usize;
    let mut i = 0usize;
    while i < len {
        let b = bytes[i];
        if !is_uri_component_safe(b) {
            if i > run {
                out.push_str(&s[run..i]);
            }
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
            i += 1;
            run = i;
        } else {
            i += 1;
        }
    }
    if run < len {
        out.push_str(&s[run..]);
    }
}

pub struct ParsedBase {
    pub scheme: &'static str, // "http" or "https"
    pub origin: String,       // "https://host[:port]" (normalized, lowercase host, no default port)
    pub path: String,         // "/a/b/file.mpd" (normalized)
    pub dir_path: String,     // "/a/b/"
    pub query: String,        // "?foo=1" or ""
}

fn trim_c0_space(s: &str) -> &str {
    s.trim_matches(|c: char| (c as u32) <= 0x20)
}

fn push_pct_byte(out: &mut String, b: u8) {
    out.push('%');
    out.push(HEX[(b >> 4) as usize] as char);
    out.push(HEX[(b & 0x0f) as usize] as char);
}

fn encode_path_into(out: &mut String, path: &str) {
    let bytes = path.as_bytes();
    let len = bytes.len();
    let mut run = 0usize;
    let mut i = 0usize;
    while i < len {
        let b = bytes[i];
        if PATH_SAFE_LUT[b as usize] == 0 {
            if i > run {
                out.push_str(&path[run..i]);
            }
            push_pct_byte(out, b);
            i += 1;
            run = i;
        } else {
            i += 1;
        }
    }
    if run < len {
        out.push_str(&path[run..]);
    }
}

fn encode_query_into(out: &mut String, query: &str) {
    for &b in query.as_bytes() {
        // WHATWG special-query percent-encode set (after '?')
        if b <= 0x20 || b > 0x7e || matches!(b, b'"' | b'#' | b'\'' | b'<' | b'>') {
            push_pct_byte(out, b);
        } else {
            out.push(b as char);
        }
    }
}

fn encode_fragment_into(out: &mut String, frag: &str) {
    for &b in frag.as_bytes() {
        // WHATWG fragment percent-encode set (after '#')
        if b <= 0x20 || b > 0x7e || matches!(b, b'"' | b'<' | b'>' | b'`') {
            push_pct_byte(out, b);
        } else {
            out.push(b as char);
        }
    }
}

#[inline]
fn has_dot_segments(raw: &str) -> bool {
    raw.contains("/.")
        || raw.starts_with("./")
        || raw.starts_with("../")
        || raw == "."
        || raw == ".."
}

/// Normalize a URL path directly into `out` with a zero-allocation fast path when `!has_dots`.
pub fn normalize_path_into(raw: &str, out: &mut String) {
    if raw.is_empty() {
        out.push('/');
        return;
    }
    if !has_dot_segments(raw) && raw.starts_with('/') {
        encode_path_into(out, raw);
        return;
    }
    let trailing_slash = raw.ends_with('/')
        || raw.ends_with("/.")
        || raw.ends_with("/..")
        || raw == "."
        || raw == "..";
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
    let start_len = out.len();
    out.push('/');
    for (i, s) in segs.iter().enumerate() {
        if i > 0 {
            out.push('/');
        }
        encode_path_into(out, s);
    }
    if trailing_slash && (out.len() - start_len) > 1 && !out.ends_with('/') {
        out.push('/');
    }
}

pub fn normalize_path(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().saturating_add(2));
    normalize_path_into(raw, &mut out);
    out
}

/// Normalize an authority (`[userinfo@]host[:port]`) for `http` or `https`.
/// Returns `None` if host is empty or contains illegal characters/invalid port.
fn normalize_authority(scheme: &str, auth: &str, out: &mut String) -> bool {
    if auth.is_empty() {
        return false;
    }
    let (userinfo, hostport) = match auth.rfind('@') {
        Some(at) => (Some(&auth[..at]), &auth[at + 1..]),
        None => (None, auth),
    };
    if hostport.is_empty() {
        return false;
    }
    let (host, port) = if hostport.starts_with('[') {
        let close = match hostport.find(']') {
            Some(c) => c,
            None => return false,
        };
        let h = &hostport[..=close];
        let rest = &hostport[close + 1..];
        let p = if rest.is_empty() {
            ""
        } else if let Some(after_colon) = rest.strip_prefix(':') {
            after_colon
        } else {
            return false;
        };
        (h, p)
    } else if let Some(colon) = hostport.find(':') {
        (&hostport[..colon], &hostport[colon + 1..])
    } else {
        (hostport, "")
    };

    if host.is_empty() {
        return false;
    }
    // Reject obvious invalid host chars (whitespace, control, forbidden host code points)
    if host.bytes().any(|b| {
        b <= 0x20
            || matches!(
                b,
                b'#' | b'/' | b'<' | b'>' | b'?' | b'@' | b'\\' | b'^' | b'|' | b'"'
            )
    }) {
        return false;
    }
    // Validate port if present
    let port_norm: Option<u16> = if port.is_empty() {
        None
    } else {
        if !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        match port.parse::<u16>() {
            Ok(p) => {
                if (scheme == "http" && p == 80) || (scheme == "https" && p == 443) {
                    None
                } else {
                    Some(p)
                }
            }
            Err(_) => return false,
        }
    };

    out.push_str(scheme);
    out.push_str("://");
    if let Some(ui) = userinfo {
        out.push_str(ui);
        out.push('@');
    }
    if host.is_ascii() {
        for b in host.bytes() {
            out.push(b.to_ascii_lowercase() as char);
        }
    } else {
        out.push_str(&host.to_lowercase());
    }
    if let Some(p) = port_norm {
        out.push(':');
        out.push_str(&p.to_string());
    }
    true
}

fn split_path_query_frag(s: &str) -> (&str, &str, &str) {
    let hash = s.find('#');
    let (before_hash, frag) = match hash {
        Some(h) => (&s[..h], &s[h..]),
        None => (s, ""),
    };
    let q = before_hash.find('?');
    let (path, query) = match q {
        Some(qi) => (&before_hash[..qi], &before_hash[qi..]),
        None => (before_hash, ""),
    };
    (path, query, frag)
}

fn append_query_frag(out: &mut String, query: &str, frag: &str) {
    if !query.is_empty() {
        out.push('?');
        encode_query_into(out, &query[1..]);
    }
    if !frag.is_empty() {
        out.push('#');
        encode_fragment_into(out, &frag[1..]);
    }
}

pub fn parse_base(base_url: &str) -> Option<ParsedBase> {
    let s = trim_c0_space(base_url);
    let scheme_end = s.find("://")?;
    let raw_scheme = &s[..scheme_end];
    let scheme: &'static str = if raw_scheme.eq_ignore_ascii_case("https") {
        "https"
    } else if raw_scheme.eq_ignore_ascii_case("http") {
        "http"
    } else {
        return None;
    };
    let rest = &s[scheme_end + 3..];
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let auth = &rest[..auth_end];
    let mut origin = String::with_capacity(scheme.len() + 3 + auth.len());
    if !normalize_authority(scheme, auth, &mut origin) {
        return None;
    }

    let (raw_path, raw_query, _frag) = split_path_query_frag(&rest[auth_end..]);
    let path = normalize_path(raw_path);
    let dir_path = match path.rfind('/') {
        Some(idx) => path[..=idx].to_string(),
        None => "/".to_string(),
    };
    let mut query = String::new();
    if !raw_query.is_empty() {
        query.push('?');
        encode_query_into(&mut query, &raw_query[1..]);
    }
    Some(ParsedBase {
        scheme,
        origin,
        path,
        dir_path,
        query,
    })
}

pub fn extract_host(url: &str) -> Option<&str> {
    let scheme_end = url.find("://")?;
    let rest = &url[scheme_end + 3..];
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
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

/// Resolve `raw` against `base` into `out` (clearing `out` first).
/// Returns `true` if it resolves to a valid `http://` or `https://` URL.
pub fn resolve_abs_into(raw: &str, base: &ParsedBase, out: &mut String) -> bool {
    let trimmed = trim_c0_space(raw);
    if trimmed.is_empty() {
        return false;
    }
    out.clear();

    // Check for explicit scheme: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":"
    if let Some(colon) = trimmed.find(':') {
        let before = &trimmed[..colon];
        if !before.is_empty()
            && before.as_bytes()[0].is_ascii_alphabetic()
            && before
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            let scheme: &'static str = if before.eq_ignore_ascii_case("https") {
                "https"
            } else if before.eq_ignore_ascii_case("http") {
                "http"
            } else {
                return false;
            };
            let after_colon = &trimmed[colon + 1..];
            if let Some(rest) = after_colon.strip_prefix("//") {
                let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
                if !normalize_authority(scheme, &rest[..auth_end], out) {
                    return false;
                }
                let (p, q, f) = split_path_query_frag(&rest[auth_end..]);
                normalize_path_into(p, out);
                append_query_frag(out, q, f);
                return true;
            }
            // Same-scheme relative reference like "https:seg.m4s"
            if scheme == base.scheme {
                return resolve_relative_part(after_colon, base, out);
            }
            return false;
        }
    }

    if let Some(proto_rel) = trimmed.strip_prefix("//") {
        let auth_end = proto_rel.find(['/', '?', '#']).unwrap_or(proto_rel.len());
        if !normalize_authority(base.scheme, &proto_rel[..auth_end], out) {
            return false;
        }
        let (p, q, f) = split_path_query_frag(&proto_rel[auth_end..]);
        normalize_path_into(p, out);
        append_query_frag(out, q, f);
        return true;
    }

    resolve_relative_part(trimmed, base, out)
}

fn resolve_relative_part(rel: &str, base: &ParsedBase, out: &mut String) -> bool {
    if rel.starts_with('/') {
        let (p, q, f) = split_path_query_frag(rel);
        out.push_str(&base.origin);
        normalize_path_into(p, out);
        append_query_frag(out, q, f);
        return true;
    }
    if rel.starts_with('?') {
        let (_p, q, f) = split_path_query_frag(rel);
        out.push_str(&base.origin);
        out.push_str(&base.path);
        append_query_frag(out, q, f);
        return true;
    }
    if let Some(frag) = rel.strip_prefix('#') {
        out.push_str(&base.origin);
        out.push_str(&base.path);
        out.push_str(&base.query);
        out.push('#');
        encode_fragment_into(out, frag);
        return true;
    }
    let (p, q, f) = split_path_query_frag(rel);
    if !p.starts_with('.') && !p.contains("/.") {
        // Zero-alloc fast path: `base.dir_path` is already normalized and percent-encoded
        out.push_str(&base.origin);
        out.push_str(&base.dir_path);
        encode_path_into(out, p);
        append_query_frag(out, q, f);
        return true;
    }
    let mut joined = String::with_capacity(base.dir_path.len() + p.len());
    joined.push_str(&base.dir_path);
    joined.push_str(p);
    out.push_str(&base.origin);
    normalize_path_into(&joined, out);
    append_query_frag(out, q, f);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_standard_and_edge_urls() {
        let base = parse_base("https://CDN.Example.COM:443/dash/v1/manifest.mpd?auth=1").unwrap();
        assert_eq!(base.origin, "https://cdn.example.com");
        assert_eq!(base.path, "/dash/v1/manifest.mpd");
        assert_eq!(base.dir_path, "/dash/v1/");

        let mut out = String::new();
        assert!(resolve_abs_into("seg_1.m4s", &base, &mut out));
        assert_eq!(out, "https://cdn.example.com/dash/v1/seg_1.m4s");

        assert!(resolve_abs_into("../audio/init.mp4", &base, &mut out));
        assert_eq!(out, "https://cdn.example.com/dash/audio/init.mp4");

        assert!(resolve_abs_into("?token=2", &base, &mut out));
        assert_eq!(out, "https://cdn.example.com/dash/v1/manifest.mpd?token=2");

        assert!(resolve_abs_into("https://other.cdn.net", &base, &mut out));
        assert_eq!(out, "https://other.cdn.net/");

        assert!(resolve_abs_into(
            "//mirror.test:8443/a/../b.m4s",
            &base,
            &mut out
        ));
        assert_eq!(out, "https://mirror.test:8443/b.m4s");

        assert!(!resolve_abs_into(
            "data:text/plain;base64,AAAA",
            &base,
            &mut out
        ));
        assert!(!resolve_abs_into("ftp://files.test/a.mp4", &base, &mut out));
    }

    #[test]
    fn handles_ipv6_userinfo_and_unicode_hosts_without_mojibake() {
        let base = parse_base("http://user:pass@[::1]:80/live/master.m3u8").unwrap();
        assert_eq!(base.origin, "http://user:pass@[::1]");
        assert_eq!(extract_host(&base.origin), Some("[::1]"));

        let mut out = String::new();
        assert!(resolve_abs_into(
            "https://München.DE/stream/seg.ts",
            &base,
            &mut out
        ));
        assert_eq!(out, "https://münchen.de/stream/seg.ts");
        assert_eq!(extract_host(&out), Some("münchen.de"));
    }

    #[test]
    fn rejects_malformed_ports_and_invalid_bases() {
        assert!(parse_base("").is_none());
        assert!(parse_base("ftp://example.com/a").is_none());
        assert!(parse_base("https://example.com:99999/a").is_none());
        assert!(parse_base("https://example.com:abc/a").is_none());
        assert!(parse_base("https://bad host/a").is_none());
        assert!(parse_base("https://[::1/a").is_none());

        let base = parse_base("https://example.com/a/b.m3u8").unwrap();
        let mut out = String::new();
        assert!(!resolve_abs_into("   ", &base, &mut out));
        assert!(!resolve_abs_into("javascript:alert(1)", &base, &mut out));
    }

    #[test]
    fn normalize_path_into_and_uri_lut_handle_fast_dots_and_utf8() {
        let mut buf = String::from("https://cdn.test");
        normalize_path_into("/a/b/c.ts", &mut buf);
        assert_eq!(buf, "https://cdn.test/a/b/c.ts");

        buf.truncate("https://cdn.test".len());
        normalize_path_into("/a/b/../c/./", &mut buf);
        assert_eq!(buf, "https://cdn.test/a/c/");

        buf.truncate("https://cdn.test".len());
        normalize_path_into("/..", &mut buf);
        assert_eq!(buf, "https://cdn.test/");

        let mut enc = String::new();
        push_encode_uri_component(&mut enc, "abc-_.!~*'()日本語/path?x=1&y=2");
        assert_eq!(
            enc,
            "abc-_.!~*'()%E6%97%A5%E6%9C%AC%E8%AA%9E%2Fpath%3Fx%3D1%26y%3D2"
        );
    }
}
