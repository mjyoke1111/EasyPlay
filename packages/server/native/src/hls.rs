//! Single-pass Rust HLS (.m3u8) manifest URL rewriter & fused VOD/master extractor.
//!
//! Replaces JS `split()` + thousands of `new URL()` / `encodeURIComponent()` allocations
//! with a single-pass zero-regex byte/slice scanner using WHATWG-compatible URL resolution.

use crate::url_util::{
    parse_base, push_encode_uri_component, resolve_abs_into, ParsedBase, ProxyTailCtx,
};
#[cfg(not(test))]
use crate::util::napi_catch;
use crate::util::{is_word_byte, starts_icase};

#[cfg(not(test))]
use napi_derive::napi;

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeManifestProbe {
    pub kind: String,
    #[cfg_attr(not(test), napi(js_name = "isMaster"))]
    pub is_master: bool,
    #[cfg_attr(not(test), napi(js_name = "isVod"))]
    pub is_vod: bool,
    #[cfg_attr(not(test), napi(js_name = "maxHeight"))]
    pub max_height: u32,
    #[cfg_attr(not(test), napi(js_name = "maxWidth"))]
    pub max_width: u32,
    pub bandwidth: f64,
    #[cfg_attr(not(test), napi(js_name = "totalDurationSec"))]
    pub total_duration_sec: f64,
    #[cfg_attr(not(test), napi(js_name = "segmentCount"))]
    pub segment_count: u32,
    #[cfg_attr(not(test), napi(js_name = "bestVariantUrl"))]
    pub best_variant_url: Option<String>,
}

#[inline]
fn normalize_video_height(width: u32, height: u32) -> u32 {
    if width >= 3800 || height >= 2100 {
        2160
    } else if width >= 2500 || height >= 1400 {
        1440
    } else if width >= 1900 || height >= 1060 {
        1080
    } else if width >= 1260 || height >= 700 {
        720
    } else if height >= 460 {
        480
    } else {
        height
    }
}

#[inline]
fn contains_modern_4k_codec(codecs: &str) -> bool {
    let b = codecs.as_bytes();
    let mut i = 0usize;
    while i + 4 <= b.len() {
        let s = &b[i..];
        if starts_icase(s, b"hev1")
            || starts_icase(s, b"hvc1")
            || starts_icase(s, b"av01")
            || starts_icase(s, b"vp09")
        {
            return true;
        }
        i += 1;
    }
    false
}

#[inline]
fn infer_height_from_bitrate(bandwidth: f64, modern_codec: bool) -> u32 {
    let uhd_bw = if modern_codec {
        5_500_000.0
    } else {
        9_000_000.0
    };
    let qhd_bw = if modern_codec {
        3_800_000.0
    } else {
        6_000_000.0
    };
    if bandwidth >= uhd_bw {
        2160
    } else if bandwidth >= qhd_bw {
        1440
    } else if bandwidth >= 2_500_000.0 {
        1080
    } else if bandwidth >= 1_000_000.0 {
        720
    } else if bandwidth > 0.0 {
        480
    } else {
        0
    }
}

fn parse_resolution_wxh(raw: &str) -> (u32, u32) {
    let trimmed = raw.trim().trim_matches('"');
    let Some(sep) = trimmed.find(['x', 'X']) else {
        return (0, 0);
    };
    let w = trimmed[..sep].trim().parse::<u32>().unwrap_or(0);
    let h_raw = trimmed[sep + 1..].trim();
    let h_end = h_raw
        .bytes()
        .position(|c| !c.is_ascii_digit())
        .unwrap_or(h_raw.len());
    let h = h_raw[..h_end].parse::<u32>().unwrap_or(0);
    (w, h)
}

