//! Ultra-fast IPTV M3U parser and off-V8-heap XMLTV EPG engine.
//!
//! - `parseM3uNative`: zero-intermediate-String streaming M3U parser writing
//!   directly to V8 objects via N-API.
//! - Off-V8-heap EPG engine (`loadEpgXmltvNative`, `epgNowNextNative`,
//!   `epgWindowNative`, `epgSearchNative`, `clearEpgPlaylistNative`,
//!   `epgTotalCountNative`): stores 500,000+ XMLTV programmes inside a single
//!   contiguous text arena + flat 32-byte POD structs (0 per-programme mallocs,
//!   0 MB V8 heap, O(log N) binary search queries).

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
                    Some(c) => line[c + 1..].trim(),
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

/// Push XML-entity-decoded slice directly into `arena` and return `(offset, len)`.
#[inline]
fn push_decoded_into_arena(arena: &mut String, s: &str) -> (u32, u32) {
    let start = arena.len();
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
                        _ => start_ms + 3_600_000,
                    };
                    let (title_off, title_len) =
                        push_decoded_into_arena(&mut arena, strip_cdata(title_raw));
                    let (desc_off, desc_len) = match desc_raw {
                        Some(d) => push_decoded_into_arena(&mut arena, strip_cdata(d)),
                        None => (0, 0),
                    };
                    let dur = (stop_ms - start_ms).max(0);

                    upper_buf.clear();
                    if channel.is_ascii() {
                        for &ch in channel.as_bytes() {
                            upper_buf.push(ch.to_ascii_uppercase() as char);
                        }
                    } else {
                        upper_buf.push_str(&channel.to_uppercase());
                    }

                    if let Some(bucket) = by_channel.get_mut(upper_buf.as_str()) {
                        let (chan_off, chan_len) = if bucket.channel_id.as_ref() == channel {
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

pub fn epg_total_count_core() -> u32 {
    epg_store()
        .read()
        .map(|g| g.values().map(|p| p.total_count).sum::<usize>() as u32)
        .unwrap_or(0)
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
    epg_now_next_core(&playlist_id, &channel_id, now_ms as i64)
}

#[cfg(not(test))]
#[napi(js_name = "epgWindowNative")]
pub fn epg_window_native(
    playlist_id: String,
    channel_ids: Vec<String>,
    start_ms: f64,
    end_ms: f64,
) -> HashMap<String, Vec<NativeEpgProgram>> {
    epg_window_core(&playlist_id, &channel_ids, start_ms as i64, end_ms as i64)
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
}
