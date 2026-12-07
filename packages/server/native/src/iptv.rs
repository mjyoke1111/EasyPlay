//! Ultra-fast IPTV M3U parser, off-V8-heap XMLTV EPG engine, and off-V8-heap IPTV Channel Arena.
//!
//! - `parseM3uNative`: zero-intermediate-String streaming M3U parser writing
//!   directly to V8 objects via N-API.
//! - Off-V8-heap EPG engine (`loadEpgXmltvNative`, `epgNowNextNative`,
//!   `epgWindowNative`, `epgSearchNative`, `clearEpgPlaylistNative`,
//!   `epgTotalCountNative`): stores 500,000+ XMLTV programmes inside a single
//!   contiguous text arena + flat POD structs + contiguous pre-lowercased
//!   search buffer (0 per-programme mallocs, 0 MB V8 heap, O(log N) binary
//!   search queries, SIMD-accelerated substring search).
//! - Off-V8-heap IPTV Channel Arena (`loadIptvChannelsNative`,
//!   `clearIptvChannelsNative`, `queryIptvChannelsNative`): stores 50k–200k+
//!   pre-lowercased channels inside a single contiguous text arena + flat 32-byte
//!   POD records + inverted facet & ASCII bigram indices for sub-millisecond
//!   multi-filter search & pagination.

use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;

// ---------------------------------------------------------------------------
// M3U Parser (`parseM3uNative`)
// ---------------------------------------------------------------------------

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeM3uEntry {
    pub name: String,
    pub url: String,
    pub logo: Option<String>,
    pub group: Option<String>,
    pub language: Option<String>,
    pub country: Option<String>,
    pub epg_id: Option<String>,
    pub epg_name: Option<String>,
    pub user_agent: Option<String>,
    pub referrer: Option<String>,
}

struct M3uSliceEntry<'a> {
    name: &'a str,
    url: &'a str,
    logo: Option<&'a str>,
    group: Option<&'a str>,
    language: Option<&'a str>,
    country: Option<&'a str>,
    epg_id: Option<&'a str>,
    epg_name: Option<&'a str>,
    user_agent: Option<&'a str>,
    referrer: Option<&'a str>,
}

#[inline(always)]
fn trim_ascii_ctrl_slice(s: &str) -> &str {
    let b = s.as_bytes();
    let mut a = 0usize;
    let mut e = b.len();
    while a < e && b[a] <= 32 {
        a += 1;
    }
    while e > a && b[e - 1] <= 32 {
        e -= 1;
    }
    &s[a..e]
}

/// Zero-allocation streaming IPTV M3U parser (exact parity with `@easyplay/core` `parseM3U`).
fn parse_m3u_each<'a, F>(text: &'a str, mut on_entry: F)
where
    F: FnMut(M3uSliceEntry<'a>),
{
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut cur: Option<M3uSliceEntry<'a>> = None;

    while pos < len {
        let nl = match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel) => pos + rel,
            None => len,
        };
        let mut a = pos;
        let mut b = nl;
        pos = if nl < len { nl + 1 } else { len };

        while a < b && bytes[a] <= 32 {
            a += 1;
        }
        while b > a && bytes[b - 1] <= 32 {
            b -= 1;
        }
        if a == b {
            continue;
        }

        if bytes[a] == b'#' {
            let line = &text[a..b];
            let lb = line.as_bytes();
            if lb.len() >= 7 && lb[4] == b'I' && lb.starts_with(b"#EXTINF") {
                let mut quoted = false;
                let mut comma: Option<usize> = None;
                for (i, &ch) in lb.iter().enumerate().skip(7) {
                    if ch == b'"' {
                        quoted = !quoted;
                    } else if ch == b',' && !quoted {
                        comma = Some(i);
                        break;
                    }
                }
                let attrs_end = comma.unwrap_or(lb.len());
                let attrs = &line[7..attrs_end];
                let ab = attrs.as_bytes();
                let alen = ab.len();

                let mut logo: Option<&'a str> = None;
                let mut group: Option<&'a str> = None;
                let mut language: Option<&'a str> = None;
                let mut country: Option<&'a str> = None;
                let mut epg_id: Option<&'a str> = None;
                let mut epg_name: Option<&'a str> = None;

                let mut p = 0usize;
                while p + 2 < alen {
                    let mut eq: Option<usize> = None;
                    let mut scan = p;
                    while scan + 1 < alen {
                        if let Some(rel) = ab[scan..alen - 1].iter().position(|&c| c == b'=') {
                            let idx = scan + rel;
                            if ab[idx + 1] == b'"' {
                                eq = Some(idx);
                                break;
                            }
                            scan = idx + 1;
                        } else {
                            break;
                        }
                    }
                    let eq = match eq {
                        Some(idx) => idx,
                        None => break,
                    };
                    let val_start = eq + 2;
                    let q_end = match ab[val_start..].iter().position(|&c| c == b'"') {
                        Some(rel) => val_start + rel,
                        None => break,
                    };
                    if q_end > val_start {
                        let mut ks = eq;
                        while ks > p && ab[ks - 1] > 32 {
                            ks -= 1;
                        }
                        let key = &ab[ks..eq];
                        match key.len() {
                            6 if key == b"tvg-id" => epg_id = Some(&attrs[val_start..q_end]),
                            8 if key == b"tvg-logo" => logo = Some(&attrs[val_start..q_end]),
                            8 if key == b"tvg-name" => epg_name = Some(&attrs[val_start..q_end]),
                            11 if key == b"group-title" => group = Some(&attrs[val_start..q_end]),
                            11 if key == b"tvg-country" => country = Some(&attrs[val_start..q_end]),
                            12 if key == b"tvg-language" => {
                                language = Some(&attrs[val_start..q_end])
                            }
                            _ => {}
                        }
                    }
                    p = q_end + 1;
                }

                let name = match comma {
                    Some(c) => trim_ascii_ctrl_slice(&line[c + 1..]),
                    None => "Unknown channel",
                };
                cur = Some(M3uSliceEntry {
                    name,
                    url: "",
                    logo,
                    group,
                    language,
                    country,
                    epg_id,
                    epg_name,
                    user_agent: None,
                    referrer: None,
                });
            } else if let Some(ref mut entry) = cur {
                if lb.len() >= 11 && lb[4] == b'V' && lb.starts_with(b"#EXTVLCOPT:") {
                    if let Some(rest) = line.strip_prefix("#EXTVLCOPT:http-user-agent=") {
                        entry.user_agent = Some(rest.trim());
                    } else if let Some(rest) = line.strip_prefix("#EXTVLCOPT:http-referrer=") {
                        entry.referrer = Some(rest.trim());
                    } else if let Some(rest) = line.strip_prefix("#EXTVLCOPT:http-referer=") {
                        entry.referrer = Some(rest.trim());
                    }
                }
            }
        } else if let Some(mut entry) = cur.take() {
            entry.url = &text[a..b];
            on_entry(entry);
        }
    }
}

#[cfg(test)]
pub fn parse_m3u_core(text: &str) -> Vec<NativeM3uEntry> {
    let mut out = Vec::with_capacity((text.len() / 160).max(16));
    parse_m3u_each(text, |e| {
        out.push(NativeM3uEntry {
            name: e.name.to_string(),
            url: e.url.to_string(),
            logo: e.logo.map(str::to_string),
            group: e.group.map(str::to_string),
            language: e.language.map(str::to_string),
            country: e.country.map(str::to_string),
            epg_id: e.epg_id.map(str::to_string),
            epg_name: e.epg_name.map(str::to_string),
            user_agent: e.user_agent.map(str::to_string),
            referrer: e.referrer.map(str::to_string),
        });
    });
    out
}

#[cfg(not(test))]
#[napi(js_name = "parseM3uNative")]
pub fn parse_m3u_native<'env>(env: &'env Env, text: String) -> Result<Array<'env>> {
    let mut entries: Vec<M3uSliceEntry<'_>> = Vec::with_capacity((text.len() / 160).max(16));
    parse_m3u_each(&text, |e| entries.push(e));
    let mut arr = env.create_array(entries.len() as u32)?;
    for (idx, e) in entries.into_iter().enumerate() {
        let mut obj = Object::new(env)?;
        obj.set_named_property("name", e.name)?;
        obj.set_named_property("url", e.url)?;
        if let Some(v) = e.logo {
            obj.set_named_property("logo", v)?;
        }
        if let Some(v) = e.group {
            obj.set_named_property("group", v)?;
        }
        if let Some(v) = e.language {
            obj.set_named_property("language", v)?;
        }
        if let Some(v) = e.country {
            obj.set_named_property("country", v)?;
        }
        if let Some(v) = e.epg_id {
            obj.set_named_property("epgId", v)?;
        }
        if let Some(v) = e.epg_name {
            obj.set_named_property("epgName", v)?;
        }
        if let Some(v) = e.user_agent {
            obj.set_named_property("userAgent", v)?;
        }
        if let Some(v) = e.referrer {
            obj.set_named_property("referrer", v)?;
        }
        arr.set(idx as u32, obj)?;
    }
    Ok(arr)
}

// ---------------------------------------------------------------------------
// Off-V8-Heap XMLTV EPG Engine (Single Arena + Flat POD Records)
// ---------------------------------------------------------------------------

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeEpgProgram {
    #[cfg_attr(not(test), napi(js_name = "channelId"))]
    pub channel_id: String,
    pub start: String,
    pub stop: String,
    pub title: String,
    pub desc: Option<String>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadEpgResult {
    pub count: u32,
    pub channels: u32,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NowNextResult {
    pub now: Option<NativeEpgProgram>,
    pub next: Option<NativeEpgProgram>,
}

/// Flat POD record indexing into `PlaylistEpg.arena` & `search_lower` — zero heap allocations per programme!
#[derive(Clone, Copy)]
struct StoredProgram {
    start_ms: i64,
    stop_ms: i64,
    title_off: u32,
    title_len: u32,
    desc_off: u32,
    desc_len: u32, // 0 => None
    chan_off: u32, // 0 => use bucket.channel_id
    chan_len: u32,
    search_off: u32,
    search_len: u32,
}

struct ChannelBucket {
    channel_id: Box<str>,
    max_duration_ms: i64,
    programs: Vec<StoredProgram>,
}

struct PlaylistEpg {
    arena: String,
    /// Contiguous pre-lowercased UTF-8 byte buffer (`title + '\0' + desc` per programme,
    /// separated by `'\0'` between programmes) for accelerated substring search.
    search_lower: Vec<u8>,
    /// Strictly ascending exclusive end byte offset in `search_lower` per indexed programme.
    search_ends: Vec<u32>,
    /// Parallel `(bucket_idx, prog_idx)` mapping each `search_ends` entry back to its programme.
    search_refs: Vec<(u32, u32)>,
    /// All channel buckets stored contiguously by index.
    buckets: Vec<ChannelBucket>,
    /// Keyed by uppercase channel ID -> index into `buckets` for case-insensitive lookup.
    by_channel: HashMap<Box<str>, usize>,
    total_count: usize,
}

impl PlaylistEpg {
    #[inline]
    fn title_of(&self, p: &StoredProgram) -> &str {
        let s = p.title_off as usize;
        &self.arena[s..s + p.title_len as usize]
    }

    #[inline]
    fn desc_of(&self, p: &StoredProgram) -> Option<&str> {
        if p.desc_len == 0 {
            None
        } else {
            let s = p.desc_off as usize;
            Some(&self.arena[s..s + p.desc_len as usize])
        }
    }

    #[inline]
    fn channel_of<'a>(&'a self, bucket: &'a ChannelBucket, p: &StoredProgram) -> &'a str {
        if p.chan_len == 0 {
            &bucket.channel_id
        } else {
            let s = p.chan_off as usize;
            &self.arena[s..s + p.chan_len as usize]
        }
    }

    #[inline]
    fn materialize(&self, bucket: &ChannelBucket, p: &StoredProgram) -> NativeEpgProgram {
        NativeEpgProgram {
            channel_id: self.channel_of(bucket, p).to_string(),
            start: ms_to_iso(p.start_ms),
            stop: ms_to_iso(p.stop_ms),
            title: self.title_of(p).to_string(),
            desc: self.desc_of(p).map(str::to_string),
        }
    }
}

static EPG_STORE: OnceLock<RwLock<HashMap<String, PlaylistEpg>>> = OnceLock::new();

fn epg_store() -> &'static RwLock<HashMap<String, PlaylistEpg>> {
    EPG_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[inline]
fn to_upper_key(s: &str) -> String {
    if s.is_ascii() {
        s.to_ascii_uppercase()
    } else {
        s.to_uppercase()
    }
}

#[inline]
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) as u64 + 2) / 5 + (d - 1) as u64;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe as i64 - 719468
}

#[inline]
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y, m as u32, d as u32)
}

#[inline(always)]
fn d2(b: &[u8], i: usize) -> i64 {
    if i + 2 > b.len() {
        return -1;
    }
    let a = b[i].wrapping_sub(b'0');
    let c = b[i + 1].wrapping_sub(b'0');
    if a <= 9 && c <= 9 {
        (a as i64) * 10 + (c as i64)
    } else {
        -1
    }
}

/// Parse XMLTV date (`"20240101120000 +0000"`, offset optional) directly to UTC epoch milliseconds.
pub fn xmltv_date_to_ms(s: &str) -> i64 {
    let b = s.as_bytes();
    let len = b.len();
    let mut start: isize =
        if len >= 8 && d2(b, 0) >= 0 && d2(b, 2) >= 0 && d2(b, 4) >= 0 && d2(b, 6) >= 0 {
            0
        } else {
            -1
        };
    if start < 0 {
        let mut run = 0usize;
        for (i, &c) in b.iter().enumerate() {
            if c.is_ascii_digit() {
                run += 1;
                if run == 8 {
                    start = (i - 7) as isize;
                    break;
                }
            } else {
                run = 0;
            }
        }
        if start < 0 {
            return 0;
        }
    }
    let st = start as usize;
    let y = d2(b, st) * 100 + d2(b, st + 2);
    let mo = d2(b, st + 4);
    let d = d2(b, st + 6);
    let mut p = st + 8;
    let mut h = 0i64;
    let mut mi = 0i64;
    let mut se = 0i64;
    let h2 = d2(b, p);
    if h2 >= 0 {
        h = h2;
        p += 2;
        let m2 = d2(b, p);
        if m2 >= 0 {
            mi = m2;
            p += 2;
            let s2 = d2(b, p);
            if s2 >= 0 {
                se = s2;
                p += 2;
            }
        }
    }
    while p < len && b[p] <= 32 {
        p += 1;
    }
    let mut offset_ms = 0i64;
    if p + 5 <= len && (b[p] == b'+' || b[p] == b'-') {
        let oh = d2(b, p + 1);
        let om = d2(b, p + 3);
        if oh >= 0 && om >= 0 {
            let sign = if b[p] == b'-' { -1 } else { 1 };
            offset_ms = sign * (oh * 60 + om) * 60_000;
        }
    }

    let mo0 = mo - 1;
    let y_adj = y + mo0.div_euclid(12);
    let m_adj = mo0.rem_euclid(12) + 1;
    let days = days_from_civil(y_adj, m_adj, 1) + (d - 1);
    (days * 86_400 + h * 3600 + mi * 60 + se) * 1000 - offset_ms
}