fn parse_stream_inf_variant(attrs: &str) -> (u32, u32, f64) {
    let b = attrs.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut peak_bw = 0.0f64;
    let mut avg_bw = 0.0f64;
    let mut modern_codec = false;

    while i < len {
        while i < len && (b[i].is_ascii_whitespace() || b[i] == b',') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let key_start = i;
        while i < len && b[i] != b'=' && b[i] != b',' {
            i += 1;
        }
        if i >= len || b[i] != b'=' {
            while i < len && b[i] != b',' {
                i += 1;
            }
            continue;
        }
        let key = attrs[key_start..i].trim();
        i += 1; // skip '='
        while i < len && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let val_raw = if i < len && b[i] == b'"' {
            i += 1;
            let vs = i;
            while i < len && b[i] != b'"' {
                i += 1;
            }
            let s = &attrs[vs..i];
            if i < len && b[i] == b'"' {
                i += 1;
            }
            s
        } else {
            let vs = i;
            while i < len && b[i] != b',' {
                i += 1;
            }
            attrs[vs..i].trim()
        };

        if key.eq_ignore_ascii_case("resolution") {
            let (w, h) = parse_resolution_wxh(val_raw);
            if w > 0 || h > 0 {
                width = w;
                height = h;
            }
        } else if key.eq_ignore_ascii_case("bandwidth") {
            if let Ok(v) = val_raw.parse::<f64>() {
                if v.is_finite() && v > 0.0 {
                    peak_bw = v;
                }
            }
        } else if key.eq_ignore_ascii_case("average-bandwidth") {
            if let Ok(v) = val_raw.parse::<f64>() {
                if v.is_finite() && v > 0.0 {
                    avg_bw = v;
                }
            }
        } else if key.eq_ignore_ascii_case("codecs") && contains_modern_4k_codec(val_raw) {
            modern_codec = true;
        }
    }

    let bw = peak_bw.max(avg_bw);
    let norm_h = if width > 0 || height > 0 {
        normalize_video_height(width, height)
    } else {
        infer_height_from_bitrate(bw, modern_codec)
    };
    (norm_h, width, bw)
}

fn parse_iso8601_duration_sec(raw: &str) -> f64 {
    let s = raw.trim();
    let b = s.as_bytes();
    if b.is_empty() || (b[0] | 0x20) != b'p' {
        return 0.0;
    }
    let mut i = 1usize;
    let mut in_time = false;
    let mut total = 0.0f64;
    while i < b.len() {
        if (b[i] | 0x20) == b't' {
            in_time = true;
            i += 1;
            continue;
        }
        let num_start = i;
        let mut has_digit = false;
        while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'.' || b[i] == b',') {
            if b[i].is_ascii_digit() {
                has_digit = true;
            }
            i += 1;
        }
        if !has_digit || i >= b.len() {
            break;
        }
        let num_slice = &s[num_start..i];
        let val = if num_slice.contains(',') {
            num_slice.replace(',', ".").parse::<f64>().unwrap_or(0.0)
        } else {
            num_slice.parse::<f64>().unwrap_or(0.0)
        };
        let unit = b[i] | 0x20;
        i += 1;
        if !val.is_finite() || val < 0.0 {
            continue;
        }
        match (in_time, unit) {
            (false, b'd') => total += val * 86_400.0,
            (false, b'w') => total += val * 604_800.0,
            (true, b'h') => total += val * 3600.0,
            (true, b'm') => total += val * 60.0,
            (true, b's') => total += val,
            _ => {}
        }
    }
    if total.is_finite() && total > 0.0 {
        total
    } else {
        0.0
    }
}

fn scan_xml_tag_attrs<'a>(tag_body: &'a str, mut on_attr: impl FnMut(&str, &'a str)) {
    let b = tag_body.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    while i < len {
        while i < len && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len || b[i] == b'/' || b[i] == b'>' {
            break;
        }
        let ks = i;
        while i < len && !b[i].is_ascii_whitespace() && b[i] != b'=' && b[i] != b'>' && b[i] != b'/'
        {
            i += 1;
        }
        let key = &tag_body[ks..i];
        while i < len && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len || b[i] != b'=' {
            continue;
        }
        i += 1;
        while i < len && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }
        let quote = b[i];
        let val = if quote == b'"' || quote == b'\'' {
            i += 1;
            let vs = i;
            while i < len && b[i] != quote {
                i += 1;
            }
            let v = &tag_body[vs..i];
            if i < len && b[i] == quote {
                i += 1;
            }
            v
        } else {
            let vs = i;
            while i < len && !b[i].is_ascii_whitespace() && b[i] != b'>' && b[i] != b'/' {
                i += 1;
            }
            &tag_body[vs..i]
        };
        if !key.is_empty() {
            on_attr(key, val);
        }
    }
}

