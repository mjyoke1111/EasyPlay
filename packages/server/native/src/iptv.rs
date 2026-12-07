//! Ultra-fast IPTV M3U parser, off-V8-heap XMLTV EPG engine, and off-V8-heap IPTV Channel Arena.
//!
//! - `parseM3uNative`: zero-intermediate-String streaming M3U parser writing
//!   directly to V8 objects via N-API.
//! - Off-V8-heap EPG engine (`loadEpgXmltvNative`, `epgNowNextNative`,
//!   `epgWindowNative`, `epgSearchNative`, `clearEpgPlaylistNative`,
//!   `epgTotalCountNative`): stores 500,000+ XMLTV programmes inside a single
//!   contiguous text arena + flat 32-byte POD structs (0 per-programme mallocs,
//!   0 MB V8 heap, O(log N) binary search queries).
//! - Off-V8-heap IPTV Channel Arena (`loadIptvChannelsNative`,
//!   `clearIptvChannelsNative`, `queryIptvChannelsNative`): stores 50k–200k+
//!   pre-lowercased channels inside a single contiguous text arena + flat 32-byte
//!   POD records for sub-millisecond multi-filter search & pagination.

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
                for i in 7..lb.len() {
                    let ch = lb[i];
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

/// Flat 32-byte POD record indexing into `PlaylistEpg.arena` — zero heap allocations per programme!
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
}

struct ChannelBucket {
    channel_id: Box<str>,
    max_duration_ms: i64,
    programs: Vec<StoredProgram>,
}

struct PlaylistEpg {
    arena: String,
    /// Keyed by uppercase channel ID for case-insensitive lookup.
    by_channel: HashMap<Box<str>, ChannelBucket>,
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
    let mut i = 0usize;
    let limit = hay.len() - nlen;
    while i <= limit {
        if let Some(rel) = hay[i..=limit].iter().position(|&b| b == first) {
            let at = i + rel;
            if &hay[at..at + nlen] == needle {
                return Some(at);
            }
            i = at + 1;
        } else {
            return None;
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

fn xml_tag_text<'a>(body: &'a str, plain_open: &[u8], prefix: &[u8], close: &[u8]) -> Option<&'a str> {
    let bb = body.as_bytes();
    if let Some(fast) = find_bytes(bb, plain_open) {
        let vstart = fast + plain_open.len();
        if let Some(end_rel) = find_bytes(&bb[vstart..], close) {
            let trimmed = trim_ascii_ctrl_slice(&body[vstart..vstart + end_rel]);
            return if trimmed.is_empty() { None } else { Some(trimmed) };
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
        let gt = match bb[at + plen..].iter().position(|&b| b == b'>') {
            Some(r) => at + plen + r,
            None => return None,
        };
        let vstart = gt + 1;
        if let Some(end_rel) = find_bytes(&bb[vstart..], close) {
            let trimmed = trim_ascii_ctrl_slice(&body[vstart..vstart + end_rel]);
            return if trimmed.is_empty() { None } else { Some(trimmed) };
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
    let mut by_channel: HashMap<Box<str>, ChannelBucket> = HashMap::with_capacity(512);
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

                    if let Some(bucket) = by_channel.get_mut(upper_buf.as_str()) {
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
                        });
                        by_channel.insert(
                            key,
                            ChannelBucket {
                                channel_id: channel.into(),
                                max_duration_ms: dur,
                                programs,
                            },
                        );
                    }
                    total_count += 1;
                }
            }
        }
        pos = end + 12;
    }

    for bucket in by_channel.values_mut() {
        bucket.programs.sort_by_key(|p| p.start_ms);
    }

    let channels = by_channel.len() as u32;
    let count = total_count as u32;
    let entry = PlaylistEpg {
        arena,
        by_channel,
        total_count,
    };

    if let Ok(mut guard) = epg_store().write() {
        guard.insert(playlist_id.to_string(), entry);
    }

    LoadEpgResult { count, channels }
}