/// Format UTC epoch milliseconds into a stack `[u8; 24]` fast-path ISO 8601 string.
pub fn ms_to_iso(ms: i64) -> String {
    let total_secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let sod = total_secs.rem_euclid(86_400) as u32;
    let h = sod / 3600;
    let mi = (sod % 3600) / 60;
    let se = sod % 60;
    let (y, mo, d) = civil_from_days(days);

    if (0..=9999).contains(&y) {
        let yu = y as u32;
        let buf: [u8; 24] = [
            b'0' + (yu / 1000) as u8,
            b'0' + ((yu / 100) % 10) as u8,
            b'0' + ((yu / 10) % 10) as u8,
            b'0' + (yu % 10) as u8,
            b'-',
            b'0' + (mo / 10) as u8,
            b'0' + (mo % 10) as u8,
            b'-',
            b'0' + (d / 10) as u8,
            b'0' + (d % 10) as u8,
            b'T',
            b'0' + (h / 10) as u8,
            b'0' + (h % 10) as u8,
            b':',
            b'0' + (mi / 10) as u8,
            b'0' + (mi % 10) as u8,
            b':',
            b'0' + (se / 10) as u8,
            b'0' + (se % 10) as u8,
            b'.',
            b'0' + (millis / 100) as u8,
            b'0' + ((millis / 10) % 10) as u8,
            b'0' + (millis % 10) as u8,
            b'Z',
        ];
        // SAFETY: all 24 bytes are valid ASCII
        unsafe { String::from_utf8_unchecked(buf.to_vec()) }
    } else if y < 0 {
        format!(
            "-{:06}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            -y, mo, d, h, mi, se, millis
        )
    } else {
        format!(
            "+{:06}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            y, mo, d, h, mi, se, millis
        )
    }
}

#[inline]
fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    let nlen = needle.len();
    if nlen == 0 {
        return Some(0);
    }
    if nlen > hay.len() {
        return None;
    }
    let first = needle[0];
    if nlen == 1 {
        return hay.iter().position(|&b| b == first);
    }
    let last_off = nlen - 1;
    let last = needle[last_off];
    let limit = hay.len() - nlen;
    let mut i = 0usize;
    while i <= limit {
        {
            let rel = hay[i..=limit].iter().position(|&b| b == first)?;
            let at = i + rel;
            if hay[at + last_off] == last && hay[at + 1..at + last_off] == needle[1..last_off] {
                return Some(at);
            }
            i = at + 1;
        }
    }
    None
}

fn xml_attr<'a>(head: &'a str, name: &[u8], eq_quote: &[u8]) -> Option<&'a str> {
    let hb = head.as_bytes();
    let eq_len = eq_quote.len();
    let mut p = 0usize;
    while let Some(rel) = find_bytes(&hb[p..], eq_quote) {
        let at = p + rel;
        if at == 0 || hb[at - 1] <= 32 {
            let vstart = at + eq_len;
            if let Some(end_rel) = hb[vstart..].iter().position(|&b| b == b'"') {
                return Some(&head[vstart..vstart + end_rel]);
            }
            return None;
        }
        p = at + eq_len;
    }

    let nlen = name.len();
    let hlen = hb.len();
    p = 0;
    while let Some(rel) = find_bytes(&hb[p..], name) {
        let at = p + rel;
        p = at + nlen;
        if at > 0 && hb[at - 1] > 32 {
            continue;
        }
        let mut i = at + nlen;
        while i < hlen && hb[i] <= 32 {
            i += 1;
        }
        if i >= hlen || hb[i] != b'=' {
            continue;
        }
        i += 1;
        while i < hlen && hb[i] <= 32 {
            i += 1;
        }
        if i >= hlen {
            continue;
        }
        let q = hb[i];
        if q != b'"' && q != b'\'' {
            continue;
        }
        let vstart = i + 1;
        if let Some(end_rel) = hb[vstart..].iter().position(|&b| b == q) {
            return Some(&head[vstart..vstart + end_rel]);
        }
    }
    None
}

fn xml_tag_text<'a>(
    body: &'a str,
    plain_open: &[u8],
    prefix: &[u8],
    close: &[u8],
) -> Option<&'a str> {
    let bb = body.as_bytes();
    if let Some(fast) = find_bytes(bb, plain_open) {
        let vstart = fast + plain_open.len();
        if let Some(end_rel) = find_bytes(&bb[vstart..], close) {
            let trimmed = trim_ascii_ctrl_slice(&body[vstart..vstart + end_rel]);
            return if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
        }
    }
    let plen = prefix.len();
    let mut p = 0usize;
    while let Some(rel) = find_bytes(&bb[p..], prefix) {
        let at = p + rel;
        p = at + plen;
        if at + plen >= bb.len() {
            return None;
        }
        let ch = bb[at + plen];
        if ch != b'>' && ch > 32 {
            continue;
        }
        let gt = {
            let r = bb[at + plen..].iter().position(|&b| b == b'>')?;
            at + plen + r
        };
        let vstart = gt + 1;
        if let Some(end_rel) = find_bytes(&bb[vstart..], close) {
            let trimmed = trim_ascii_ctrl_slice(&body[vstart..vstart + end_rel]);
            return if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
        }
        return None;
    }
    None
}

#[inline]
fn strip_cdata(s: &str) -> &str {
    if s.starts_with("<![CDATA[") && s.ends_with("]]>") && s.len() >= 12 {
        &s[9..s.len() - 3]
    } else {
        s
    }
}

const MAX_ARENA_BYTES: usize = (u32::MAX as usize) - 65_536;

/// Push XML-entity-decoded slice directly into `arena` and return `(offset, len)`.
#[inline]
fn push_decoded_into_arena(arena: &mut String, s: &str) -> (u32, u32) {
    let start = arena.len();
    if start >= MAX_ARENA_BYTES || start.saturating_add(s.len()) > MAX_ARENA_BYTES {
        return (0, 0);
    }
    let b = s.as_bytes();
    if !b.contains(&b'&') {
        arena.push_str(s);
        return (start as u32, (arena.len() - start) as u32);
    }
    let len = b.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < len {
        if b[i] == b'&' {
            let rest = &b[i + 1..];
            let (ch, skip): (Option<char>, usize) = if rest.starts_with(b"amp;") {
                (Some('&'), 5)
            } else if rest.starts_with(b"lt;") {
                (Some('<'), 4)
            } else if rest.starts_with(b"gt;") {
                (Some('>'), 4)
            } else if rest.starts_with(b"quot;") {
                (Some('"'), 6)
            } else if rest.starts_with(b"#39;") {
                (Some('\''), 5)
            } else if rest.starts_with(b"apos;") {
                (Some('\''), 6)
            } else {
                (None, 0)
            };
            if let Some(c) = ch {
                arena.push_str(&s[copy_from..i]);
                arena.push(c);
                i += skip;
                copy_from = i;
                continue;
            }
        }
        i += 1;
    }
    arena.push_str(&s[copy_from..]);
    (start as u32, (arena.len() - start) as u32)
}

pub fn load_epg_xmltv_core(playlist_id: &str, xml_text: &str) -> LoadEpgResult {
    let bytes = xml_text.as_bytes();
    // Single arena holds all decoded titles/descriptions (eliminates ~1M mallocs on 500k progs!)
    let mut arena = String::with_capacity((xml_text.len() / 3).max(4096));
    let mut buckets: Vec<ChannelBucket> = Vec::with_capacity(512);
    let mut by_channel: HashMap<Box<str>, usize> = HashMap::with_capacity(512);
    let mut total_count = 0usize;
    let mut upper_buf = String::with_capacity(64);
    let mut pos = 0usize;

    while let Some(rel) = find_bytes(&bytes[pos..], b"<programme") {
        let at = pos + rel;
        let after_idx = at + 10;
        if after_idx >= bytes.len() {
            break;
        }
        let after = bytes[after_idx];
        if after > 32 && after != b'>' {
            pos = after_idx;
            continue;
        }
        let gt = match bytes[after_idx..].iter().position(|&b| b == b'>') {
            Some(r) => after_idx + r,
            None => break,
        };
        let end = match find_bytes(&bytes[gt + 1..], b"</programme>") {
            Some(r) => gt + 1 + r,
            None => break,
        };
        let head = &xml_text[after_idx..gt];
        if let (Some(start), Some(channel)) = (
            xml_attr(head, b"start", b"start=\""),
            xml_attr(head, b"channel", b"channel=\""),
        ) {
            if !start.is_empty() && !channel.is_empty() {
                let body = &xml_text[gt + 1..end];
                if let Some(title_raw) = xml_tag_text(body, b"<title>", b"<title", b"</title>") {
                    let stop = xml_attr(head, b"stop", b"stop=\"");
                    let desc_raw = xml_tag_text(body, b"<desc>", b"<desc", b"</desc>");
                    let start_ms = xmltv_date_to_ms(start);
                    let stop_ms = match stop {
                        Some(s) if !s.is_empty() => xmltv_date_to_ms(s),
                        _ => start_ms.saturating_add(3_600_000),
                    };
                    if arena.len() >= MAX_ARENA_BYTES {
                        break;
                    }
                    let (title_off, title_len) =
                        push_decoded_into_arena(&mut arena, strip_cdata(title_raw));
                    let (desc_off, desc_len) = match desc_raw {
                        Some(d) => push_decoded_into_arena(&mut arena, strip_cdata(d)),
                        None => (0, 0),
                    };
                    let dur = stop_ms.saturating_sub(start_ms).max(0);

                    upper_buf.clear();
                    if channel.is_ascii() {
                        for &ch in channel.as_bytes() {
                            upper_buf.push(ch.to_ascii_uppercase() as char);
                        }
                    } else {
                        upper_buf.push_str(&channel.to_uppercase());
                    }

                    if let Some(&bi) = by_channel.get(upper_buf.as_str()) {
                        let bucket = &mut buckets[bi];
                        let (chan_off, chan_len) = if bucket.channel_id.as_ref() == channel
                            || arena.len().saturating_add(channel.len()) > MAX_ARENA_BYTES
                        {
                            (0, 0)
                        } else {
                            let off = arena.len() as u32;
                            arena.push_str(channel);
                            (off, channel.len() as u32)
                        };
                        if dur > bucket.max_duration_ms {
                            bucket.max_duration_ms = dur;
                        }
                        bucket.programs.push(StoredProgram {
                            start_ms,
                            stop_ms,
                            title_off,
                            title_len,
                            desc_off,
                            desc_len,
                            chan_off,
                            chan_len,
                            search_off: 0,
                            search_len: 0,
                        });
                    } else {
                        let key: Box<str> = upper_buf.as_str().into();
                        let mut programs = Vec::with_capacity(64);
                        programs.push(StoredProgram {
                            start_ms,
                            stop_ms,
                            title_off,
                            title_len,
                            desc_off,
                            desc_len,
                            chan_off: 0,
                            chan_len: 0,
                            search_off: 0,
                            search_len: 0,
                        });
                        let bi = buckets.len();
                        buckets.push(ChannelBucket {
                            channel_id: channel.into(),
                            max_duration_ms: dur,
                            programs,
                        });
                        by_channel.insert(key, bi);
                    }
                    total_count += 1;
                }
            }
        }
        pos = end + 12;
    }

    for bucket in &mut buckets {
        bucket.programs.sort_by_key(|p| p.start_ms);
    }

    // Build contiguous pre-lowercased UTF-8 search buffer (`title + '\0' + desc` per programme,
    // terminated with '\0' between programmes) so `epg_search_core` scans linearly via `iter().position()`.
    let mut search_lower: Vec<u8> = Vec::with_capacity(
        arena
            .len()
            .saturating_add(total_count.saturating_mul(2))
            .min(MAX_ARENA_BYTES),
    );
    let mut search_ends: Vec<u32> = Vec::with_capacity(total_count);
    let mut search_refs: Vec<(u32, u32)> = Vec::with_capacity(total_count);
    let mut lower_scratch = String::with_capacity(256);

    'build_search: for (bi, bucket) in buckets.iter_mut().enumerate() {
        for (pi, item) in bucket.programs.iter_mut().enumerate() {
            let ts = item.title_off as usize;
            let title = &arena[ts..ts + item.title_len as usize];
            let desc = if item.desc_len == 0 {
                None
            } else {
                let ds = item.desc_off as usize;
                Some(&arena[ds..ds + item.desc_len as usize])
            };

            let start = search_lower.len();
            let desc_is_ascii = match desc {
                Some(d) => d.is_ascii(),
                None => true,
            };
            if title.is_ascii() && desc_is_ascii {
                let needed = title.len() + desc.map_or(0, |d| 1 + d.len()) + 1;
                if start.saturating_add(needed) > MAX_ARENA_BYTES {
                    break 'build_search;
                }
                search_lower.extend(title.bytes().map(|b| b.to_ascii_lowercase()));
                if let Some(d) = desc {
                    search_lower.push(0);
                    search_lower.extend(d.bytes().map(|b| b.to_ascii_lowercase()));
                }
            } else {
                lower_scratch.clear();
                if title.is_ascii() {
                    for &b in title.as_bytes() {
                        lower_scratch.push(b.to_ascii_lowercase() as char);
                    }
                } else {
                    lower_scratch.push_str(&title.to_lowercase());
                }
                if let Some(d) = desc {
                    lower_scratch.push('\0');
                    if d.is_ascii() {
                        for &b in d.as_bytes() {
                            lower_scratch.push(b.to_ascii_lowercase() as char);
                        }
                    } else {
                        lower_scratch.push_str(&d.to_lowercase());
                    }
                }
                let needed = lower_scratch.len() + 1;
                if start.saturating_add(needed) > MAX_ARENA_BYTES {
                    break 'build_search;
                }
                search_lower.extend_from_slice(lower_scratch.as_bytes());
            }

            let end = search_lower.len();
            search_lower.push(0);
            item.search_off = start as u32;
            item.search_len = (end - start) as u32;
            search_ends.push(end as u32);
            search_refs.push((bi as u32, pi as u32));
        }
    }

    let channels = buckets.len() as u32;
    let count = total_count as u32;
    let entry = PlaylistEpg {
        arena,
        search_lower,
        search_ends,
        search_refs,
        buckets,
        by_channel,
        total_count,
    };

    let old = if let Ok(mut guard) = epg_store().write() {
        let prev = guard.insert(playlist_id.to_string(), entry);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);

    LoadEpgResult { count, channels }
}