fn find_tag_close(b: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    let mut q: u8 = 0;
    while i < b.len() {
        let c = b[i];
        if q != 0 {
            if c == q {
                q = 0;
            }
        } else if c == b'"' || c == b'\'' {
            q = c;
        } else if c == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn probe_dash_manifest(text: &str) -> NativeManifestProbe {
    let b = text.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    let mut is_vod = false;
    let mut seen_type = false;
    let mut is_dynamic = false;
    let mut total_duration_sec = 0.0f64;
    let mut max_height = 0u32;
    let mut max_width = 0u32;
    let mut bandwidth = 0.0f64;
    let mut rep_count = 0u32;
    let mut aset_w = 0u32;
    let mut aset_h = 0u32;
    let mut aset_modern_codec = false;

    while i < len {
        if b[i] != b'<' {
            i += 1;
            continue;
        }
        if starts_icase(&b[i..], b"<!--") {
            if let Some(end_rel) = text[i + 4..].find("-->") {
                i = i + 4 + end_rel + 3;
            } else {
                break;
            }
            continue;
        }
        let Some(tag_end) = find_tag_close(b, i + 1) else {
            break;
        };
        let tag_inner = &text[i + 1..tag_end];
        let tb = tag_inner.as_bytes();

        if starts_icase(tb, b"mpd")
            && (tb.len() == 3 || tb[3].is_ascii_whitespace() || tb[3] == b'/')
        {
            scan_xml_tag_attrs(&tag_inner[3..], |k, v| {
                if k.eq_ignore_ascii_case("type") {
                    seen_type = true;
                    if v.trim().eq_ignore_ascii_case("static") {
                        is_vod = true;
                    } else if v.trim().eq_ignore_ascii_case("dynamic") {
                        is_dynamic = true;
                    }
                } else if k.eq_ignore_ascii_case("mediaPresentationDuration") {
                    let dur = parse_iso8601_duration_sec(v);
                    if dur > 0.0 {
                        total_duration_sec = dur;
                    }
                }
            });
            if !seen_type && total_duration_sec > 0.0 && !is_dynamic {
                is_vod = true;
            } else if is_dynamic {
                is_vod = false;
            }
        } else if starts_icase(tb, b"/adaptationset")
            && (tb.len() == 14 || tb[14].is_ascii_whitespace())
        {
            aset_w = 0;
            aset_h = 0;
            aset_modern_codec = false;
        } else if starts_icase(tb, b"adaptationset")
            && (tb.len() == 13 || tb[13].is_ascii_whitespace() || tb[13] == b'/')
        {
            aset_w = 0;
            aset_h = 0;
            aset_modern_codec = false;
            scan_xml_tag_attrs(&tag_inner[13..], |k, v| {
                if k.eq_ignore_ascii_case("width") {
                    aset_w = v.trim().parse::<u32>().unwrap_or(0);
                } else if k.eq_ignore_ascii_case("height") {
                    aset_h = v.trim().parse::<u32>().unwrap_or(0);
                } else if k.eq_ignore_ascii_case("codecs") && contains_modern_4k_codec(v) {
                    aset_modern_codec = true;
                }
            });
            if tag_inner.trim_end().ends_with('/') {
                aset_w = 0;
                aset_h = 0;
                aset_modern_codec = false;
            }
        } else if starts_icase(tb, b"representation")
            && (tb.len() == 14 || tb[14].is_ascii_whitespace() || tb[14] == b'/')
        {
            rep_count += 1;
            let mut rw = aset_w;
            let mut rh = aset_h;
            let mut rbw = 0.0f64;
            let mut rmodern = aset_modern_codec;
            scan_xml_tag_attrs(&tag_inner[14..], |k, v| {
                if k.eq_ignore_ascii_case("width") {
                    if let Ok(n) = v.trim().parse::<u32>() {
                        rw = n;
                    }
                } else if k.eq_ignore_ascii_case("height") {
                    if let Ok(n) = v.trim().parse::<u32>() {
                        rh = n;
                    }
                } else if k.eq_ignore_ascii_case("bandwidth") {
                    if let Ok(n) = v.trim().parse::<f64>() {
                        if n.is_finite() && n > 0.0 {
                            rbw = n;
                        }
                    }
                } else if k.eq_ignore_ascii_case("codecs") && contains_modern_4k_codec(v) {
                    rmodern = true;
                }
            });
            let norm_h = if rw > 0 || rh > 0 {
                normalize_video_height(rw, rh)
            } else {
                infer_height_from_bitrate(rbw, rmodern)
            };
            if norm_h > max_height || (norm_h == max_height && rbw > bandwidth) {
                max_height = norm_h;
                max_width = rw;
                bandwidth = rbw;
            }
        }
        i = tag_end + 1;
    }

    NativeManifestProbe {
        kind: "dash".to_string(),
        is_master: rep_count > 1,
        is_vod,
        max_height,
        max_width,
        bandwidth,
        total_duration_sec,
        segment_count: 0,
        best_variant_url: None,
    }
}

/// Op #33: Single-pass HLS (master & media) and DASH MPD manifest probe.
pub fn probe_manifest_native_core(text: &str, base_url: &str) -> NativeManifestProbe {
    let trimmed_bom = text.trim_start_matches('\u{feff}').trim_start();
    if starts_icase(trimmed_bom.as_bytes(), b"#extm3u") {
        let parsed_base = parse_base(base_url);
        let mut scratch = String::with_capacity(256);
        let mut is_master = false;
        let mut is_vod = false;
        let mut max_height = 0u32;
        let mut max_width = 0u32;
        let mut bandwidth = 0.0f64;
        let mut total_duration_sec = 0.0f64;
        let mut segment_count = 0u32;
        let mut best_variant_url: Option<String> = None;
        let mut pending_variant: Option<(u32, u32, f64)> = None;

        for raw_line in trimmed_bom.split('\n') {
            let line = raw_line.trim_end_matches('\r').trim();
            if line.is_empty() {
                continue;
            }
            if line.starts_with('#') {
                let lb = line.as_bytes();
                if starts_icase(lb, b"#ext-x-stream-inf:")
                    || (starts_icase(lb, b"#ext-x-stream-inf") && lb.len() == 17)
                {
                    is_master = true;
                    let attrs = if lb.len() > 18 { &line[18..] } else { "" };
                    pending_variant = Some(parse_stream_inf_variant(attrs));
                } else if (starts_icase(lb, b"#ext-x-endlist")
                    && (lb.len() == 14 || !is_word_byte(lb[14])))
                    || (starts_icase(lb, b"#ext-x-playlist-type:")
                        && line[21..].trim().eq_ignore_ascii_case("vod"))
                {
                    is_vod = true;
                } else if starts_icase(lb, b"#extinf:") {
                    if let Some(v) = parse_tag_positive_f64(&line[8..]) {
                        total_duration_sec += v;
                    }
                }
                continue;
            }

            if let Some((norm_h, w, bw)) = pending_variant.take() {
                let resolved = if let Some(ref b) = parsed_base {
                    if resolve_abs_into(line, b, &mut scratch) {
                        scratch.clone()
                    } else {
                        line.to_string()
                    }
                } else {
                    line.to_string()
                };
                if norm_h > max_height
                    || (norm_h == max_height && bw > bandwidth)
                    || best_variant_url.is_none()
                {
                    max_height = norm_h;
                    max_width = w;
                    bandwidth = bw;
                    best_variant_url = Some(resolved);
                }
            } else if !is_master {
                segment_count += 1;
            }
        }

        if let Some((norm_h, w, bw)) = pending_variant.take() {
            if norm_h > max_height || (norm_h == max_height && bw > bandwidth) {
                max_height = norm_h;
                max_width = w;
                bandwidth = bw;
            }
        }

        return NativeManifestProbe {
            kind: "hls".to_string(),
            is_master,
            is_vod,
            max_height,
            max_width,
            bandwidth,
            total_duration_sec,
            segment_count,
            best_variant_url,
        };
    }

    let dash_start = if starts_icase(trimmed_bom.as_bytes(), b"<?xml") {
        trimmed_bom
            .find("?>")
            .map(|p| trimmed_bom[p + 2..].trim_start())
            .unwrap_or(trimmed_bom)
    } else {
        trimmed_bom
    };
    let db = dash_start.as_bytes();
    if starts_icase(db, b"<mpd") && (db.len() == 4 || db[4].is_ascii_whitespace() || db[4] == b'>')
    {
        return probe_dash_manifest(dash_start);
    }

    NativeManifestProbe {
        kind: "unknown".to_string(),
        is_master: false,
        is_vod: false,
        max_height: 0,
        max_width: 0,
        bandwidth: 0.0,
        total_duration_sec: 0.0,
        segment_count: 0,
        best_variant_url: None,
    }
}

#[cfg(not(test))]
#[napi(js_name = "probeManifestNative")]
pub fn probe_manifest_native(text: String, base_url: String) -> napi::Result<NativeManifestProbe> {
    napi_catch(|| probe_manifest_native_core(&text, &base_url))
}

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
    tails: ProxyTailCtx<'a>,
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
    let tail = ctx.tails.select_tail(scratch);
    out.push_str("/api/proxy?url=");
    push_encode_uri_component(out, scratch);
    out.push_str(tail);
    true
}

#[derive(Default)]
struct HlsMetaAcc {
    dur_sum: f64,
    dur_count: usize,
    target_dur: f64,
    is_vod: bool,
    is_master: bool,
}

impl HlsMetaAcc {
    fn observe_tag(&mut self, tag_trimmed: &str) {
        let tb = tag_trimmed.as_bytes();
        if starts_icase(tb, b"#ext-x-endlist") && (tb.len() == 14 || !is_word_byte(tb[14])) {
            self.is_vod = true;
        } else if starts_icase(tb, b"#ext-x-stream-inf")
            && (tb.len() == 17 || !is_word_byte(tb[17]))
        {
            self.is_master = true;
        } else if starts_icase(tb, b"#ext-x-playlist-type:")
            && tag_trimmed[21..].trim().eq_ignore_ascii_case("vod")
        {
            self.is_vod = true;
        } else if starts_icase(tb, b"#extinf:") {
            if let Some(v) = parse_tag_positive_f64(&tag_trimmed[8..]) {
                self.dur_sum += v;
                self.dur_count += 1;
            }
        } else if self.target_dur == 0.0 && starts_icase(tb, b"#ext-x-targetduration:") {
            if let Some(v) = parse_tag_positive_f64(&tag_trimmed[22..]) {
                self.target_dur = v;
            }
        }
    }

    fn avg_dur_ms(&self) -> f64 {
        let avg_sec = if self.dur_count > 0 {
            self.dur_sum / (self.dur_count as f64)
        } else if self.target_dur > 0.0 {
            self.target_dur
        } else {
            4.0
        };
        (avg_sec * 1000.0).round().clamp(1000.0, 30_000.0)
    }
}

#[inline]
fn rewrite_uri_attrs_line(
    out: &mut String,
    line: &str,
    ctx: &RewriteCtx<'_>,
    scratch: &mut String,
    mut on_resolved: impl FnMut(&str),
) {
    let lb = line.as_bytes();
    if !lb.contains(&b'"') {
        out.push_str(line);
        return;
    }
    let mut cursor = 0usize;
    while let Some(attr_start) = find_uri_attr_icase(lb, cursor) {
        let val_start = attr_start + 5;
        let Some(end_rel) = lb[val_start..].iter().position(|&c| c == b'"') else {
            break;
        };
        let val_end = val_start + end_rel;
        if val_end > val_start {
            out.push_str(&line[cursor..attr_start]);
            out.push_str("URI=\"");
            if push_proxied(out, &line[val_start..val_end], ctx, scratch) {
                on_resolved(scratch.as_str());
            }
            out.push('"');
        } else {
            out.push_str(&line[cursor..val_end + 1]);
        }
        cursor = val_end + 1;
    }
    out.push_str(&line[cursor..]);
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
    let Some(base) = parse_base(base_url) else {
        return text.to_string();
    };
    let ctx = RewriteCtx {
        base: &base,
        tails: ProxyTailCtx {
            base_host,
            tail_no_ck,
            tail_with_ck,
            has_ck: tail_with_ck != tail_no_ck,
        },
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
        let tag_trimmed = trimmed.strip_prefix('\u{feff}').unwrap_or(trimmed);
        if tag_trimmed.is_empty() {
            out.push_str(line);
        } else if tag_trimmed.as_bytes()[0] == b'#' {
            rewrite_uri_attrs_line(&mut out, line, &ctx, &mut scratch, |_| {});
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
    let max_segs_cap = max_segs.map_or(usize::MAX, |n| n as usize);
    let mut acc = HlsMetaAcc::default();

    let Some(base) = parse_base(base_url) else {
        for raw_line in text.split('\n') {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let t0 = line.trim();
            let trimmed = t0.strip_prefix('\u{feff}').unwrap_or(t0);
            if trimmed.starts_with('#') {
                acc.observe_tag(trimmed);
            }
        }
        return RewriteExtractM3u8Result {
            rewritten: text.to_string(),
            init_url: None,
            seg_urls: Vec::new(),
            avg_dur_ms: acc.avg_dur_ms(),
            is_vod: acc.is_vod,
            is_master: acc.is_master,
        };
    };

    let ctx = RewriteCtx {
        base: &base,
        tails: ProxyTailCtx {
            base_host,
            tail_no_ck,
            tail_with_ck,
            has_ck: tail_with_ck != tail_no_ck,
        },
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
    let mut first = true;

    for raw_line in text.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        let tag_trimmed = trimmed.strip_prefix('\u{feff}').unwrap_or(trimmed);
        if tag_trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        if tag_trimmed.as_bytes()[0] == b'#' {
            let is_map_tag =
                init_url.is_none() && starts_icase(tag_trimmed.as_bytes(), b"#ext-x-map:");
            if !is_map_tag {
                acc.observe_tag(tag_trimmed);
            }
            rewrite_uri_attrs_line(&mut out, line, &ctx, &mut scratch, |resolved| {
                if is_map_tag && init_url.is_none() {
                    init_url = Some(resolved.to_string());
                }
            });
        } else if push_proxied(&mut out, trimmed, &ctx, &mut scratch)
            && !acc.is_master
            && seg_urls.len() < max_segs_cap
        {
            seg_urls.push(scratch.clone());
        }
    }
    if acc.is_master {
        seg_urls.clear();
        init_url = None;
    }

    RewriteExtractM3u8Result {
        rewritten: out,
        init_url,
        seg_urls,
        avg_dur_ms: acc.avg_dur_ms(),
        is_vod: acc.is_vod,
        is_master: acc.is_master,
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
) -> napi::Result<String> {
    napi_catch(|| rewrite_m3u8_core(&text, &base_url, &base_host, &tail_no_ck, &tail_with_ck))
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
) -> napi::Result<RewriteExtractM3u8Result> {
    napi_catch(|| {
        rewrite_and_extract_m3u8_core(
            &text,
            &base_url,
            &base_host,
            &tail_no_ck,
            &tail_with_ck,
            max_segs,
        )
    })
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
        assert!(mres.seg_urls.is_empty());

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

    #[test]
    fn probe_manifest_native_handles_hls_master_media_and_dash_mpd() {
        let master = concat!(
            "#EXTM3U\n",
            "#ext-x-stream-inf:BANDWIDTH=2800000,RESOLUTION=1920x1080\n",
            "1080/index.m3u8\n",
            "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6100000,CODECS=\"hev1.1.6.L153.B0,mp4a.40.2\",RESOLUTION=3840x1600\n",
            "4k/index.m3u8\n"
        );
        let mp = probe_manifest_native_core(master, "https://cdn.example/v/master.m3u8");
        assert_eq!(mp.kind, "hls");
        assert!(mp.is_master);
        assert_eq!(mp.max_height, 2160);
        assert_eq!(mp.max_width, 3840);
        assert_eq!(mp.bandwidth, 6_100_000.0);
        assert_eq!(
            mp.best_variant_url.as_deref(),
            Some("https://cdn.example/v/4k/index.m3u8")
        );

        let hevc_no_res =
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS=\"hvc1.1.6.L153.B0\"\nuhd.m3u8\n";
        let hp = probe_manifest_native_core(hevc_no_res, "https://cdn.example/master.m3u8");
        assert_eq!(hp.max_height, 2160);

        let media = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6.5,\ns1.ts\n#EXTINF:7.5,\ns2.ts\n#EXT-X-ENDLIST\n";
        let mep = probe_manifest_native_core(media, "https://cdn.example/media.m3u8");
        assert_eq!(mep.kind, "hls");
        assert!(!mep.is_master);
        assert!(mep.is_vod);
        assert_eq!(mep.segment_count, 2);
        assert!((mep.total_duration_sec - 14.0).abs() < 1e-6);

        let mpd = r#"<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT1H30M15.5S"><Period><AdaptationSet><Representation width="2560" height="1080" bandwidth="8500000"/></AdaptationSet></Period></MPD>"#;
        let dp = probe_manifest_native_core(mpd, "https://cdn.example/manifest.mpd");
        assert_eq!(dp.kind, "dash");
        assert!(dp.is_vod);
        assert_eq!(dp.max_height, 1440);
        assert_eq!(dp.max_width, 2560);
        assert!((dp.total_duration_sec - 5415.5).abs() < 1e-6);
    }

    #[test]
    fn rewrites_bom_prefixed_m3u8_comment_tags_without_proxying_as_segment() {
        let m3u8 = "\u{feff}#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\nseg1.ts\n";
        let out = rewrite_m3u8_core(m3u8, "https://cdn.test/master.m3u8", "cdn.test", "", "");
        assert!(out.starts_with("\u{feff}#EXTM3U\n"), "got {out}");
        assert!(
            out.contains("URI=\"/api/proxy?url=https%3A%2F%2Fcdn.test%2Fkey.bin\""),
            "got {out}"
        );
        assert!(
            out.contains("\n/api/proxy?url=https%3A%2F%2Fcdn.test%2Fseg1.ts\n"),
            "got {out}"
        );
    }
}
