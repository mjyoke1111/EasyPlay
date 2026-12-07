//! Single-pass zero-regex Rust DASH (.mpd) manifest URL rewriter.
//!
//! Exact parity with `rewriteMpd` in `packages/server/src/proxy.ts`:
//! - Resolves `<BaseURL>` (stripping trailing-slash directory BaseURLs while
//!   using the first valid BaseURL as `effectiveBase` for template attributes)
//! - Rewrites `initialization`, `media`, `sourceURL`, and `xlink:href` attributes
//! - Preserves DASH template variables (`$Number$`, `$RepresentationID$`, `$Time%05d$`, etc.)
//! - Strips cookies on cross-host URLs (`host !== baseHost`)
//! - XML-escapes `&` to `&amp;` in emitted proxy URLs

use crate::url_util::{
    extract_host, parse_base, push_encode_uri_component, resolve_abs_into, ParsedBase,
};

#[cfg(not(test))]
use napi_derive::napi;

#[inline(always)]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline(always)]
fn is_dash_tmpl_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'%' | b'-')
}

#[inline(always)]
fn is_js_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

#[inline]
fn starts_with_icase(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay[..needle.len()].eq_ignore_ascii_case(needle)
}

fn unescape_amp_into(raw: &str, out: &mut String) {
    out.clear();
    if !raw.as_bytes().contains(&b'&') {
        out.push_str(raw);
        return;
    }
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i + 4 < len {
        if bytes[i] == b'&' && starts_with_icase(&bytes[i..], b"&amp;") {
            out.push_str(&raw[copy_from..i]);
            out.push('&');
            i += 5;
            copy_from = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&raw[copy_from..]);
}

/// Match `<BaseURL\b([^>]*)>([^<]+)</BaseURL>` case-insensitively starting at `bytes[pos] == b'<'`.
/// Returns `(attrs_slice, inner_slice, tag_end_offset)`.
fn match_base_url_tag(text: &str, pos: usize) -> Option<(&str, &str, usize)> {
    let bytes = text.as_bytes();
    let rest = &bytes[pos..];
    if rest.len() < 19 || rest[0] != b'<' || !starts_with_icase(&rest[1..], b"baseurl") {
        return None;
    }
    // `\b` after `BaseURL`: next byte must not be a word byte
    if is_word_byte(rest[8]) {
        return None;
    }
    // Find closing `>` of opening tag
    let gt_rel = rest[8..].iter().position(|&b| b == b'>')?;
    let attrs_start = pos + 8;
    let attrs_end = attrs_start + gt_rel;
    let inner_start = attrs_end + 1;
    // Find `<` ending inner text (must be non-empty `[^<]+`)
    let lt_rel = bytes[inner_start..].iter().position(|&b| b == b'<')?;
    if lt_rel == 0 {
        return None;
    }
    let inner_end = inner_start + lt_rel;
    let close = &bytes[inner_end..];
    if close.len() < 10 || !starts_with_icase(close, b"</baseurl>") {
        return None;
    }
    Some((
        &text[attrs_start..attrs_end],
        &text[inner_start..inner_end],
        inner_end + 10,
    ))
}

fn find_first_base_url(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let rel = bytes[pos..].iter().position(|&b| b == b'<')?;
        let at = pos + rel;
        if let Some((_attrs, inner, _end)) = match_base_url_tag(text, at) {
            return Some(inner);
        }
        pos = at + 1;
    }
    None
}

fn push_xml_escaped_tail(out: &mut String, tail: &str) {
    if !tail.as_bytes().contains(&b'&') {
        out.push_str(tail);
        return;
    }
    let mut copy_from = 0usize;
    for (i, &b) in tail.as_bytes().iter().enumerate() {
        if b == b'&' {
            out.push_str(&tail[copy_from..i]);
            out.push_str("&amp;");
            copy_from = i + 1;
        }
    }
    out.push_str(&tail[copy_from..]);
}

struct Scratch {
    unescaped: String,
    masked: String,
    resolved: String,
    proxied: String,
    tokens: Vec<(usize, usize)>, // slices into `unescaped`
}