pub fn clear_epg_playlist_core(playlist_id: &str) {
    let old = if let Ok(mut guard) = epg_store().write() {
        let prev = guard.remove(playlist_id);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);
}

/// Reads up to `limit` (default 500) channel IDs directly from `playlist.buckets`.
pub fn epg_channel_ids_core(playlist_id: &str, limit: Option<u32>) -> Vec<String> {
    let cap = match limit {
        Some(0) => return Vec::new(),
        Some(n) => n as usize,
        None => 500,
    };
    let guard = match epg_store().read() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let playlist = match guard.get(playlist_id) {
        Some(p) => p,
        None => return Vec::new(),
    };
    let take_n = cap.min(playlist.buckets.len());
    let mut out = Vec::with_capacity(take_n);
    for bucket in playlist.buckets.iter().take(take_n) {
        out.push(bucket.channel_id.to_string());
    }
    out
}

pub fn epg_now_next_core(playlist_id: &str, channel_id: &str, now_ms: i64) -> NowNextResult {
    let guard = match epg_store().read() {
        Ok(g) => g,
        Err(_) => {
            return NowNextResult {
                now: None,
                next: None,
            }
        }
    };
    let playlist = match guard.get(playlist_id) {
        Some(p) => p,
        None => {
            return NowNextResult {
                now: None,
                next: None,
            }
        }
    };
    // Stack-allocated ASCII uppercase fast path (zero heap alloc for <= 64-byte channel IDs)
    let bucket = if channel_id.is_ascii() && channel_id.len() <= 64 {
        let mut stack_key = [0u8; 64];
        for (dst, &src) in stack_key.iter_mut().zip(channel_id.as_bytes().iter()) {
            *dst = src.to_ascii_uppercase();
        }
        // SAFETY: ASCII bytes are valid UTF-8
        let key_str = unsafe { std::str::from_utf8_unchecked(&stack_key[..channel_id.len()]) };
        match playlist.by_channel.get(key_str) {
            Some(&bi) if !playlist.buckets[bi].programs.is_empty() => &playlist.buckets[bi],
            _ => {
                return NowNextResult {
                    now: None,
                    next: None,
                }
            }
        }
    } else {
        let key = to_upper_key(channel_id);
        match playlist.by_channel.get(key.as_str()) {
            Some(&bi) if !playlist.buckets[bi].programs.is_empty() => &playlist.buckets[bi],
            _ => {
                return NowNextResult {
                    now: None,
                    next: None,
                }
            }
        }
    };

    let progs = &bucket.programs;
    // Monotonic floor by start_ms (handles arbitrary overlapping intervals with different stop_ms)
    let search_floor = now_ms.saturating_sub(bucket.max_duration_ms);
    let lo = progs.partition_point(|p| p.start_ms < search_floor);
    let mut now: Option<NativeEpgProgram> = None;
    let mut next: Option<NativeEpgProgram> = None;

    for item in &progs[lo..] {
        if item.start_ms > now_ms {
            next = Some(playlist.materialize(bucket, item));
            break;
        }
        if now.is_none() && item.start_ms <= now_ms && now_ms < item.stop_ms {
            now = Some(playlist.materialize(bucket, item));
        }
    }

    NowNextResult { now, next }
}

pub fn epg_window_core(
    playlist_id: &str,
    channel_ids: &[String],
    start_ms: i64,
    end_ms: i64,
) -> HashMap<String, Vec<NativeEpgProgram>> {
    let mut out = HashMap::new();
    if channel_ids.is_empty() || end_ms <= start_ms {
        return out;
    }
    let guard = match epg_store().read() {
        Ok(g) => g,
        Err(_) => return out,
    };
    let playlist = match guard.get(playlist_id) {
        Some(p) => p,
        None => return out,
    };

    for cid in channel_ids {
        let key = to_upper_key(cid);
        let bucket = match playlist.by_channel.get(key.as_str()) {
            Some(&bi) if !playlist.buckets[bi].programs.is_empty() => &playlist.buckets[bi],
            _ => continue,
        };
        let progs = &bucket.programs;
        let search_floor = start_ms.saturating_sub(bucket.max_duration_ms);
        let lo = progs.partition_point(|p| p.start_ms < search_floor);
        let mut matched: Vec<NativeEpgProgram> = Vec::new();
        for item in &progs[lo..] {
            if item.start_ms >= end_ms {
                break;
            }
            if item.stop_ms > start_ms {
                matched.push(playlist.materialize(bucket, item));
            }
        }
        if !matched.is_empty() {
            out.insert(cid.clone(), matched);
        }
    }

    out
}

#[cfg(test)]
#[inline]
fn contains_ascii_icase(hay: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if nlen > hay.len() {
        return false;
    }
    let first = needle_lower[0];
    let limit = hay.len() - nlen;
    let mut i = 0usize;
    while i <= limit {
        if hay[i].to_ascii_lowercase() == first {
            let matched = hay[i + 1..i + nlen]
                .iter()
                .zip(&needle_lower[1..])
                .all(|(&a, &b)| a.to_ascii_lowercase() == b);
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
}

#[inline]
fn push_lower_bytes(buf: &mut Vec<u8>, s: &str) {
    if s.is_ascii() {
        buf.extend(s.bytes().map(|b| b.to_ascii_lowercase()));
    } else {
        let lower = s.to_lowercase();
        buf.extend_from_slice(lower.as_bytes());
    }
}

pub fn epg_search_core(
    playlist_id: &str,
    query: &str,
    limit: Option<u32>,
) -> Vec<NativeEpgProgram> {
    let q = trim_ascii_ctrl_slice(query);
    if q.is_empty() {
        return Vec::new();
    }
    let cap = match limit {
        Some(0) => return Vec::new(),
        Some(n) => (n as usize).min(500),
        None => 50,
    };
    let guard = match epg_store().read() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let playlist = match guard.get(playlist_id) {
        Some(p) => p,
        None => return Vec::new(),
    };
    if playlist.total_count == 0 {
        return Vec::new();
    }

    let needle_owned: Vec<u8> = if q.is_ascii() {
        q.bytes().map(|b| b.to_ascii_lowercase()).collect()
    } else {
        q.to_lowercase().into_bytes()
    };
    let needle = needle_owned.as_slice();
    if needle.is_empty() {
        return Vec::new();
    }

    let mut hits: Vec<(i64, NativeEpgProgram)> = Vec::with_capacity(cap.min(64));

    if !needle.contains(&0) {
        let buf = playlist.search_lower.as_slice();
        let blen = buf.len();
        let mut scan = 0usize;
        while scan < blen {
            let rel = match find_bytes(&buf[scan..], needle) {
                Some(r) => r,
                None => break,
            };
            let at = scan + rel;
            let k = playlist
                .search_ends
                .partition_point(|&end| (end as usize) <= at);
            if k >= playlist.search_refs.len() {
                break;
            }
            let (bi, pi) = playlist.search_refs[k];
            let bucket = &playlist.buckets[bi as usize];
            let item = &bucket.programs[pi as usize];
            hits.push((item.start_ms, playlist.materialize(bucket, item)));
            if hits.len() >= cap {
                break;
            }
            scan = (item.search_off as usize) + (item.search_len as usize) + 1;
        }
    } else {
        let mut tmp = Vec::with_capacity(128);
        'outer_nul: for bucket in &playlist.buckets {
            for item in &bucket.programs {
                tmp.clear();
                push_lower_bytes(&mut tmp, playlist.title_of(item));
                let mut matched = find_bytes(&tmp, needle).is_some();
                if !matched {
                    if let Some(d) = playlist.desc_of(item) {
                        tmp.clear();
                        push_lower_bytes(&mut tmp, d);
                        matched = find_bytes(&tmp, needle).is_some();
                    }
                }
                if matched {
                    hits.push((item.start_ms, playlist.materialize(bucket, item)));
                    if hits.len() >= cap {
                        break 'outer_nul;
                    }
                }
            }
        }
    }

    hits.sort_by_key(|(start_ms, _)| *start_ms);
    hits.into_iter().map(|(_, p)| p).collect()
}

pub fn epg_now_next_f64(playlist_id: &str, channel_id: &str, now_ms: f64) -> NowNextResult {
    if !now_ms.is_finite() {
        return NowNextResult {
            now: None,
            next: None,
        };
    }
    epg_now_next_core(playlist_id, channel_id, now_ms as i64)
}

pub fn epg_window_f64(
    playlist_id: &str,
    channel_ids: &[String],
    start_ms: f64,
    end_ms: f64,
) -> HashMap<String, Vec<NativeEpgProgram>> {
    if !start_ms.is_finite() || !end_ms.is_finite() {
        return HashMap::new();
    }
    epg_window_core(playlist_id, channel_ids, start_ms as i64, end_ms as i64)
}

pub fn epg_total_count_core() -> u32 {
    epg_store()
        .read()
        .map(|g| g.values().map(|p| p.total_count).sum::<usize>() as u32)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Off-V8-Heap IPTV Channel Arena (`loadIptvChannelsNative`,
// `clearIptvChannelsNative`, `queryIptvChannelsNative`)
// ---------------------------------------------------------------------------

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelQueryResult {
    pub total: u32,
    pub indices: Vec<u32>,
}

/// Flat 32-byte POD record indexing into `ChannelArena.arena` (zero per-channel heap allocs).
#[derive(Clone, Copy, Default)]
struct ChannelRecord {
    name_off: u32,
    name_len: u32,
    group_off: u32,
    group_len: u32,
    lang_off: u32,
    lang_len: u32,
    country_off: u32,
    country_len: u32,
}

const CHANNEL_BIGRAM_BUCKETS: usize = 36 * 36;
const CHANNEL_BIGRAM_MIN_LEN: usize = 256;

struct ChannelArena {
    arena: String,
    channels: Vec<ChannelRecord>,
    by_group: HashMap<String, Vec<u32>>,
    by_lang: HashMap<String, Vec<u32>>,
    by_country: HashMap<String, Vec<u32>>,
    /// Optional 2-byte ASCII alphanumeric bigram posting lists over channel names
    /// (empty when `channels.len() < CHANNEL_BIGRAM_MIN_LEN`).
    name_bigrams: Vec<Vec<u32>>,
    /// Marks bigrams that exceeded the selectivity threshold and were dropped.
    name_bigram_overflow: Vec<bool>,
}

impl ChannelArena {
    #[inline(always)]
    fn slice(&self, off: u32, len: u32) -> &str {
        if len == 0 {
            ""
        } else {
            let s = off as usize;
            &self.arena[s..s + len as usize]
        }
    }

    #[inline(always)]
    fn name_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.name_off, r.name_len)
    }

    #[cfg(test)]
    #[inline(always)]
    fn group_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.group_off, r.group_len)
    }

    #[cfg(test)]
    #[inline(always)]
    fn lang_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.lang_off, r.lang_len)
    }

    #[cfg(test)]
    #[inline(always)]
    fn country_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.country_off, r.country_len)
    }
}

#[inline(always)]
fn ascii_alnum_index(b: u8) -> Option<usize> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as usize),
        b'a'..=b'z' => Some((b - b'a' + 10) as usize),
        _ => None,
    }
}

#[inline]
fn push_posting_unique(map: &mut HashMap<String, Vec<u32>>, key: &str, idx: u32) {
    if key.is_empty() {
        return;
    }
    if let Some(list) = map.get_mut(key) {
        if list.last().copied() != Some(idx) {
            list.push(idx);
        }
    } else {
        let mut list = Vec::with_capacity(8);
        list.push(idx);
        map.insert(key.to_string(), list);
    }
}

#[inline]
fn index_facet_field(map: &mut HashMap<String, Vec<u32>>, stored_lower: &str, idx: u32) {
    if stored_lower.is_empty() {
        return;
    }
    push_posting_unique(map, stored_lower, idx);
    if stored_lower.as_bytes().contains(&b';') {
        for part in stored_lower.split(';') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && trimmed != stored_lower {
                push_posting_unique(map, trimmed, idx);
            }
        }
    }
}