pub fn clear_epg_playlist_core(playlist_id: &str) {
    if let Ok(mut guard) = epg_store().write() {
        guard.remove(playlist_id);
    }
}

pub fn epg_now_next_core(playlist_id: &str, channel_id: &str, now_ms: i64) -> NowNextResult {
    let guard = match epg_store().read() {
        Ok(g) => g,
        Err(_) => return NowNextResult { now: None, next: None },
    };
    let playlist = match guard.get(playlist_id) {
        Some(p) => p,
        None => return NowNextResult { now: None, next: None },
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
            Some(b) if !b.programs.is_empty() => b,
            _ => return NowNextResult { now: None, next: None },
        }
    } else {
        let key = to_upper_key(channel_id);
        match playlist.by_channel.get(key.as_str()) {
            Some(b) if !b.programs.is_empty() => b,
            _ => return NowNextResult { now: None, next: None },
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
            Some(b) if !b.programs.is_empty() => b,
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
            let mut matched = true;
            for j in 1..nlen {
                if hay[i + j].to_ascii_lowercase() != needle_lower[j] {
                    matched = false;
                    break;
                }
            }
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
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

    let mut hits: Vec<(i64, NativeEpgProgram)> = Vec::with_capacity(cap.min(64));

    if q.is_ascii() {
        let needle_lower: Vec<u8> = q.bytes().map(|b| b.to_ascii_lowercase()).collect();
        'outer_ascii: for bucket in playlist.by_channel.values() {
            for item in &bucket.programs {
                let matched = contains_ascii_icase(playlist.title_of(item).as_bytes(), &needle_lower)
                    || playlist
                        .desc_of(item)
                        .map(|d| contains_ascii_icase(d.as_bytes(), &needle_lower))
                        .unwrap_or(false);
                if matched {
                    hits.push((item.start_ms, playlist.materialize(bucket, item)));
                    if hits.len() >= cap {
                        break 'outer_ascii;
                    }
                }
            }
        }
    } else {
        let q_lower = q.to_lowercase();
        'outer_utf8: for bucket in playlist.by_channel.values() {
            for item in &bucket.programs {
                let matched = playlist.title_of(item).to_lowercase().contains(&q_lower)
                    || playlist
                        .desc_of(item)
                        .map(|d| d.to_lowercase().contains(&q_lower))
                        .unwrap_or(false);
                if matched {
                    hits.push((item.start_ms, playlist.materialize(bucket, item)));
                    if hits.len() >= cap {
                        break 'outer_utf8;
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

struct ChannelArena {
    arena: String,
    channels: Vec<ChannelRecord>,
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

    #[inline(always)]
    fn group_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.group_off, r.group_len)
    }

    #[inline(always)]
    fn lang_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.lang_off, r.lang_len)
    }

    #[inline(always)]
    fn country_of(&self, r: &ChannelRecord) -> &str {
        self.slice(r.country_off, r.country_len)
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
                                        + (((u1 as u32 - 0xD800) << 10)
                                            | (u2 as u32 - 0xDC00));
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
                    if let Some(ch) = json[i + 1..].chars().next() {
                        scratch.push(ch);
                        i += 1 + ch.len_utf8();
                    } else {
                        return None;
                    }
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
    let json = channels_json.strip_prefix('\u{feff}').unwrap_or(channels_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_json_ws(b, 0);

    let mut arena = String::with_capacity((len / 3).min(32 * 1024 * 1024).max(256));
    let mut channels: Vec<ChannelRecord> = Vec::with_capacity((len / 80).min(262_144).max(16));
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

    let count = channels.len() as u32;
    let entry = ChannelArena { arena, channels };
    if let Ok(mut guard) = channel_store().write() {
        guard.insert(playlist_id.to_string(), entry);
    }
    count
}

pub fn clear_iptv_channels_core(playlist_id: &str) {
    if let Ok(mut guard) = channel_store().write() {
        guard.remove(playlist_id);
    }
}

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

/// Ultra-fast multi-filter substring/token matcher over the off-V8-heap channel arena.
pub fn query_iptv_channels_core(
    playlist_id: &str,
    query: &str,
    group: &str,
    language: &str,
    country: &str,
    offset: f64,
    limit: f64,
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
        q_lower.split_whitespace().map(|t| t.as_bytes()).collect()
    };

    let has_group = !g_lower.is_empty();
    let has_lang = !l_lower.is_empty();
    let has_country = !c_lower.is_empty();
    let has_query = !q_tokens.is_empty();

    if !has_group && !has_lang && !has_country && !has_query {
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

    let mut total: u32 = 0;
    let mut indices: Vec<u32> = Vec::with_capacity(lim.min(1024));
    let single_tok: Option<&[u8]> = if q_tokens.len() == 1 {
        Some(q_tokens[0])
    } else {
        None
    };

    for (idx, rec) in arena.channels.iter().enumerate() {
        if has_country && !matches_tag_filter(arena.country_of(rec), &c_lower) {
            continue;
        }
        if has_lang && !matches_tag_filter(arena.lang_of(rec), &l_lower) {
            continue;
        }
        if has_group && !matches_tag_filter(arena.group_of(rec), &g_lower) {
            continue;
        }
        if has_query {
            let name_bytes = arena.name_of(rec).as_bytes();
            if let Some(tok) = single_tok {
                if find_bytes(name_bytes, tok).is_none() {
                    continue;
                }
            } else {
                let mut all_ok = true;
                for &tok in &q_tokens {
                    if find_bytes(name_bytes, tok).is_none() {
                        all_ok = false;
                        break;
                    }
                }
                if !all_ok {
                    continue;
                }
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
pub fn query_iptv_channels_native(
    playlist_id: String,
    query: String,
    group: String,
    language: String,
    country: String,
    offset: f64,
    limit: f64,
) -> ChannelQueryResult {
    query_iptv_channels_core(
        &playlist_id,
        &query,
        &group,
        &language,
        &country,
        offset,
        limit,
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
        assert_eq!(nn.now.as_ref().unwrap().desc.as_deref(), Some("World <headlines>"));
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
        assert_eq!(nn.now.as_ref().map(|p| p.title.as_str()), Some("Long Movie"));
        assert_eq!(nn.next.as_ref().map(|p| p.title.as_str()), Some("After Show"));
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
        assert_eq!(load_iptv_channels_core(pid, r#"[{"name":"Old Channel"}]"#), 1);
        assert_eq!(query_iptv_channels_core(pid, "old", "", "", "", 0.0, 10.0).total, 1);

        assert_eq!(load_iptv_channels_core(pid, r#"[{"name":"New Alpha"},{"name":"New Beta"}]"#), 2);
        assert_eq!(query_iptv_channels_core(pid, "old", "", "", "", 0.0, 10.0).total, 0);
        assert_eq!(query_iptv_channels_core(pid, "new", "", "", "", 0.0, 10.0).total, 2);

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
        assert_eq!(query_iptv_channels_core(pid, "first", "", "", "", 0.0, 10.0).indices, vec![0]);

        // Non-object array element preserves 0-based index alignment; invalid UTF-8 escape doesn't panic
        assert_eq!(
            load_iptv_channels_core(pid, "[null, {\"name\":\"\\é Valid\"}]"),
            2
        );
        assert_eq!(query_iptv_channels_core(pid, "valid", "", "", "", 0.0, 10.0).indices, vec![1]);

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

        let fr = query_iptv_channels_core(pid, "TÉLÉVISION", "GÉNÉRAL", "français", "FR", 0.0, 10.0);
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
            let grp = if i % 10 == 0 { "Sports" } else { "Entertainment" };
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
}