impl Scratch {
    fn new() -> Self {
        Self {
            unescaped: String::with_capacity(256),
            masked: String::with_capacity(256),
            resolved: String::with_capacity(256),
            proxied: String::with_capacity(512),
            tokens: Vec::with_capacity(8),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn push_proxy_dash_url(
    out: &mut String,
    raw: &str,
    base_for_url: &ParsedBase,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
    has_ck: bool,
    sc: &mut Scratch,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("/api/proxy")
        || trimmed.starts_with('#')
        || starts_with_icase(trimmed.as_bytes(), b"data:")
    {
        out.push_str(raw);
        return;
    }

    unescape_amp_into(trimmed, &mut sc.unescaped);
    sc.tokens.clear();
    sc.masked.clear();

    // Mask `$[A-Za-z0-9_%-]+$` placeholders so URL resolution & encodeURIComponent preserve them.
    let ubytes = sc.unescaped.as_bytes();
    let ulen = ubytes.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < ulen {
        if ubytes[i] == b'$' {
            let mut j = i + 1;
            while j < ulen && is_dash_tmpl_char(ubytes[j]) {
                j += 1;
            }
            if j > i + 1 && j < ulen && ubytes[j] == b'$' {
                sc.masked.push_str(&sc.unescaped[copy_from..i]);
                let id = sc.tokens.len();
                sc.tokens.push((i, j + 1));
                sc.masked.push_str("EPDASHTMPL");
                push_usize(&mut sc.masked, id);
                sc.masked.push_str("EP");
                i = j + 1;
                copy_from = i;
                continue;
            }
        }
        i += 1;
    }
    sc.masked.push_str(&sc.unescaped[copy_from..]);

    if !resolve_abs_into(&sc.masked, base_for_url, &mut sc.resolved) {
        out.push_str(raw);
        return;
    }

    let same_host = has_ck
        && !base_host.is_empty()
        && matches!(extract_host(&sc.resolved), Some(h) if h.eq_ignore_ascii_case(base_host));
    let tail = if same_host { tail_with_ck } else { tail_no_ck };

    if sc.tokens.is_empty() {
        out.push_str("/api/proxy?url=");
        push_encode_uri_component(out, &sc.resolved);
        push_xml_escaped_tail(out, tail);
        return;
    }

    // Encode into scratch then unmask tokens & XML-escape `&`.
    sc.proxied.clear();
    sc.proxied.push_str("/api/proxy?url=");
    push_encode_uri_component(&mut sc.proxied, &sc.resolved);
    sc.proxied.push_str(tail);

    let pbytes = sc.proxied.as_bytes();
    let plen = pbytes.len();
    let mut p = 0usize;
    let mut p_copy = 0usize;
    while p < plen {
        if pbytes[p] == b'E' && p + 12 < plen && &pbytes[p..p + 10] == b"EPDASHTMPL" {
            let mut d = p + 10;
            let mut idx = 0usize;
            let mut has_digits = false;
            while d < plen && pbytes[d].is_ascii_digit() {
                idx = idx
                    .saturating_mul(10)
                    .saturating_add((pbytes[d] - b'0') as usize);
                d += 1;
                has_digits = true;
            }
            if has_digits && d + 1 < plen && &pbytes[d..d + 2] == b"EP" && idx < sc.tokens.len() {
                push_xml_escaped_tail(out, &sc.proxied[p_copy..p]);
                let (ts, te) = sc.tokens[idx];
                // Tokens match `$[A-Za-z0-9_%-]+$` so they never contain `&`.
                out.push_str(&sc.unescaped[ts..te]);
                p = d + 2;
                p_copy = p;
                continue;
            }
        }
        p += 1;
    }
    push_xml_escaped_tail(out, &sc.proxied[p_copy..]);
}

#[inline]
fn push_usize(out: &mut String, mut n: usize) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut i = 20;
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    for &b in &buf[i..] {
        out.push(b as char);
    }
}

/// Try to match `\b(initialization|media|sourceURL|xlink:href)\s*=\s*"([^"]+)"` at `pos`.
/// Returns `(attr_slice, val_slice, end_pos_after_closing_quote)`.
fn match_dash_attr(text: &str, pos: usize) -> Option<(&str, &str, usize)> {
    let bytes = text.as_bytes();
    if pos > 0 && is_word_byte(bytes[pos - 1]) {
        return None;
    }
    let rest = &bytes[pos..];
    let attr_len = match rest[0] | 0x20 {
        b'i' if starts_with_icase(rest, b"initialization") => 14,
        b'm' if starts_with_icase(rest, b"media") => 5,
        b's' if starts_with_icase(rest, b"sourceurl") => 9,
        b'x' if starts_with_icase(rest, b"xlink:href") => 10,
        _ => return None,
    };
    let mut i = pos + attr_len;
    let len = bytes.len();
    while i < len && is_js_space(bytes[i]) {
        i += 1;
    }
    if i >= len || bytes[i] != b'=' {
        return None;
    }
    i += 1;
    while i < len && is_js_space(bytes[i]) {
        i += 1;
    }
    if i >= len || bytes[i] != b'"' {
        return None;
    }
    let val_start = i + 1;
    let q_rel = bytes[val_start..].iter().position(|&b| b == b'"')?;
    if q_rel == 0 {
        return None;
    }
    let val_end = val_start + q_rel;
    Some((
        &text[pos..pos + attr_len],
        &text[val_start..val_end],
        val_end + 1,
    ))
}

#[allow(clippy::too_many_arguments)]
fn rewrite_attrs_slice(
    out: &mut String,
    slice: &str,
    effective_base: &ParsedBase,
    base_host: &str,
    tail_no_ck: &str,
    tail_with_ck: &str,
    has_ck: bool,
    sc: &mut Scratch,
) {
    let bytes = slice.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut copy_from = 0usize;
    while pos < len {
        let lower = bytes[pos] | 0x20;
        if matches!(lower, b'i' | b'm' | b's' | b'x') {
            if let Some((attr, val, end_pos)) = match_dash_attr(slice, pos) {
                out.push_str(&slice[copy_from..pos]);
                out.push_str(attr);
                out.push_str("=\"");
                push_proxy_dash_url(
                    out,
                    val,
                    effective_base,
                    base_host,
                    tail_no_ck,
                    tail_with_ck,
                    has_ck,
                    sc,
                );
                out.push('"');
                pos = end_pos;
                copy_from = pos;
                continue;
            }
        }
        pos += 1;
    }
    out.push_str(&slice[copy_from..]);
}

pub fn rewrite_mpd_core(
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
    let mut sc = Scratch::new();

    // Determine effectiveBase from the first <BaseURL> element if valid.
    let mut effective_base_owned: Option<ParsedBase> = None;
    if let Some(first_inner) = find_first_base_url(text) {
        unescape_amp_into(first_inner.trim(), &mut sc.unescaped);
        if resolve_abs_into(&sc.unescaped, &base, &mut sc.resolved) {
            effective_base_owned = parse_base(&sc.resolved);
        }
    }
    let effective_base = effective_base_owned.as_ref().unwrap_or(&base);

    let cap = text
        .len()
        .saturating_add((text.len() / 2).min(16 * 1024 * 1024))
        .saturating_add(256);
    let mut out = String::with_capacity(cap);
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut copy_from = 0usize;

    while pos < len {
        let b = bytes[pos];
        if b == b'<' {
            if let Some((attrs, inner, tag_end)) = match_base_url_tag(text, pos) {
                unescape_amp_into(inner.trim(), &mut sc.unescaped);
                if resolve_abs_into(&sc.unescaped, &base, &mut sc.resolved) {
                    out.push_str(&text[copy_from..pos]);
                    if !sc.resolved.ends_with('/') {
                        out.push_str("<BaseURL");
                        if !attrs.is_empty() {
                            rewrite_attrs_slice(
                                &mut out,
                                attrs,
                                effective_base,
                                base_host,
                                tail_no_ck,
                                tail_with_ck,
                                has_ck,
                                &mut sc,
                            );
                        }
                        out.push('>');
                        push_proxy_dash_url(
                            &mut out,
                            inner,
                            &base,
                            base_host,
                            tail_no_ck,
                            tail_with_ck,
                            has_ck,
                            &mut sc,
                        );
                        out.push_str("</BaseURL>");
                    }
                    pos = tag_end;
                    copy_from = pos;
                    continue;
                }
            }
            pos += 1;
            continue;
        }
        let lower = b | 0x20;
        if matches!(lower, b'i' | b'm' | b's' | b'x') {
            if let Some((attr, val, end_pos)) = match_dash_attr(text, pos) {
                out.push_str(&text[copy_from..pos]);
                out.push_str(attr);
                out.push_str("=\"");
                push_proxy_dash_url(
                    &mut out,
                    val,
                    effective_base,
                    base_host,
                    tail_no_ck,
                    tail_with_ck,
                    has_ck,
                    &mut sc,
                );
                out.push('"');
                pos = end_pos;
                copy_from = pos;
                continue;
            }
        }
        pos += 1;
    }
    out.push_str(&text[copy_from..]);
    out
}

#[cfg(not(test))]
#[napi(js_name = "rewriteMpdNative")]
pub fn rewrite_mpd_native(
    text: String,
    base_url: String,
    base_host: String,
    tail_no_ck: String,
    tail_with_ck: String,
) -> String {
    rewrite_mpd_core(&text, &base_url, &base_host, &tail_no_ck, &tail_with_ck)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_base_url_templates_and_cross_host_cookies() {
        let mpd = r#"<?xml version="1.0"?>
<MPD type="static">
  <BaseURL>https://cdn.example.com/dash/v2/</BaseURL>
  <Period>
    <AdaptationSet>
      <SegmentTemplate initialization="init_$RepresentationID$.mp4" media="seg_$RepresentationID$_$Number%05d$.m4s?tok=a&amp;b=1" />
      <Representation id="1">
        <BaseURL>https://other.cdn.net/full.mp4</BaseURL>
        <SegmentBase sourceURL="https://cdn.example.com/alt/index.mp4" />
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>"#;
        let out = rewrite_mpd_core(
            mpd,
            "https://cdn.example.com/manifest.mpd",
            "cdn.example.com",
            "&ref=https%3A%2F%2Fsite.test",
            "&ref=https%3A%2F%2Fsite.test&ck=sid%3D9",
        );
        // Directory BaseURL stripped
        assert!(!out.contains("<BaseURL>https://cdn.example.com/dash/v2/</BaseURL>"));
        // Template vars preserved, resolved against effectiveBase, XML-escaped `&amp;`
        assert!(out.contains(
            "initialization=\"/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fdash%2Fv2%2Finit_$RepresentationID$.mp4&amp;ref=https%3A%2F%2Fsite.test&amp;ck=sid%3D9\""
        ));
        assert!(out.contains(
            "media=\"/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Fdash%2Fv2%2Fseg_$RepresentationID$_$Number%05d$.m4s%3Ftok%3Da%26b%3D1&amp;ref=https%3A%2F%2Fsite.test&amp;ck=sid%3D9\""
        ));
        // Non-directory cross-host BaseURL preserved and stripped of cookie
        assert!(out.contains(
            "<BaseURL>/api/proxy?url=https%3A%2F%2Fother.cdn.net%2Ffull.mp4&amp;ref=https%3A%2F%2Fsite.test</BaseURL>"
        ));
        assert!(!out.contains("other.cdn.net%2Ffull.mp4&amp;ref=https%3A%2F%2Fsite.test&amp;ck="));
    }

    #[test]
    fn skips_already_proxied_data_and_hash_urls() {
        let mpd = r##"<MPD><SegmentTemplate initialization="data:video/mp4;base64,AA" media="/api/proxy?url=already" sourceURL="#frag" xlink:href="  " /></MPD>"##;
        let out = rewrite_mpd_core(mpd, "https://a.test/m.mpd", "a.test", "", "");
        assert_eq!(out, mpd);
    }

    #[test]
    fn resists_template_placeholder_integer_overflow_and_malformed_tags() {
        let mpd = r#"<MPD><SegmentTemplate media="EPDASHTMPL99999999999999999999999999EP_$Number$.m4s" initialization="" /><BaseURL>unclosed"#;
        let out = rewrite_mpd_core(mpd, "https://cdn.test/m.mpd", "cdn.test", "", "");
        assert!(out.contains("EPDASHTMPL99999999999999999999999999EP_$Number$.m4s"));
        assert!(out.contains("<BaseURL>unclosed"));
    }

    #[test]
    fn handles_empty_invalid_base_and_non_http_base_url() {
        assert_eq!(
            rewrite_mpd_core("", "https://a.test/m.mpd", "a.test", "", ""),
            ""
        );
        let mpd = r#"<MPD><BaseURL>ftp://bad.test/dir/</BaseURL><SegmentTemplate media="seg.m4s" /></MPD>"#;
        assert_eq!(rewrite_mpd_core(mpd, "bad-base", "", "", ""), mpd);
        let out = rewrite_mpd_core(mpd, "https://a.test/live/m.mpd", "a.test", "", "");
        assert!(out.contains("<BaseURL>ftp://bad.test/dir/</BaseURL>"));
        assert!(out.contains("media=\"/api/proxy?url=https%3A%2F%2Fa.test%2Flive%2Fseg.m4s\""));
    }

    #[test]
    fn handles_utf8_characters_around_attributes_and_base_url() {
        let mpd = r#"<MPD><!-- 日本語テスト café --><BaseURL>https://cdn.test/видео/</BaseURL><SegmentTemplate media="сегмент_$Number$.m4s" /></MPD>"#;
        let out = rewrite_mpd_core(mpd, "https://cdn.test/m.mpd", "cdn.test", "", "");
        assert!(out.contains("<!-- 日本語テスト café -->"));
        assert!(out.contains("$Number$.m4s"));
        assert!(!out.contains("<BaseURL>"));
    }

    #[test]
    fn rewrites_case_insensitive_attributes_and_spaced_equals() {
        let mpd = r#"<MPD><baseurl>https://cdn.test/root</baseurl><SegmentBase SOURCEURL = "alt/init.mp4" XLINK:HREF = "../sub.mpd" /></MPD>"#;
        let out = rewrite_mpd_core(
            mpd,
            "https://cdn.test/dir/m.mpd",
            "cdn.test",
            "&ref=x",
            "&ref=x",
        );
        assert!(out.contains(
            "SOURCEURL=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Falt%2Finit.mp4&amp;ref=x\""
        ));
        assert!(out
            .contains("XLINK:HREF=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fsub.mpd&amp;ref=x\""));
    }
}