fn intersect_sorted_u32(a: &[u32], b: &[u32]) -> Vec<u32> {
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if small.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(small.len().min(1024));
    if large.len() > small.len().saturating_mul(16) {
        let mut lo = 0usize;
        for &x in small {
            if lo >= large.len() {
                break;
            }
            match large[lo..].binary_search(&x) {
                Ok(rel) => {
                    out.push(x);
                    lo += rel + 1;
                }
                Err(rel) => {
                    lo += rel;
                }
            }
        }
        return out;
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < small.len() && j < large.len() {
        let va = small[i];
        let vb = large[j];
        if va == vb {
            out.push(va);
            i += 1;
            j += 1;
        } else if va < vb {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

#[inline(always)]
fn matches_query_tokens(name_bytes: &[u8], single_tok: Option<&[u8]>, q_tokens: &[&[u8]]) -> bool {
    if let Some(tok) = single_tok {
        find_bytes(name_bytes, tok).is_some()
    } else {
        for &tok in q_tokens {
            if find_bytes(name_bytes, tok).is_none() {
                return false;
            }
        }
        true
    }
}

static CHANNEL_STORE: OnceLock<RwLock<HashMap<String, ChannelArena>>> = OnceLock::new();

fn channel_store() -> &'static RwLock<HashMap<String, ChannelArena>> {
    CHANNEL_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[inline]
fn push_lower_into_arena(arena: &mut String, raw: &str) -> (u32, u32) {
    let trimmed = raw.trim();
    if trimmed.is_empty() || arena.len() >= MAX_ARENA_BYTES {
        return (0, 0);
    }
    let start = arena.len();
    if trimmed.is_ascii() {
        if start.saturating_add(trimmed.len()) > MAX_ARENA_BYTES {
            return (0, 0);
        }
        for &b in trimmed.as_bytes() {
            arena.push(b.to_ascii_lowercase() as char);
        }
    } else {
        let lower = trimmed.to_lowercase();
        if start.saturating_add(lower.len()) > MAX_ARENA_BYTES {
            return (0, 0);
        }
        arena.push_str(&lower);
    }
    (start as u32, (arena.len() - start) as u32)
}

#[inline(always)]
fn skip_json_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

#[inline]
fn json_hex4(b: &[u8], pos: usize) -> Option<u16> {
    if pos + 4 > b.len() {
        return None;
    }
    let mut v: u16 = 0;
    for &c in &b[pos..pos + 4] {
        let d = match c {
            b'0'..=b'9' => (c - b'0') as u16,
            b'a'..=b'f' => (c - b'a' + 10) as u16,
            b'A'..=b'F' => (c - b'A' + 10) as u16,
            _ => return None,
        };
        v = (v << 4) | d;
    }
    Some(v)
}

#[inline]
fn skip_json_string_bytes(b: &[u8], pos: usize) -> Option<usize> {
    let len = b.len();
    if pos >= len || b[pos] != b'"' {
        return None;
    }
    let mut i = pos + 1;
    while i < len {
        let c = b[i];
        if c == b'"' {
            return Some(i + 1);
        }
        if c == b'\\' {
            i += 2;
            continue;
        }
        i += 1;
    }
    None
}

/// Iterative, stack-overflow-proof JSON value skipper for unknown/ignored fields.
fn skip_json_value(b: &[u8], pos: usize) -> Option<usize> {
    let len = b.len();
    let i = skip_json_ws(b, pos);
    if i >= len {
        return None;
    }
    match b[i] {
        b'"' => skip_json_string_bytes(b, i),
        b'{' | b'[' => {
            let mut depth: usize = 1;
            let mut p = i + 1;
            while p < len && depth > 0 {
                match b[p] {
                    b'"' => {
                        p = skip_json_string_bytes(b, p)?;
                        continue;
                    }
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => depth -= 1,
                    _ => {}
                }
                p += 1;
            }
            if depth == 0 {
                Some(p)
            } else {
                None
            }
        }
        _ => {
            let mut p = i;
            while p < len && !matches!(b[p], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
                p += 1;
            }
            if p > i {
                Some(p)
            } else {
                None
            }
        }
    }
}

/// Parse a JSON string starting at `b[pos] == b'"'`.
/// Returns `Some((Some(borrowed), next_pos))` on the zero-copy fast path, or
/// `Some((None, next_pos))` when escapes were decoded into `scratch`.
fn scan_json_string<'a>(
    json: &'a str,
    pos: usize,
    scratch: &mut String,
) -> Option<(Option<&'a str>, usize)> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'"' {
        return None;
    }
    let start = pos + 1;
    let mut i = start;
    while i < len {
        let c = b[i];
        if c == b'"' {
            return Some((Some(&json[start..i]), i + 1));
        }
        if c == b'\\' {
            break;
        }
        i += 1;
    }
    if i >= len {
        return None;
    }

    scratch.clear();
    scratch.push_str(&json[start..i]);
    let mut copy_from = i;
    while i < len {
        let c = b[i];
        if c == b'"' {
            if copy_from < i {
                scratch.push_str(&json[copy_from..i]);
            }
            return Some((None, i + 1));
        }
        if c == b'\\' {
            if copy_from < i {
                scratch.push_str(&json[copy_from..i]);
            }
            if i + 1 >= len {
                return None;
            }
            match b[i + 1] {
                b'"' => {
                    scratch.push('"');
                    i += 2;
                }
                b'\\' => {
                    scratch.push('\\');
                    i += 2;
                }
                b'/' => {
                    scratch.push('/');
                    i += 2;
                }
                b'b' => {
                    scratch.push('\u{0008}');
                    i += 2;
                }
                b'f' => {
                    scratch.push('\u{000C}');
                    i += 2;
                }
                b'n' => {
                    scratch.push('\n');
                    i += 2;
                }
                b'r' => {
                    scratch.push('\r');
                    i += 2;
                }
                b't' => {
                    scratch.push('\t');
                    i += 2;
                }
                b'u' => {
                    if let Some(u1) = json_hex4(b, i + 2) {
                        if (0xD800..=0xDBFF).contains(&u1)
                            && i + 11 < len
                            && b[i + 6] == b'\\'
                            && b[i + 7] == b'u'
                        {
                            if let Some(u2) = json_hex4(b, i + 8) {
                                if (0xDC00..=0xDFFF).contains(&u2) {
                                    let cp = 0x10000
                                        + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                                    scratch.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
                                    i += 12;
                                    copy_from = i;
                                    continue;
                                }
                            }
                        }
                        if (0xD800..=0xDFFF).contains(&u1) {
                            scratch.push('\u{FFFD}');
                        } else {
                            scratch.push(char::from_u32(u1 as u32).unwrap_or('\u{FFFD}'));
                        }
                        i += 6;
                    } else {
                        scratch.push('u');
                        i += 2;
                    }
                }
                _ => {
                    let ch = json[i + 1..].chars().next()?;
                    scratch.push(ch);
                    i += 1 + ch.len_utf8();
                }
            }
            copy_from = i;
            continue;
        }
        i += 1;
    }
    None
}

/// Zero-dependency streaming JSON array parser into the off-V8-heap IPTV Channel Arena.
/// Accepts lightweight `[{name, group, language, country}]` or full `IptvChannel[]`.
pub fn load_iptv_channels_core(playlist_id: &str, channels_json: &str) -> u32 {
    let json = channels_json
        .strip_prefix('\u{feff}')
        .unwrap_or(channels_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_json_ws(b, 0);

    let mut arena = String::with_capacity((len / 3).clamp(256, 32 * 1024 * 1024));
    let mut channels: Vec<ChannelRecord> = Vec::with_capacity((len / 80).clamp(16, 262_144));
    let mut by_group: HashMap<String, Vec<u32>> = HashMap::with_capacity(64);
    let mut by_lang: HashMap<String, Vec<u32>> = HashMap::with_capacity(32);
    let mut by_country: HashMap<String, Vec<u32>> = HashMap::with_capacity(64);
    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(128);

    if i < len && b[i] == b'[' {
        i = skip_json_ws(b, i + 1);
        while i < len && b[i] != b']' {
            if b[i] == b'{' {
                let mut rec = ChannelRecord::default();
                i = skip_json_ws(b, i + 1);
                let mut obj_closed = false;
                while i < len {
                    if b[i] == b'}' {
                        i += 1;
                        obj_closed = true;
                        break;
                    }
                    if b[i] != b'"' {
                        break;
                    }
                    let (key_opt, after_key) = match scan_json_string(json, i, &mut key_scratch) {
                        Some(v) => v,
                        None => break,
                    };
                    let field_id: u8 = match key_opt.unwrap_or(key_scratch.as_str()) {
                        "name" => 1,
                        "group" => 2,
                        "language" => 3,
                        "country" => 4,
                        _ => 0,
                    };
                    i = skip_json_ws(b, after_key);
                    if i >= len || b[i] != b':' {
                        break;
                    }
                    i = skip_json_ws(b, i + 1);
                    if i >= len {
                        break;
                    }
                    if field_id != 0 && b[i] == b'"' {
                        let (val_opt, after_val) = match scan_json_string(json, i, &mut val_scratch)
                        {
                            Some(v) => v,
                            None => break,
                        };
                        let val = val_opt.unwrap_or(val_scratch.as_str());
                        let (off, vlen) = push_lower_into_arena(&mut arena, val);
                        match field_id {
                            1 => {
                                rec.name_off = off;
                                rec.name_len = vlen;
                            }
                            2 => {
                                rec.group_off = off;
                                rec.group_len = vlen;
                            }
                            3 => {
                                rec.lang_off = off;
                                rec.lang_len = vlen;
                            }
                            4 => {
                                rec.country_off = off;
                                rec.country_len = vlen;
                            }
                            _ => {}
                        }
                        i = skip_json_ws(b, after_val);
                    } else {
                        match skip_json_value(b, i) {
                            Some(after_val) => i = skip_json_ws(b, after_val),
                            None => break,
                        }
                    }
                    if i < len && b[i] == b',' {
                        i = skip_json_ws(b, i + 1);
                    } else if i < len && b[i] == b'}' {
                        i += 1;
                        obj_closed = true;
                        break;
                    } else {
                        break;
                    }
                }
                if !obj_closed {
                    break;
                }
                let idx = channels.len() as u32;
                if rec.group_len > 0 {
                    let gs = rec.group_off as usize;
                    index_facet_field(&mut by_group, &arena[gs..gs + rec.group_len as usize], idx);
                }
                if rec.lang_len > 0 {
                    let ls = rec.lang_off as usize;
                    index_facet_field(&mut by_lang, &arena[ls..ls + rec.lang_len as usize], idx);
                }
                if rec.country_len > 0 {
                    let cs = rec.country_off as usize;
                    index_facet_field(
                        &mut by_country,
                        &arena[cs..cs + rec.country_len as usize],
                        idx,
                    );
                }
                channels.push(rec);
            } else {
                match skip_json_value(b, i) {
                    Some(after_val) => {
                        channels.push(ChannelRecord::default());
                        i = after_val;
                    }
                    None => break,
                }
            }
            i = skip_json_ws(b, i);
            if i < len && b[i] == b',' {
                i = skip_json_ws(b, i + 1);
            } else {
                break;
            }
        }
    }

    let (name_bigrams, name_bigram_overflow) = if channels.len() >= CHANNEL_BIGRAM_MIN_LEN {
        let max_posting = (channels.len() / 2).clamp(512, 65_536);
        let mut bigrams: Vec<Vec<u32>> = vec![Vec::new(); CHANNEL_BIGRAM_BUCKETS];
        let mut overflow: Vec<bool> = vec![false; CHANNEL_BIGRAM_BUCKETS];
        for (idx, rec) in channels.iter().enumerate() {
            if rec.name_len < 2 {
                continue;
            }
            let ns = rec.name_off as usize;
            let nb = &arena.as_bytes()[ns..ns + rec.name_len as usize];
            let idx_u32 = idx as u32;
            for w in nb.windows(2) {
                if let (Some(a), Some(b_ch)) = (ascii_alnum_index(w[0]), ascii_alnum_index(w[1])) {
                    let code = a * 36 + b_ch;
                    if overflow[code] {
                        continue;
                    }
                    let list = &mut bigrams[code];
                    if list.last().copied() != Some(idx_u32) {
                        if list.len() >= max_posting {
                            list.clear();
                            list.shrink_to_fit();
                            overflow[code] = true;
                        } else {
                            list.push(idx_u32);
                        }
                    }
                }
            }
        }
        (bigrams, overflow)
    } else {
        (Vec::new(), Vec::new())
    };

    let count = channels.len() as u32;
    let entry = ChannelArena {
        arena,
        channels,
        by_group,
        by_lang,
        by_country,
        name_bigrams,
        name_bigram_overflow,
    };
    let old = if let Ok(mut guard) = channel_store().write() {
        let prev = guard.insert(playlist_id.to_string(), entry);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);
    count
}

pub fn clear_iptv_channels_core(playlist_id: &str) {
    let old = if let Ok(mut guard) = channel_store().write() {
        let prev = guard.remove(playlist_id);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);
}

#[cfg(test)]
#[inline]
fn matches_tag_filter(stored: &str, filter_lower: &str) -> bool {
    if stored == filter_lower {
        return true;
    }
    if stored.as_bytes().contains(&b';') {
        for part in stored.split(';') {
            if part.trim() == filter_lower {
                return true;
            }
        }
    }
    false
}

#[inline(always)]
fn matches_health(idx: usize, mask: &[u8], mode: u32) -> bool {
    let status = mask.get(idx).copied().unwrap_or(0);
    match mode {
        1 => status != 2, // hideOffline: excludes 2 (offline)
        2 => status == 1, // workingOnly: requires 1 (ok)
        3 => status == 2, // offlineOnly: requires 2 (offline)
        _ => true,        // 0 = all
    }
}

/// Ultra-fast multi-filter substring/token matcher over the off-V8-heap channel arena
/// using inverted facet posting lists and optional 2-byte ASCII bigram candidate narrowing.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn query_iptv_channels_core(
    playlist_id: &str,
    query: &str,
    group: &str,
    language: &str,
    country: &str,
    offset: f64,
    limit: f64,
) -> ChannelQueryResult {
    query_iptv_channels_with_health_core(
        playlist_id,
        query,
        group,
        language,
        country,
        offset,
        limit,
        None,
        None,
    )
}

/// Extended channel query with optional per-channel health status mask (`0=unknown, 1=ok, 2=offline`)
/// and filter mode (`0=all, 1=hideOffline, 2=workingOnly, 3=offlineOnly`).
#[allow(clippy::too_many_arguments)]
pub fn query_iptv_channels_with_health_core(
    playlist_id: &str,
    query: &str,
    group: &str,
    language: &str,
    country: &str,
    offset: f64,
    limit: f64,
    health_mask: Option<&[u8]>,
    health_mode: Option<u32>,
) -> ChannelQueryResult {
    let guard = match channel_store().read() {
        Ok(g) => g,
        Err(_) => {
            return ChannelQueryResult {
                total: 0,
                indices: Vec::new(),
            }
        }
    };
    let arena = match guard.get(playlist_id) {
        Some(a) => a,
        None => {
            return ChannelQueryResult {
                total: 0,
                indices: Vec::new(),
            }
        }
    };

    let off = if offset.is_finite() && offset > 0.0 {
        (offset.floor() as u64).min(usize::MAX as u64) as usize
    } else {
        0
    };
    let lim = if limit.is_finite() && limit > 0.0 {
        (limit.floor() as u64).min(arena.channels.len() as u64) as usize
    } else {
        0
    };

    let health_filter: Option<(&[u8], u32)> = match (health_mask, health_mode) {
        (Some(mask), Some(mode @ 1..=3)) => Some((mask, mode)),
        _ => None,
    };

    let q_trim = query.trim();
    let g_trim = group.trim();
    let l_trim = language.trim();
    let c_trim = country.trim();

    let g_lower = if g_trim.is_empty() {
        String::new()
    } else if g_trim.is_ascii() {
        g_trim.to_ascii_lowercase()
    } else {
        g_trim.to_lowercase()
    };
    let l_lower = if l_trim.is_empty() {
        String::new()
    } else if l_trim.is_ascii() {
        l_trim.to_ascii_lowercase()
    } else {
        l_trim.to_lowercase()
    };
    let c_lower = if c_trim.is_empty() {
        String::new()
    } else if c_trim.is_ascii() {
        c_trim.to_ascii_lowercase()
    } else {
        c_trim.to_lowercase()
    };
    let q_lower = if q_trim.is_empty() {
        String::new()
    } else if q_trim.is_ascii() {
        q_trim.to_ascii_lowercase()
    } else {
        q_trim.to_lowercase()
    };
    let q_tokens: Vec<&[u8]> = if q_lower.is_empty() {
        Vec::new()
    } else {
        q_lower.split_whitespace().map(str::as_bytes).collect()
    };

    let has_group = !g_lower.is_empty();
    let has_lang = !l_lower.is_empty();
    let has_country = !c_lower.is_empty();
    let has_query = !q_tokens.is_empty();

    if !has_group && !has_lang && !has_country && !has_query && health_filter.is_none() {
        let total = arena.channels.len();
        if off >= total || lim == 0 {
            return ChannelQueryResult {
                total: total as u32,
                indices: Vec::new(),
            };
        }
        let end = off.saturating_add(lim).min(total);
        let indices: Vec<u32> = (off..end).map(|idx| idx as u32).collect();
        return ChannelQueryResult {
            total: total as u32,
            indices,
        };
    }

    // 1) Look up inverted facet posting lists (immediate empty return if any active facet misses)
    let mut facet_lists: Vec<&[u32]> = Vec::with_capacity(3);
    if has_group {
        match arena.by_group.get(g_lower.as_str()) {
            Some(list) if !list.is_empty() => facet_lists.push(list.as_slice()),
            _ => {
                return ChannelQueryResult {
                    total: 0,
                    indices: Vec::new(),
                }
            }
        }
    }
    if has_lang {
        match arena.by_lang.get(l_lower.as_str()) {
            Some(list) if !list.is_empty() => facet_lists.push(list.as_slice()),
            _ => {
                return ChannelQueryResult {
                    total: 0,
                    indices: Vec::new(),
                }
            }
        }
    }
    if has_country {
        match arena.by_country.get(c_lower.as_str()) {
            Some(list) if !list.is_empty() => facet_lists.push(list.as_slice()),
            _ => {
                return ChannelQueryResult {
                    total: 0,
                    indices: Vec::new(),
                }
            }
        }
    }

    // 2) Collect non-overflowed 2-byte ASCII alphanumeric bigram posting lists when built
    let mut bigram_lists: Vec<&[u32]> = Vec::new();
    if has_query && !arena.name_bigrams.is_empty() {
        let mut codes: Vec<usize> = Vec::with_capacity(16);
        for &tok in &q_tokens {
            if tok.len() >= 2 {
                for w in tok.windows(2) {
                    if let (Some(a), Some(b_ch)) =
                        (ascii_alnum_index(w[0]), ascii_alnum_index(w[1]))
                    {
                        let code = a * 36 + b_ch;
                        if !arena.name_bigram_overflow[code] {
                            if arena.name_bigrams[code].is_empty() {
                                return ChannelQueryResult {
                                    total: 0,
                                    indices: Vec::new(),
                                };
                            }
                            if !codes.contains(&code) {
                                codes.push(code);
                            }
                        }
                    }
                }
            }
        }
        for code in codes {
            bigram_lists.push(arena.name_bigrams[code].as_slice());
        }
        bigram_lists.sort_unstable_by_key(|l| l.len());
    }

    // 3) Combine facet + selectively useful bigram posting lists in ascending-length order
    let mut lists: Vec<&[u32]> = Vec::with_capacity(6);
    if !facet_lists.is_empty() {
        facet_lists.sort_unstable_by_key(|l| l.len());
        let min_facet_len = facet_lists[0].len();
        lists.extend_from_slice(&facet_lists);
        if min_facet_len > 32 {
            for &bl in bigram_lists.iter().take(2) {
                if bl.len() < min_facet_len || min_facet_len > 512 {
                    lists.push(bl);
                }
            }
        }
        lists.sort_unstable_by_key(|l| l.len());
    } else if !bigram_lists.is_empty() {
        for &bl in bigram_lists.iter().take(3) {
            lists.push(bl);
        }
    }

    let mut intersected: Vec<u32>;
    let candidates: Option<&[u32]> = if lists.is_empty() {
        None
    } else if lists.len() == 1 {
        Some(lists[0])
    } else {
        intersected = intersect_sorted_u32(lists[0], lists[1]);
        for &next_list in &lists[2..] {
            if intersected.is_empty() {
                break;
            }
            intersected = intersect_sorted_u32(&intersected, next_list);
        }
        Some(intersected.as_slice())
    };

    let single_tok: Option<&[u8]> = if q_tokens.len() == 1 {
        Some(q_tokens[0])
    } else {
        None
    };

    if let Some(cand_slice) = candidates {
        if !has_query && health_filter.is_none() {
            let total = cand_slice.len();
            if off >= total || lim == 0 {
                return ChannelQueryResult {
                    total: total as u32,
                    indices: Vec::new(),
                };
            }
            let end = off.saturating_add(lim).min(total);
            return ChannelQueryResult {
                total: total as u32,
                indices: cand_slice[off..end].to_vec(),
            };
        }

        let mut total: u32 = 0;
        let mut indices: Vec<u32> = Vec::with_capacity(lim.min(1024));
        for &idx in cand_slice {
            if let Some((mask, mode)) = health_filter {
                if !matches_health(idx as usize, mask, mode) {
                    continue;
                }
            }
            if has_query {
                let rec = &arena.channels[idx as usize];
                let name_bytes = arena.name_of(rec).as_bytes();
                if !matches_query_tokens(name_bytes, single_tok, &q_tokens) {
                    continue;
                }
            }
            if (total as usize) >= off && indices.len() < lim {
                indices.push(idx);
            }
            total = total.saturating_add(1);
        }
        return ChannelQueryResult { total, indices };
    }

    // Fallback: fast contiguous scan over all channels (small playlist, health-only, or non-bigram query)
    let mut total: u32 = 0;
    let mut indices: Vec<u32> = Vec::with_capacity(lim.min(1024));
    for (idx, rec) in arena.channels.iter().enumerate() {
        if let Some((mask, mode)) = health_filter {
            if !matches_health(idx, mask, mode) {
                continue;
            }
        }
        if has_query {
            let name_bytes = arena.name_of(rec).as_bytes();
            if !matches_query_tokens(name_bytes, single_tok, &q_tokens) {
                continue;
            }
        }
        if (total as usize) >= off && indices.len() < lim {
            indices.push(idx as u32);
        }
        total = total.saturating_add(1);
    }

    ChannelQueryResult { total, indices }
}

#[cfg(not(test))]
#[napi(js_name = "loadEpgXmltvNative")]
pub fn load_epg_xmltv_native(playlist_id: String, xml_text: String) -> LoadEpgResult {
    load_epg_xmltv_core(&playlist_id, &xml_text)
}

#[cfg(not(test))]
#[napi(js_name = "clearEpgPlaylistNative")]
pub fn clear_epg_playlist_native(playlist_id: String) {
    clear_epg_playlist_core(&playlist_id);
}

#[cfg(not(test))]
#[napi(js_name = "epgNowNextNative")]
pub fn epg_now_next_native(playlist_id: String, channel_id: String, now_ms: f64) -> NowNextResult {
    epg_now_next_f64(&playlist_id, &channel_id, now_ms)
}

#[cfg(not(test))]
#[napi(js_name = "epgWindowNative")]
pub fn epg_window_native(
    playlist_id: String,
    channel_ids: Vec<String>,
    start_ms: f64,
    end_ms: f64,
) -> HashMap<String, Vec<NativeEpgProgram>> {
    epg_window_f64(&playlist_id, &channel_ids, start_ms, end_ms)
}

#[cfg(not(test))]
#[napi(js_name = "epgSearchNative")]
pub fn epg_search_native(
    playlist_id: String,
    query: String,
    limit: Option<u32>,
) -> Vec<NativeEpgProgram> {
    epg_search_core(&playlist_id, &query, limit)
}

#[cfg(not(test))]
#[napi(js_name = "epgTotalCountNative")]
pub fn epg_total_count_native() -> u32 {
    epg_total_count_core()
}

#[cfg(not(test))]
#[napi(js_name = "epgChannelIdsNative")]
pub fn epg_channel_ids_native(playlist_id: String, limit: Option<u32>) -> Vec<String> {
    epg_channel_ids_core(&playlist_id, limit)
}

#[cfg(not(test))]
#[napi(js_name = "loadIptvChannelsNative")]
pub fn load_iptv_channels_native(playlist_id: String, channels_json: String) -> u32 {
    load_iptv_channels_core(&playlist_id, &channels_json)
}

#[cfg(not(test))]
#[napi(js_name = "clearIptvChannelsNative")]
pub fn clear_iptv_channels_native(playlist_id: String) {
    clear_iptv_channels_core(&playlist_id);
}

#[cfg(not(test))]
#[napi(js_name = "queryIptvChannelsNative")]
#[allow(clippy::too_many_arguments)]
pub fn query_iptv_channels_native(
    playlist_id: String,
    query: String,
    group: String,
    language: String,
    country: String,
    offset: f64,
    limit: f64,
    health_mask: Option<Buffer>,
    health_mode: Option<u32>,
) -> ChannelQueryResult {
    query_iptv_channels_with_health_core(
        &playlist_id,
        &query,
        &group,
        &language,
        &country,
        offset,
        limit,
        health_mask.as_ref().map(AsRef::as_ref),
        health_mode,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_m3u_with_quoted_commas_and_vlcopt() {
        let m3u = "#EXTM3U\n#EXTINF:-1 tvg-id=\"ch1\" tvg-name=\"BBC, World\" tvg-logo=\"http://l/1.png\" group-title=\"News\" tvg-country=\"GB\" tvg-language=\"English\",BBC World, Live\n#EXTVLCOPT:http-user-agent=MyUA/1.0\n#EXTVLCOPT:http-referer=https://ref.test/\nhttp://stream.test/1.m3u8\n";
        let entries = parse_m3u_core(m3u);
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(e.name, "BBC World, Live");
        assert_eq!(e.url, "http://stream.test/1.m3u8");
        assert_eq!(e.epg_id.as_deref(), Some("ch1"));
        assert_eq!(e.epg_name.as_deref(), Some("BBC, World"));
        assert_eq!(e.logo.as_deref(), Some("http://l/1.png"));
        assert_eq!(e.group.as_deref(), Some("News"));
        assert_eq!(e.country.as_deref(), Some("GB"));
        assert_eq!(e.language.as_deref(), Some("English"));
        assert_eq!(e.user_agent.as_deref(), Some("MyUA/1.0"));
        assert_eq!(e.referrer.as_deref(), Some("https://ref.test/"));
    }

    #[test]
    fn parses_xmltv_dates_with_offsets_and_queries_now_next_window_search() {
        assert_eq!(
            ms_to_iso(xmltv_date_to_ms("20240101120000 +0000")),
            "2024-01-01T12:00:00.000Z"
        );
        assert_eq!(
            ms_to_iso(xmltv_date_to_ms("20240101120000 +0530")),
            "2024-01-01T06:30:00.000Z"
        );
        assert_eq!(
            ms_to_iso(xmltv_date_to_ms("20240229233000 -0200")),
            "2024-03-01T01:30:00.000Z"
        );

        let xml = r#"<tv>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="news.tv">
  <title><![CDATA[Midday &amp; News]]></title><desc>World &lt;headlines&gt;</desc>
</programme>
<programme channel="news.tv" start="20240101130000 +0000">
  <title lang="en">Afternoon Report</title>
</programme>
<programme start="20240101123000 +0000" stop="20240101140000 +0000" channel="sports.tv">
  <title>Champions League Live</title><desc>Football match</desc>
</programme>
</tv>"#;
        let pid = "unit-test-epg-1";
        let res = load_epg_xmltv_core(pid, xml);
        assert_eq!(res.count, 3);
        assert_eq!(res.channels, 2);
        assert!(epg_total_count_core() >= 3);

        let t_mid = xmltv_date_to_ms("20240101123000 +0000");
        let nn = epg_now_next_core(pid, "NEWS.TV", t_mid);
        assert_eq!(nn.now.as_ref().unwrap().title, "Midday & News");
        assert_eq!(
            nn.now.as_ref().unwrap().desc.as_deref(),
            Some("World <headlines>")
        );
        assert_eq!(nn.next.as_ref().unwrap().title, "Afternoon Report");
        assert_eq!(nn.next.as_ref().unwrap().stop, "2024-01-01T14:00:00.000Z");

        let t0 = xmltv_date_to_ms("20240101120000 +0000");
        let t1 = xmltv_date_to_ms("20240101133000 +0000");
        let win = epg_window_core(
            pid,
            &["news.tv".to_string(), "missing.tv".to_string()],
            t0,
            t1,
        );
        assert_eq!(win.get("news.tv").unwrap().len(), 2);
        assert!(!win.contains_key("missing.tv"));

        let hits = epg_search_core(pid, "football", Some(10));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].channel_id, "sports.tv");

        clear_epg_playlist_core(pid);
        assert!(epg_now_next_core(pid, "news.tv", t_mid).now.is_none());
    }

    #[test]
    fn epg_now_next_handles_overlapping_intervals_with_different_durations() {
        // Long programme [11:30, 12:30] followed by shorter overlapping programme [11:30, 12:00]
        // and next programme [12:30, 13:00]. Querying at 12:15 must still find [11:30, 12:30]!
        let xml = r#"<tv>
<programme start="20240101113000 +0000" stop="20240101123000 +0000" channel="overlap.tv"><title>Long Movie</title></programme>
<programme start="20240101113000 +0000" stop="20240101120000 +0000" channel="overlap.tv"><title>Short Clip</title></programme>
<programme start="20240101123000 +0000" stop="20240101130000 +0000" channel="overlap.tv"><title>After Show</title></programme>
</tv>"#;
        let pid = "unit-test-epg-overlap";
        let res = load_epg_xmltv_core(pid, xml);
        assert_eq!(res.count, 3);
        let t_1215 = xmltv_date_to_ms("20240101121500 +0000");
        let nn = epg_now_next_core(pid, "overlap.tv", t_1215);
        assert_eq!(
            nn.now.as_ref().map(|p| p.title.as_str()),
            Some("Long Movie")
        );
        assert_eq!(
            nn.next.as_ref().map(|p| p.title.as_str()),
            Some("After Show")
        );
        clear_epg_playlist_core(pid);
    }

    #[test]
    fn parses_m3u_empty_malformed_utf8_and_missing_comma() {
        assert!(parse_m3u_core("").is_empty());
        let m3u = "#EXTM3U\r\n#EXTINF:-1 group-title=\"アニメ\" tvg-name=\"東京\",  日本語チャンネル 🎬  \r\nhttp://jp.test/live.m3u8\r\n#EXTINF:-1 group-title=\"NoComma\"\r\nhttp://a.test/1.ts\r\n#EXTINF:-1 broken=\"unclosed\r\nhttp://a.test/2.ts\r\n";
        let entries = parse_m3u_core(m3u);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "日本語チャンネル 🎬");
        assert_eq!(entries[0].group.as_deref(), Some("アニメ"));
        assert_eq!(entries[1].name, "Unknown channel");
        assert_eq!(entries[1].group.as_deref(), Some("NoComma"));
        assert_eq!(entries[2].url, "http://a.test/2.ts");
    }

    #[test]
    fn epg_handles_empty_malformed_xml_and_utf8_search() {
        let pid = "unit-test-epg-utf8";
        let empty = load_epg_xmltv_core(pid, "");
        assert_eq!(empty.count, 0);
        assert_eq!(empty.channels, 0);

        let xml = r#"<tv>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="café.tv">
  <title>Émission Spéciale 日本語</title><desc>Actualités &amp; cinéma</desc>
</programme>
<programme start="20240101140000 +0000" channel="broken.tv"><title>Unclosed"#;
        let res = load_epg_xmltv_core(pid, xml);
        assert_eq!(res.count, 1);
        assert_eq!(res.channels, 1);

        let hits_fr = epg_search_core(pid, "émission", Some(10));
        assert_eq!(hits_fr.len(), 1);
        assert_eq!(hits_fr[0].channel_id, "café.tv");

        let hits_jp = epg_search_core(pid, "日本語", Some(10));
        assert_eq!(hits_jp.len(), 1);
        assert!(epg_search_core(pid, "日本語", Some(0)).is_empty());
        assert!(epg_search_core(pid, "   ", Some(10)).is_empty());
        assert!(epg_search_core("nonexistent-pid", "a", Some(10)).is_empty());

        clear_epg_playlist_core(pid);
    }

    #[test]
    fn epg_overlapping_intervals_in_window_and_boundary_timestamps() {
        let pid = "unit-test-epg-window-overlap";
        let xml = r#"<tv>
<programme start="20240101100000 +0000" stop="20240101140000 +0000" channel="ch1"><title>Marathon 4h</title></programme>
<programme start="20240101110000 +0000" stop="20240101120000 +0000" channel="ch1"><title>Nested 1h</title></programme>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="ch1"><title>Noon Slot</title></programme>
</tv>"#;
        load_epg_xmltv_core(pid, xml);

        // Window [12:30, 13:30] must include both Marathon 4h (started 10:00!) and Noon Slot, NOT Nested 1h
        let w = epg_window_core(
            pid,
            &["CH1".to_string()],
            xmltv_date_to_ms("20240101123000 +0000"),
            xmltv_date_to_ms("20240101133000 +0000"),
        );
        let list = w.get("CH1").unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].title, "Marathon 4h");
        assert_eq!(list[1].title, "Noon Slot");

        // Exact boundary: stop == now is not live; start == now is live
        let nn_end = epg_now_next_core(pid, "ch1", xmltv_date_to_ms("20240101140000 +0000"));
        assert!(nn_end.now.is_none());
        assert!(nn_end.next.is_none());

        clear_epg_playlist_core(pid);
    }

    #[test]
    fn epg_non_finite_timestamps_return_empty() {
        let pid = "unit-test-epg-nan";
        let xml = r#"<tv><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="c1"><title>Test</title></programme></tv>"#;
        load_epg_xmltv_core(pid, xml);
        let nn = epg_now_next_f64(pid, "c1", f64::NAN);
        assert!(nn.now.is_none() && nn.next.is_none());
        let nn_inf = epg_now_next_f64(pid, "c1", f64::INFINITY);
        assert!(nn_inf.now.is_none() && nn_inf.next.is_none());
        assert!(epg_window_f64(pid, &["c1".to_string()], f64::NAN, 1e15).is_empty());
        assert!(epg_window_f64(pid, &["c1".to_string()], 0.0, f64::INFINITY).is_empty());
        clear_epg_playlist_core(pid);
    }

    #[test]
    fn channel_arena_loads_full_iptv_json_escapes_and_ignores_unknown_fields() {
        let pid = "unit-test-ch-json-1";
        let json = "\u{feff}[\n  {\"id\":\"p:1\",\"playlistId\":\"p\",\"url\":\"http://a/1.m3u8\",\"meta\":{\"nested\":[1,true,null,\"}\"]},\"name\":\"BBC \\\"World\\\" \\u00c9dition \\uD83C\\uDFAC\",\"group\":\"News; Documentary\",\"language\":\"English\",\"country\":\"GB\",\"extra\":123},\n  {\"name\":\"ESPN\\/HD\",\"group\":null,\"language\":\"English\",\"country\":\"US\"}\n]";
        let count = load_iptv_channels_core(pid, json);
        assert_eq!(count, 2);

        let r1 = query_iptv_channels_core(pid, "\"world\" édition 🎬", "", "", "", 0.0, 10.0);
        assert_eq!(r1.total, 1);
        assert_eq!(r1.indices, vec![0]);

        let r2 = query_iptv_channels_core(pid, "espn/hd", "", "", "us", 0.0, 10.0);
        assert_eq!(r2.total, 1);
        assert_eq!(r2.indices, vec![1]);

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_multi_filter_query_group_language_country_and_pagination() {
        let pid = "unit-test-ch-filter-1";
        let json = r#"[
            {"name":"BBC One HD","group":"News; Entertainment","language":"English","country":"GB"},
            {"name":"BBC Sport HD","group":"Sports","language":"English","country":"GB"},
            {"name":"Sky Sports HD","group":"Sports","language":"English","country":"GB"},
            {"name":"ESPN Deportes","group":"Sports","language":"Spanish","country":"US"},
            {"name":"CNN World","group":"News","language":"English","country":"US"},
            {"name":"Arte Français","group":"Documentary; Culture","language":"French","country":"FR"}
        ]"#;
        assert_eq!(load_iptv_channels_core(pid, json), 6);

        // Unfiltered pagination
        let page = query_iptv_channels_core(pid, "", "", "", "", 2.0, 2.0);
        assert_eq!(page.total, 6);
        assert_eq!(page.indices, vec![2, 3]);

        // Semicolon-separated group match (case-insensitive)
        let doc = query_iptv_channels_core(pid, "", "culture", "", "", 0.0, 10.0);
        assert_eq!(doc.total, 1);
        assert_eq!(doc.indices, vec![5]);

        // Multi-filter AND: group=Sports + language=English + country=GB + query="hd"
        let gb_sports = query_iptv_channels_core(pid, "HD", "sports", "ENGLISH", "gb", 0.0, 10.0);
        assert_eq!(gb_sports.total, 2);
        assert_eq!(gb_sports.indices, vec![1, 2]);

        // Multi-token query ("bbc hd") matches both BBC One HD and BBC Sport HD
        let bbc_hd = query_iptv_channels_core(pid, "  bbc   hd ", "", "", "", 0.0, 10.0);
        assert_eq!(bbc_hd.total, 2);
        assert_eq!(bbc_hd.indices, vec![0, 1]);

        // Offset & limit edge cases
        let sliced = query_iptv_channels_core(pid, "hd", "", "", "", 1.0, 1.0);
        assert_eq!(sliced.total, 3);
        assert_eq!(sliced.indices, vec![1]);

        let beyond = query_iptv_channels_core(pid, "hd", "", "", "", 99.0, 10.0);
        assert_eq!(beyond.total, 3);
        assert!(beyond.indices.is_empty());

        let zero_lim = query_iptv_channels_core(pid, "hd", "", "", "", 0.0, 0.0);
        assert_eq!(zero_lim.total, 3);
        assert!(zero_lim.indices.is_empty());

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_clear_and_reload_replaces_playlist() {
        let pid = "unit-test-ch-reload";
        assert_eq!(
            load_iptv_channels_core(pid, r#"[{"name":"Old Channel"}]"#),
            1
        );
        assert_eq!(
            query_iptv_channels_core(pid, "old", "", "", "", 0.0, 10.0).total,
            1
        );

        assert_eq!(
            load_iptv_channels_core(pid, r#"[{"name":"New Alpha"},{"name":"New Beta"}]"#),
            2
        );
        assert_eq!(
            query_iptv_channels_core(pid, "old", "", "", "", 0.0, 10.0).total,
            0
        );
        assert_eq!(
            query_iptv_channels_core(pid, "new", "", "", "", 0.0, 10.0).total,
            2
        );

        clear_iptv_channels_core(pid);
        let after = query_iptv_channels_core(pid, "", "", "", "", 0.0, 10.0);
        assert_eq!(after.total, 0);
        assert!(after.indices.is_empty());
    }

    #[test]
    fn channel_arena_handles_empty_malformed_and_truncated_json_without_panic() {
        let pid = "unit-test-ch-malformed";
        assert_eq!(load_iptv_channels_core(pid, ""), 0);
        assert_eq!(load_iptv_channels_core(pid, "[]"), 0);
        assert_eq!(load_iptv_channels_core(pid, "{}"), 0);
        assert_eq!(load_iptv_channels_core(pid, "not json at all"), 0);

        // Truncated second object keeps first valid object without panicking
        assert_eq!(
            load_iptv_channels_core(pid, r#"[{"name":"First"},{"name":"Truncated"#),
            1
        );
        assert_eq!(
            query_iptv_channels_core(pid, "first", "", "", "", 0.0, 10.0).indices,
            vec![0]
        );

        // Non-object array element preserves 0-based index alignment; invalid UTF-8 escape doesn't panic
        assert_eq!(
            load_iptv_channels_core(pid, "[null, {\"name\":\"\\é Valid\"}]"),
            2
        );
        assert_eq!(
            query_iptv_channels_core(pid, "valid", "", "", "", 0.0, 10.0).indices,
            vec![1]
        );

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_handles_utf8_multibyte_channel_names() {
        let pid = "unit-test-ch-utf8";
        let json = r#"[
            {"name":"NHK 総合 東京","group":"日本","language":"日本語","country":"JP"},
            {"name":"الجزيرة مباشر","group":"أخبار","language":"العربية","country":"QA"},
            {"name":"Télévision Café","group":"Général","language":"Français","country":"FR"}
        ]"#;
        assert_eq!(load_iptv_channels_core(pid, json), 3);

        let jp = query_iptv_channels_core(pid, "東京", "日本", "日本語", "jp", 0.0, 10.0);
        assert_eq!(jp.indices, vec![0]);

        let ar = query_iptv_channels_core(pid, "الجزيرة", "", "", "qa", 0.0, 10.0);
        assert_eq!(ar.indices, vec![1]);

        let fr =
            query_iptv_channels_core(pid, "TÉLÉVISION", "GÉNÉRAL", "français", "FR", 0.0, 10.0);
        assert_eq!(fr.indices, vec![2]);

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_handles_huge_playlist_50k_channels() {
        let pid = "unit-test-ch-50k";
        let mut json = String::with_capacity(50_000 * 96);
        json.push('[');
        for i in 0..50_000usize {
            if i > 0 {
                json.push(',');
            }
            let grp = if i % 10 == 0 {
                "Sports"
            } else {
                "Entertainment"
            };
            let ctry = if i % 2 == 0 { "US" } else { "GB" };
            json.push_str("{\"name\":\"Channel ");
            json.push_str(&i.to_string());
            if i % 100 == 0 {
                json.push_str(" Premier HD");
            }
            json.push_str("\",\"group\":\"");
            json.push_str(grp);
            json.push_str("\",\"language\":\"English\",\"country\":\"");
            json.push_str(ctry);
            json.push_str("\"}");
        }
        json.push(']');

        let loaded = load_iptv_channels_core(pid, &json);
        assert_eq!(loaded, 50_000);

        // Matches i % 100 == 0 (all have i % 10 == 0 -> Sports, i % 2 == 0 -> US): 500 channels!
        let res = query_iptv_channels_core(pid, "premier hd", "Sports", "English", "US", 10.0, 5.0);
        assert_eq!(res.total, 500);
        assert_eq!(res.indices, vec![1000, 1100, 1200, 1300, 1400]);

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn m3u_handles_huge_playlist_10k_channels() {
        let mut m3u = String::with_capacity(10_000 * 96);
        m3u.push_str("#EXTM3U\n");
        for i in 0..10_000usize {
            m3u.push_str("#EXTINF:-1 group-title=\"Live\",Channel ");
            m3u.push_str(&i.to_string());
            m3u.push_str("\nhttp://stream.test/ch/");
            m3u.push_str(&i.to_string());
            m3u.push_str(".m3u8\n");
        }
        let parsed = parse_m3u_core(&m3u);
        assert_eq!(parsed.len(), 10_000);
        assert_eq!(parsed[0].name, "Channel 0");
        assert_eq!(parsed[9_999].name, "Channel 9999");
    }

    /// Reference naive scan matching original `query_iptv_channels_core` semantics for parity tests.
    fn query_iptv_channels_naive(
        playlist_id: &str,
        query: &str,
        group: &str,
        language: &str,
        country: &str,
        offset: f64,
        limit: f64,
    ) -> ChannelQueryResult {
        let guard = channel_store().read().unwrap();
        let arena = match guard.get(playlist_id) {
            Some(a) => a,
            None => {
                return ChannelQueryResult {
                    total: 0,
                    indices: Vec::new(),
                }
            }
        };
        let off = if offset.is_finite() && offset > 0.0 {
            (offset.floor() as u64).min(usize::MAX as u64) as usize
        } else {
            0
        };
        let lim = if limit.is_finite() && limit > 0.0 {
            (limit.floor() as u64).min(arena.channels.len() as u64) as usize
        } else {
            0
        };
        let norm = |s: &str| {
            let t = s.trim();
            if t.is_empty() {
                String::new()
            } else if t.is_ascii() {
                t.to_ascii_lowercase()
            } else {
                t.to_lowercase()
            }
        };
        let g_lower = norm(group);
        let l_lower = norm(language);
        let c_lower = norm(country);
        let q_lower = norm(query);
        let q_tokens: Vec<&[u8]> = if q_lower.is_empty() {
            Vec::new()
        } else {
            q_lower.split_whitespace().map(str::as_bytes).collect()
        };
        let mut total = 0u32;
        let mut indices = Vec::new();
        for (idx, rec) in arena.channels.iter().enumerate() {
            if !c_lower.is_empty() && !matches_tag_filter(arena.country_of(rec), &c_lower) {
                continue;
            }
            if !l_lower.is_empty() && !matches_tag_filter(arena.lang_of(rec), &l_lower) {
                continue;
            }
            if !g_lower.is_empty() && !matches_tag_filter(arena.group_of(rec), &g_lower) {
                continue;
            }
            if !q_tokens.is_empty() {
                let nb = arena.name_of(rec).as_bytes();
                if !q_tokens.iter().all(|tok| find_bytes(nb, tok).is_some()) {
                    continue;
                }
            }
            if (total as usize) >= off && indices.len() < lim {
                indices.push(idx as u32);
            }
            total = total.saturating_add(1);
        }
        ChannelQueryResult { total, indices }
    }

    /// Reference naive EPG search over buckets for parity tests.
    fn epg_search_naive(
        playlist_id: &str,
        query: &str,
        limit: Option<u32>,
    ) -> Vec<NativeEpgProgram> {
        let q = trim_ascii_ctrl_slice(query);
        if q.is_empty() {
            return Vec::new();
        }
        let cap = match limit {
            Some(0) => return Vec::new(),
            Some(n) => (n as usize).min(500),
            None => 50,
        };
        let guard = epg_store().read().unwrap();
        let playlist = match guard.get(playlist_id) {
            Some(p) => p,
            None => return Vec::new(),
        };
        let mut hits: Vec<(i64, NativeEpgProgram)> = Vec::new();
        if q.is_ascii() {
            let needle_lower: Vec<u8> = q.bytes().map(|b| b.to_ascii_lowercase()).collect();
            'outer_a: for bucket in &playlist.buckets {
                for item in &bucket.programs {
                    let matched =
                        contains_ascii_icase(playlist.title_of(item).as_bytes(), &needle_lower)
                            || playlist
                                .desc_of(item)
                                .is_some_and(|d| contains_ascii_icase(d.as_bytes(), &needle_lower));
                    if matched {
                        hits.push((item.start_ms, playlist.materialize(bucket, item)));
                        if hits.len() >= cap {
                            break 'outer_a;
                        }
                    }
                }
            }
        } else {
            let q_lower = q.to_lowercase();
            'outer_u: for bucket in &playlist.buckets {
                for item in &bucket.programs {
                    let matched = playlist.title_of(item).to_lowercase().contains(&q_lower)
                        || playlist
                            .desc_of(item)
                            .is_some_and(|d| d.to_lowercase().contains(&q_lower));
                    if matched {
                        hits.push((item.start_ms, playlist.materialize(bucket, item)));
                        if hits.len() >= cap {
                            break 'outer_u;
                        }
                    }
                }
            }
        }
        hits.sort_by_key(|(start_ms, _)| *start_ms);
        hits.into_iter().map(|(_, p)| p).collect()
    }

    #[test]
    fn channel_arena_inverted_index_exact_parity_with_naive_scan_semicolon_and_dup_keys() {
        let pid = "unit-test-ch-parity-small";
        let json = r#"[
            {"name":"BBC One HD","group":"News; Sports; News","language":"English; Welsh","country":"GB"},
            {"name":"Sky Sports 4K","group":"Sports","language":"English","country":"GB; IE"},
            {"name":"Arte Culture","group":"Documentary; Culture","language":"French; German","country":"FR; DE"},
            {"name":"Duplicate Key Ch","group":"OldGroup","group":"NewGroup","language":"English","country":"US"},
            {"name":"ESPN Deportes","group":"Sports; Live","language":"Spanish","country":"US"},
            {"name":"NHK 東京","group":"日本; ニュース","language":"日本語","country":"JP"},
            {"name":"Empty Meta"},
            {"name":"   "}
        ]"#;
        assert_eq!(load_iptv_channels_core(pid, json), 8);

        let cases: &[(&str, &str, &str, &str, f64, f64)] = &[
            ("", "", "", "", 0.0, 10.0),
            ("", "sports", "", "", 0.0, 10.0),
            ("", "News; Sports; News", "", "", 0.0, 10.0),
            ("", "oldgroup", "", "", 0.0, 10.0),
            ("", "newgroup", "", "", 0.0, 10.0),
            ("", "sports", "english", "gb", 0.0, 10.0),
            ("", "sports", "welsh", "gb", 0.0, 10.0),
            ("", "culture", "german", "de", 0.0, 10.0),
            ("", "ニュース", "日本語", "jp", 0.0, 10.0),
            ("hd", "sports", "", "", 0.0, 10.0),
            ("sky 4k", "sports", "english", "ie", 0.0, 10.0),
            ("東京", "日本", "", "jp", 0.0, 10.0),
            ("espn", "missing-group", "", "", 0.0, 10.0),
            ("", "sports", "french", "", 0.0, 10.0),
            ("", "", "english", "", 1.0, 2.0),
            ("", "", "english", "", 0.0, 0.0),
            ("", "", "english", "", 99.0, 5.0),
            ("", "", "english", "", -3.0, f64::NAN),
            ("e", "", "", "", 0.0, 10.0),
        ];

        for &(q, g, l, c, off, lim) in cases {
            let got = query_iptv_channels_core(pid, q, g, l, c, off, lim);
            let want = query_iptv_channels_naive(pid, q, g, l, c, off, lim);
            assert_eq!(
                got, want,
                "parity mismatch for q={q:?} g={g:?} l={l:?} c={c:?} off={off} lim={lim}"
            );
        }

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_inverted_index_and_bigram_parity_with_naive_scan_1k() {
        let pid = "unit-test-ch-parity-1k";
        let groups = [
            "Sports",
            "News; World",
            "Movies; Drama",
            "Kids",
            "Music; Live",
            "日本",
        ];
        let langs = ["English", "Spanish; English", "French", "German", "日本語"];
        let countries = ["US", "GB", "FR", "DE", "JP", "ES"];

        let mut json = String::with_capacity(1200 * 110);
        json.push('[');
        for i in 0..1_200usize {
            if i > 0 {
                json.push(',');
            }
            let grp = groups[i % groups.len()];
            let lang = langs[i % langs.len()];
            let ctry = countries[i % countries.len()];
            let extra = if i % 97 == 0 {
                " Quantum Ultra4K"
            } else if i % 31 == 0 {
                " Café Édition"
            } else if i % 43 == 0 {
                " 東京ライブ"
            } else if i % 7 == 0 {
                " HD Live"
            } else {
                ""
            };
            json.push_str(&format!(
                "{{\"name\":\"Channel {i}{extra}\",\"group\":\"{grp}\",\"language\":\"{lang}\",\"country\":\"{ctry}\"}}"
            ));
        }
        json.push(']');

        assert_eq!(load_iptv_channels_core(pid, &json), 1_200);

        let cases: &[(&str, &str, &str, &str, f64, f64)] = &[
            ("quantum", "", "", "", 0.0, 50.0),
            ("quantum ultra4k", "", "", "", 0.0, 50.0),
            ("quantum", "sports", "", "", 0.0, 50.0),
            ("hd live", "world", "english", "", 2.0, 5.0),
            ("channel", "", "", "", 10.0, 25.0), // common overflowed bigrams
            ("channel 97", "", "", "", 0.0, 20.0),
            ("qzxy", "", "", "", 0.0, 10.0), // non-existent bigram immediate zero
            ("c", "", "", "us", 5.0, 10.0),  // 1-char token
            ("café édition", "", "", "", 0.0, 50.0),
            ("東京ライブ", "日本", "日本語", "jp", 0.0, 50.0),
            ("東京", "", "", "", 0.0, 50.0),
            ("", "drama", "english", "us", 0.0, 50.0),
            ("", "music", "spanish", "", 1.0, 3.0),
            ("", "kids", "french", "jp", 0.0, 10.0), // empty intersection
            ("hd", "live", "", "gb", 0.0, 100.0),
            ("4k", "", "english", "", 0.0, 100.0),
        ];

        for &(q, g, l, c, off, lim) in cases {
            let got = query_iptv_channels_core(pid, q, g, l, c, off, lim);
            let want = query_iptv_channels_naive(pid, q, g, l, c, off, lim);
            assert_eq!(
                got, want,
                "1k parity mismatch for q={q:?} g={g:?} l={l:?} c={c:?} off={off} lim={lim}"
            );
        }

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_facet_miss_and_empty_intersection_short_circuit() {
        let pid = "unit-test-ch-miss";
        let json = r#"[
            {"name":"Sky Sports","group":"Sports","language":"English","country":"GB"},
            {"name":"France 24","group":"News","language":"French","country":"FR"}
        ]"#;
        assert_eq!(load_iptv_channels_core(pid, json), 2);

        // Missing single facets
        assert_eq!(
            query_iptv_channels_core(pid, "", "Comedy", "", "", 0.0, 10.0),
            ChannelQueryResult {
                total: 0,
                indices: vec![]
            }
        );
        assert_eq!(
            query_iptv_channels_core(pid, "", "", "Italian", "", 0.0, 10.0),
            ChannelQueryResult {
                total: 0,
                indices: vec![]
            }
        );
        assert_eq!(
            query_iptv_channels_core(pid, "", "", "", "BR", 0.0, 10.0),
            ChannelQueryResult {
                total: 0,
                indices: vec![]
            }
        );
        // Valid facets with disjoint posting lists
        assert_eq!(
            query_iptv_channels_core(pid, "", "Sports", "", "FR", 0.0, 10.0),
            ChannelQueryResult {
                total: 0,
                indices: vec![]
            }
        );
        assert_eq!(
            query_iptv_channels_core(pid, "sky", "News", "French", "FR", 0.0, 10.0),
            ChannelQueryResult {
                total: 0,
                indices: vec![]
            }
        );

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_50k_inverted_index_and_bigram_parity_with_naive() {
        let pid = "unit-test-ch-50k-parity";
        let mut json = String::with_capacity(50_000 * 110);
        json.push('[');
        for i in 0..50_000usize {
            if i > 0 {
                json.push(',');
            }
            let grp = match i % 5 {
                0 => "Sports; Live",
                1 => "News",
                2 => "Movies; Cinema",
                3 => "Documentary",
                _ => "Entertainment",
            };
            let lang = match i % 4 {
                0 => "English",
                1 => "Spanish",
                2 => "French",
                _ => "German",
            };
            let ctry = match i % 6 {
                0 => "US",
                1 => "GB",
                2 => "ES",
                3 => "FR",
                4 => "DE",
                _ => "CA",
            };
            let tag = if i % 500 == 0 {
                " Champions Ultra4K"
            } else if i % 250 == 0 {
                " Premier HD"
            } else {
                ""
            };
            json.push_str(&format!(
                "{{\"name\":\"TV {i}{tag}\",\"group\":\"{grp}\",\"language\":\"{lang}\",\"country\":\"{ctry}\"}}"
            ));
        }
        json.push(']');

        assert_eq!(load_iptv_channels_core(pid, &json), 50_000);

        let queries: &[(&str, &str, &str, &str, f64, f64)] = &[
            ("champions ultra4k", "", "", "", 0.0, 15.0),
            ("champions", "sports", "english", "us", 2.0, 5.0),
            ("premier hd", "live", "", "", 5.0, 10.0),
            ("", "cinema", "french", "de", 0.0, 20.0),
            ("", "news", "spanish", "gb", 100.0, 10.0),
            ("nonexistent999", "sports", "", "", 0.0, 10.0),
        ];

        for &(q, g, l, c, off, lim) in queries {
            let got = query_iptv_channels_core(pid, q, g, l, c, off, lim);
            let want = query_iptv_channels_naive(pid, q, g, l, c, off, lim);
            assert_eq!(
                got, want,
                "50k parity mismatch for q={q:?} g={g:?} l={l:?} c={c:?}"
            );
        }

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_inverted_index_reload_replaces_facets_and_bigrams() {
        let pid = "unit-test-ch-idx-reload";
        let mut batch1 = String::from("[");
        for i in 0..300usize {
            if i > 0 {
                batch1.push(',');
            }
            batch1.push_str(&format!(
                "{{\"name\":\"AlphaBeam {i}\",\"group\":\"AlphaGrp\",\"language\":\"English\",\"country\":\"US\"}}"
            ));
        }
        batch1.push(']');
        assert_eq!(load_iptv_channels_core(pid, &batch1), 300);
        assert_eq!(
            query_iptv_channels_core(pid, "alphabeam", "alphagrp", "", "us", 0.0, 5.0).total,
            300
        );

        let batch2 =
            r#"[{"name":"OmegaWave 1","group":"OmegaGrp","language":"Japanese","country":"JP"}]"#;
        assert_eq!(load_iptv_channels_core(pid, batch2), 1);
        assert_eq!(
            query_iptv_channels_core(pid, "alphabeam", "", "", "", 0.0, 10.0).total,
            0
        );
        assert_eq!(
            query_iptv_channels_core(pid, "", "alphagrp", "", "", 0.0, 10.0).total,
            0
        );
        let r = query_iptv_channels_core(pid, "omegawave", "omegagrp", "japanese", "jp", 0.0, 10.0);
        assert_eq!(r.total, 1);
        assert_eq!(r.indices, vec![0]);

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn epg_search_accelerated_parity_with_naive_ascii_and_utf8() {
        let pid = "unit-test-epg-parity-1";
        let xml = r#"<tv>
<programme start="20240101140000 +0000" stop="20240101150000 +0000" channel="ch1">
  <title>Champions League Final</title><desc>Live football coverage and champions highlights</desc>
</programme>
<programme start="20240101100000 +0000" stop="20240101110000 +0000" channel="ch1">
  <title>Morning News &amp; Weather</title><desc>Daily headlines</desc>
</programme>
<programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="ch2">
  <title><![CDATA[Émission Spéciale Café]]></title><desc>Actualités &amp; cinéma français</desc>
</programme>
<programme start="20240101090000 +0000" stop="20240101100000 +0000" channel="ch3">
  <title>日本の映画スペシャル</title><desc>東京クラシック映画</desc>
</programme>
<programme start="20240101110000 +0000" stop="20240101120000 +0000" channel="ch4">
  <title>Новости спорта</title><desc>Футбол сегодня</desc>
</programme>
<programme start="20240101130000 +0000" stop="20240101140000 +0000" channel="ch2">
  <title>Football Focus</title>
</programme>
</tv>"#;
        let loaded = load_epg_xmltv_core(pid, xml);
        assert_eq!(loaded.count, 6);

        let queries = [
            ("champions", Some(10)), // appears in both title & desc of ch1 -> must match ONCE!
            ("FOOTBALL", Some(10)),
            ("football", Some(1)),
            ("news & weather", Some(10)),
            ("headlines", Some(10)),
            ("émission", Some(10)),
            ("CINÉMA", Some(10)),
            ("映画", Some(10)),
            ("НОВОСТИ", Some(10)),
            ("футбол", Some(10)),
            ("no-such-program", Some(10)),
            ("a", Some(2)),
            ("   ", Some(10)),
            ("football", Some(0)),
            ("football", None),
        ];

        for (q, lim) in queries {
            let got = epg_search_core(pid, q, lim);
            let want = epg_search_naive(pid, q, lim);
            assert_eq!(
                got, want,
                "epg_search parity mismatch for q={q:?} lim={lim:?}"
            );
        }

        // Verify duplicate-in-title-and-desc returns exactly 1 programme
        assert_eq!(epg_search_core(pid, "champions", Some(10)).len(), 1);
        clear_epg_playlist_core(pid);
    }

    #[test]
    fn epg_search_never_matches_across_title_desc_or_programme_boundaries() {
        let pid = "unit-test-epg-boundaries";
        let xml = r#"<tv>
<programme start="20240101100000 +0000" stop="20240101110000 +0000" channel="b1">
  <title>Alpha</title><desc>Beta</desc>
</programme>
<programme start="20240101110000 +0000" stop="20240101120000 +0000" channel="b1">
  <title>Gamma</title><desc>Delta</desc>
</programme>
</tv>"#;
        assert_eq!(load_epg_xmltv_core(pid, xml).count, 2);

        assert!(epg_search_core(pid, "alphabeta", Some(10)).is_empty());
        assert!(epg_search_core(pid, "alpha beta", Some(10)).is_empty());
        assert!(epg_search_core(pid, "alpha\0beta", Some(10)).is_empty());
        assert!(epg_search_core(pid, "betagamma", Some(10)).is_empty());
        assert!(epg_search_core(pid, "beta\0gamma", Some(10)).is_empty());

        assert_eq!(epg_search_core(pid, "alpha", Some(10)).len(), 1);
        assert_eq!(epg_search_core(pid, "beta", Some(10)).len(), 1);
        assert_eq!(epg_search_core(pid, "gamma", Some(10)).len(), 1);
        assert_eq!(epg_search_core(pid, "delta", Some(10)).len(), 1);

        clear_epg_playlist_core(pid);
    }

    #[test]
    fn epg_search_handles_50k_programmes_and_repeated_queries() {
        let pid = "unit-test-epg-50k";
        let mut xml = String::with_capacity(50_000 * 120);
        xml.push_str("<tv>");
        for i in 0..50_000usize {
            let ch = i % 200;
            let day = 1 + (i / 2400) % 28;
            let hour = (i / 100) % 24;
            let min = i % 60;
            let title = if i % 5_000 == 0 {
                format!("Grand Slam Final #{i}")
            } else if i % 10_000 == 123 {
                format!("特別番組 東京 #{i}")
            } else {
                format!("Regular Broadcast {i}")
            };
            let desc = if i % 5_000 == 2_500 {
                "Exclusive Wimbledon Tennis Replay"
            } else {
                "Standard programming block"
            };
            xml.push_str(&format!(
                "<programme start=\"202401{day:02}{hour:02}{min:02}00 +0000\" stop=\"202401{day:02}{hour:02}{min:02}59 +0000\" channel=\"ch{ch}\"><title>{title}</title><desc>{desc}</desc></programme>"
            ));
        }
        xml.push_str("</tv>");

        let loaded = load_epg_xmltv_core(pid, &xml);
        assert_eq!(loaded.count, 50_000);
        assert_eq!(loaded.channels, 200);

        for _ in 0..10 {
            let gs = epg_search_core(pid, "grand slam final", Some(50));
            assert_eq!(gs.len(), 10);
            let wim = epg_search_core(pid, "wimbledon tennis", Some(50));
            assert_eq!(wim.len(), 10);
            let jp = epg_search_core(pid, "特別番組 東京", Some(50));
            assert_eq!(jp.len(), 5);
            let miss = epg_search_core(pid, "zzznomatch999", Some(50));
            assert!(miss.is_empty());
        }

        // Verify parity on rare + UTF-8 + capped queries
        assert_eq!(
            epg_search_core(pid, "grand slam", Some(50)),
            epg_search_naive(pid, "grand slam", Some(50))
        );
        assert_eq!(
            epg_search_core(pid, "broadcast", Some(25)),
            epg_search_naive(pid, "broadcast", Some(25))
        );

        clear_epg_playlist_core(pid);
    }

    #[test]
    fn epg_search_handles_reload_clear_and_limit_clamping() {
        let pid = "unit-test-epg-reload-lim";
        let mut xml = String::from("<tv>");
        for i in 0..600usize {
            let h = (i / 60) % 24;
            let m = i % 60;
            xml.push_str(&format!(
                "<programme start=\"20240101{h:02}{m:02}00 +0000\" stop=\"20240101{h:02}{m:02}30 +0000\" channel=\"c1\"><title>Series Episode {i}</title></programme>"
            ));
        }
        xml.push_str("</tv>");
        assert_eq!(load_epg_xmltv_core(pid, &xml).count, 600);

        // Default limit = 50; max limit clamped to 500
        assert_eq!(epg_search_core(pid, "episode", None).len(), 50);
        assert_eq!(epg_search_core(pid, "episode", Some(999)).len(), 500);
        assert!(epg_search_core(pid, "episode", Some(0)).is_empty());

        // Reload replaces previous search buffer
        let xml2 = r#"<tv><programme start="20240102000000 +0000" stop="20240102010000 +0000" channel="c2"><title>Fresh Show</title></programme></tv>"#;
        assert_eq!(load_epg_xmltv_core(pid, xml2).count, 1);
        assert!(epg_search_core(pid, "episode", Some(10)).is_empty());
        assert_eq!(epg_search_core(pid, "fresh", Some(10)).len(), 1);

        clear_epg_playlist_core(pid);
        assert!(epg_search_core(pid, "fresh", Some(10)).is_empty());
    }

    #[test]
    fn epg_channel_ids_returns_bucket_keys_with_limits_and_missing_playlist() {
        let pid = "unit-test-epg-ch-ids";
        let mut xml = String::from("<tv>");
        for i in 0..12usize {
            xml.push_str(&format!(
                "<programme start=\"20240101120000 +0000\" stop=\"20240101130000 +0000\" channel=\"chan.{i}\"><title>Show {i}</title></programme>"
            ));
        }
        // Duplicate channel in different case must NOT create a duplicate bucket
        xml.push_str("<programme start=\"20240101130000 +0000\" stop=\"20240101140000 +0000\" channel=\"CHAN.0\"><title>Show 0b</title></programme>");
        xml.push_str("</tv>");

        assert_eq!(load_epg_xmltv_core(pid, &xml).channels, 12);
        let all = epg_channel_ids_core(pid, None);
        assert_eq!(all.len(), 12);
        assert_eq!(all[0], "chan.0");
        assert_eq!(all[11], "chan.11");

        assert_eq!(
            epg_channel_ids_core(pid, Some(3)),
            vec!["chan.0", "chan.1", "chan.2"]
        );
        assert!(epg_channel_ids_core(pid, Some(0)).is_empty());
        assert!(epg_channel_ids_core("unknown-epg-playlist", None).is_empty());

        clear_epg_playlist_core(pid);
        assert!(epg_channel_ids_core(pid, None).is_empty());
    }

    #[test]
    fn channel_arena_health_mask_filters_all_modes_facets_bigrams_and_short_masks() {
        let pid = "unit-test-ch-health-modes";
        let json = r#"[
            {"name":"ESPN 1 HD","group":"Sports","language":"English","country":"US"},
            {"name":"ESPN 2 HD","group":"Sports","language":"English","country":"US"},
            {"name":"ESPN 3 HD","group":"Sports","language":"English","country":"US"},
            {"name":"BBC News","group":"News","language":"English","country":"GB"},
            {"name":"CNN Live","group":"News","language":"English","country":"US"},
            {"name":"Sky Sports 4K","group":"Sports","language":"English","country":"GB"}
        ]"#;
        assert_eq!(load_iptv_channels_core(pid, json), 6);

        // 0=unknown, 1=ok, 2=offline; mask intentionally shorter (5 bytes) so idx 5 defaults to 0=unknown
        let mask: &[u8] = &[1, 2, 0, 2, 1];

        // mode 0 = all (same as None)
        let r_all = query_iptv_channels_with_health_core(
            pid,
            "",
            "",
            "",
            "",
            0.0,
            10.0,
            Some(mask),
            Some(0),
        );
        assert_eq!(r_all.total, 6);
        assert_eq!(r_all.indices, vec![0, 1, 2, 3, 4, 5]);

        // mode 1 = hideOffline (excludes 2 -> excludes idx 1, 3)
        let r_hide = query_iptv_channels_with_health_core(
            pid,
            "",
            "",
            "",
            "",
            0.0,
            10.0,
            Some(mask),
            Some(1),
        );
        assert_eq!(r_hide.total, 4);
        assert_eq!(r_hide.indices, vec![0, 2, 4, 5]);

        // mode 2 = workingOnly (== 1 -> idx 0, 4)
        let r_ok = query_iptv_channels_with_health_core(
            pid,
            "",
            "",
            "",
            "",
            0.0,
            10.0,
            Some(mask),
            Some(2),
        );
        assert_eq!(r_ok.total, 2);
        assert_eq!(r_ok.indices, vec![0, 4]);

        // mode 3 = offlineOnly (== 2 -> idx 1, 3)
        let r_off = query_iptv_channels_with_health_core(
            pid,
            "",
            "",
            "",
            "",
            0.0,
            10.0,
            Some(mask),
            Some(3),
        );
        assert_eq!(r_off.total, 2);
        assert_eq!(r_off.indices, vec![1, 3]);

        // Combined with facet + query + pagination
        let r_facet = query_iptv_channels_with_health_core(
            pid,
            "espn",
            "Sports",
            "English",
            "US",
            0.0,
            10.0,
            Some(mask),
            Some(1),
        );
        assert_eq!(r_facet.total, 2);
        assert_eq!(r_facet.indices, vec![0, 2]);

        let r_facet_ok = query_iptv_channels_with_health_core(
            pid,
            "",
            "Sports",
            "",
            "",
            0.0,
            10.0,
            Some(mask),
            Some(2),
        );
        assert_eq!(r_facet_ok.total, 1);
        assert_eq!(r_facet_ok.indices, vec![0]);

        // Empty mask: workingOnly -> 0, offlineOnly -> 0, hideOffline -> all 6
        assert_eq!(
            query_iptv_channels_with_health_core(
                pid,
                "",
                "",
                "",
                "",
                0.0,
                10.0,
                Some(&[]),
                Some(2)
            )
            .total,
            0
        );
        assert_eq!(
            query_iptv_channels_with_health_core(
                pid,
                "",
                "",
                "",
                "",
                0.0,
                10.0,
                Some(&[]),
                Some(1)
            )
            .total,
            6
        );

        clear_iptv_channels_core(pid);
    }

    #[test]
    fn channel_arena_health_mask_1k_bigram_and_facet_parity_with_naive_scan() {
        let pid = "unit-test-ch-health-1k";
        let groups = ["Sports", "News", "Movies", "Kids"];
        let mut json = String::with_capacity(1000 * 80);
        let mut mask = vec![0u8; 1000];
        json.push('[');
        for (i, slot) in mask.iter_mut().enumerate() {
            if i > 0 {
                json.push(',');
            }
            let grp = groups[i % groups.len()];
            let tag = if i % 5 == 0 { " UltraHD" } else { "" };
            json.push_str(&format!(
                "{{\"name\":\"Channel {i}{tag}\",\"group\":\"{grp}\",\"language\":\"English\",\"country\":\"US\"}}"
            ));
            *slot = (i % 3) as u8; // 0=unknown, 1=ok, 2=offline
        }
        json.push(']');
        assert_eq!(load_iptv_channels_core(pid, &json), 1000);

        for mode in 0u32..=4 {
            for (q, g, off, lim) in [
                ("", "", 0.0, 25.0),
                ("ultrahd", "", 5.0, 20.0),
                ("", "Sports", 0.0, 50.0),
                ("ultrahd", "Sports", 2.0, 10.0),
                ("zznomatch", "Sports", 0.0, 10.0),
            ] {
                let got = query_iptv_channels_with_health_core(
                    pid,
                    q,
                    g,
                    "",
                    "",
                    off,
                    lim,
                    Some(&mask),
                    Some(mode),
                );
                // Compute naive expected
                let mut expected_all = Vec::new();
                for (i, &st) in mask.iter().enumerate() {
                    let grp = groups[i % groups.len()];
                    if !g.is_empty() && !grp.eq_ignore_ascii_case(g) {
                        continue;
                    }
                    let name = format!("channel {i}{}", if i % 5 == 0 { " ultrahd" } else { "" });
                    if !q.is_empty() && !name.contains(q) {
                        continue;
                    }
                    let ok_h = match mode {
                        1 => st != 2,
                        2 => st == 1,
                        3 => st == 2,
                        _ => true,
                    };
                    if ok_h {
                        expected_all.push(i as u32);
                    }
                }
                let start = (off as usize).min(expected_all.len());
                let end = (start + lim as usize).min(expected_all.len());
                assert_eq!(
                    got.total,
                    expected_all.len() as u32,
                    "mode={mode} q={q} g={g}"
                );
                assert_eq!(
                    got.indices,
                    expected_all[start..end],
                    "mode={mode} q={q} g={g}"
                );
            }
        }
        clear_iptv_channels_core(pid);
    }

    #[test]
    fn epg_channel_ids_respects_500_default_cap_and_unicode_channel_ids() {
        let pid = "unit-test-epg-ch-600";
        let mut xml = String::with_capacity(600 * 96);
        xml.push_str("<tv>");
        for i in 0..600usize {
            xml.push_str(&format!(
                "<programme start=\"20240101120000 +0000\" stop=\"20240101130000 +0000\" channel=\"ch_東京_{i}\"><title>P{i}</title></programme>"
            ));
        }
        xml.push_str("</tv>");
        assert_eq!(load_epg_xmltv_core(pid, &xml).channels, 600);
        assert_eq!(epg_channel_ids_core(pid, None).len(), 500);
        assert_eq!(epg_channel_ids_core(pid, Some(1000)).len(), 600);
        assert_eq!(epg_channel_ids_core(pid, Some(1)), vec!["ch_東京_0"]);
        clear_epg_playlist_core(pid);
    }
}
