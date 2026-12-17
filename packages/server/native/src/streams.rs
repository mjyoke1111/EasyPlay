//! Ultra-fast single-pass Stremio/Debrid stream metadata parser & scorer
//! AND zero-regex HTML/JS media URL extractor (including ReDoS-proof Dean Edwards unpacker).

use std::borrow::Cow;
use std::collections::HashSet;

use crate::json::{
    find_array_field, push_bool, push_f64, push_opt_f64, push_opt_str, push_str, scan_number,
    scan_object, scan_str, scan_string_array, skip_value, skip_ws, take_bool, take_num, take_str,
    take_str_cow,
};
use crate::url_util::{parse_base, resolve_abs_into, ParsedBase};
use crate::util::{
    b64_val, eq_icase, find_bytes, hex_val, is_word_byte, push_xml_decoded, starts_icase,
};

#[cfg(not(test))]
use crate::util::napi_catch;
#[cfg(not(test))]
use napi::Result;
#[cfg(not(test))]
use napi_derive::napi;

// ---------------------------------------------------------------------------
// 1. Stremio / Debrid Stream Metadata Parser & Scorer (`parseStreamMetaNative`)
// ---------------------------------------------------------------------------

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeStreamMeta {
    pub resolution: Option<String>,
    pub height: u32,
    pub hdr: Option<String>,
    pub audio: Option<String>,
    pub codec: Option<String>,
    pub source: Option<String>,
    pub channels: Option<String>,
    pub cached: bool,
    #[cfg_attr(not(test), napi(js_name = "sizeBytes"))]
    pub size_bytes: Option<f64>,
    pub seeders: Option<u32>,
    pub languages: Vec<String>,
    pub score: f64,
}

#[inline(always)]
fn is_sep(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'.' | b'_' | b'-')
}

#[inline]
fn word_boundary_before(b: &[u8], i: usize) -> bool {
    i == 0 || !is_word_byte(b[i - 1])
}

#[inline]
fn word_boundary_after(b: &[u8], end: usize) -> bool {
    end >= b.len() || !is_word_byte(b[end])
}

struct TagInfo {
    name: &'static str,
    meta_score: f64,
    rank_score: f64,
    reason: &'static str,
}

const HDR_INFO: [TagInfo; 4] = [
    TagInfo {
        name: "",
        meta_score: 0.0,
        rank_score: 0.0,
        reason: "",
    },
    TagInfo {
        name: "HDR",
        meta_score: 40.0,
        rank_score: 50.0,
        reason: "hdr:HDR",
    },
    TagInfo {
        name: "HDR10+",
        meta_score: 50.0,
        rank_score: 60.0,
        reason: "hdr:HDR10+",
    },
    TagInfo {
        name: "DV",
        meta_score: 60.0,
        rank_score: 70.0,
        reason: "hdr:DV",
    },
];

const CODEC_INFO: [TagInfo; 4] = [
    TagInfo {
        name: "",
        meta_score: 0.0,
        rank_score: 0.0,
        reason: "",
    },
    TagInfo {
        name: "AVC",
        meta_score: 10.0,
        rank_score: 6.0,
        reason: "codec:AVC",
    },
    TagInfo {
        name: "AV1",
        meta_score: 20.0,
        rank_score: 12.0,
        reason: "codec:AV1",
    },
    TagInfo {
        name: "HEVC",
        meta_score: 18.0,
        rank_score: 10.0,
        reason: "codec:HEVC",
    },
];

const AUDIO_INFO: [TagInfo; 8] = [
    TagInfo {
        name: "",
        meta_score: 0.0,
        rank_score: 0.0,
        reason: "",
    },
    TagInfo {
        name: "AAC",
        meta_score: 8.0,
        rank_score: 4.0,
        reason: "audio:AAC",
    },
    TagInfo {
        name: "AC3",
        meta_score: 12.0,
        rank_score: 8.0,
        reason: "audio:AC3",
    },
    TagInfo {
        name: "EAC3",
        meta_score: 20.0,
        rank_score: 12.0,
        reason: "audio:EAC3",
    },
    TagInfo {
        name: "DTS",
        meta_score: 25.0,
        rank_score: 14.0,
        reason: "audio:DTS",
    },
    TagInfo {
        name: "DTS-HD",
        meta_score: 35.0,
        rank_score: 18.0,
        reason: "audio:DTS-HD",
    },
    TagInfo {
        name: "TrueHD",
        meta_score: 40.0,
        rank_score: 20.0,
        reason: "audio:TrueHD",
    },
    TagInfo {
        name: "Atmos",
        meta_score: 45.0,
        rank_score: 25.0,
        reason: "audio:Atmos",
    },
];

const SOURCE_INFO: [TagInfo; 6] = [
    TagInfo {
        name: "",
        meta_score: 0.0,
        rank_score: 0.0,
        reason: "",
    },
    TagInfo {
        name: "HDTV",
        meta_score: 20.0,
        rank_score: 10.0,
        reason: "source:HDTV",
    },
    TagInfo {
        name: "WEBRip",
        meta_score: 35.0,
        rank_score: 15.0,
        reason: "source:WEBRip",
    },
    TagInfo {
        name: "WEB-DL",
        meta_score: 50.0,
        rank_score: 25.0,
        reason: "source:WEB-DL",
    },
    TagInfo {
        name: "BluRay",
        meta_score: 60.0,
        rank_score: 30.0,
        reason: "source:BluRay",
    },
    TagInfo {
        name: "REMUX",
        meta_score: 80.0,
        rank_score: 40.0,
        reason: "source:REMUX",
    },
];

const LANG_CODES: [&str; 12] = [
    "Dual", "Multi", "HI", "EN", "JA", "ES", "FR", "DE", "KO", "AR", "TA", "TE",
];

#[inline]
fn height_label(h: u32) -> &'static str {
    match h {
        2160 => "4K",
        1440 => "1440p",
        1080 => "1080p",
        720 => "720p",
        480 => "480p",
        360 => "360p",
        _ => "Auto",
    }
}

#[inline]
fn height_base_score(h: u32) -> (f64, Option<&'static str>) {
    if h >= 2160 {
        (400.0, Some("res:2160p"))
    } else if h >= 1440 {
        (300.0, Some("res:1440p"))
    } else if h >= 1080 {
        (220.0, Some("res:1080p"))
    } else if h >= 720 {
        (120.0, Some("res:720p"))
    } else if h >= 480 {
        (60.0, Some("res:480p"))
    } else if h > 0 {
        (30.0, Some("res:sd"))
    } else {
        (0.0, None)
    }
}

#[inline]
fn tag_name(table: &[TagInfo], rank: u8) -> Option<&'static str> {
    table
        .get(rank as usize)
        .map(|t| t.name)
        .filter(|n| !n.is_empty())
}

#[inline]
fn tag_meta_score(table: &[TagInfo], rank: u8) -> f64 {
    table.get(rank as usize).map_or(0.0, |t| t.meta_score)
}

#[derive(Clone, Copy)]
struct MetaAcc {
    height: u32,
    hdr_rank: u8,      // 3=DV, 2=HDR10+, 1=HDR
    codec_rank: u8,    // 3=HEVC, 2=AV1, 1=AVC
    audio_rank: u8,    // 7=Atmos, 6=TrueHD, 5=DTS-HD, 4=DTS, 3=EAC3, 2=AC3, 1=AAC
    source_rank: u8,   // 5=REMUX, 4=BluRay, 3=WEB-DL, 2=WEBRip, 1=HDTV
    channels_rank: u8, // 3=7.1, 2=5.1, 1=2.0
    cached: bool,
    size_bytes: Option<f64>,
    seeders: Option<u32>,
    lang_mask: u16, // bits 0..12 in canonical order
}

impl MetaAcc {
    fn new() -> Self {
        Self {
            height: 0,
            hdr_rank: 0,
            codec_rank: 0,
            audio_rank: 0,
            source_rank: 0,
            channels_rank: 0,
            cached: false,
            size_bytes: None,
            seeders: None,
            lang_mask: 0,
        }
    }

    #[inline]
    fn set_height(&mut self, h: u32) {
        if h > self.height {
            self.height = h;
        }
    }

    #[inline]
    fn set_hdr(&mut self, r: u8) {
        if r > self.hdr_rank {
            self.hdr_rank = r;
        }
    }

    #[inline]
    fn set_codec(&mut self, r: u8) {
        if r > self.codec_rank {
            self.codec_rank = r;
        }
    }

    #[inline]
    fn set_audio(&mut self, r: u8) {
        if r > self.audio_rank {
            self.audio_rank = r;
        }
    }

    #[inline]
    fn check_channel_at(&mut self, b: &[u8], pos: usize) {
        let len = b.len();
        if pos + 2 >= len || b[pos + 1] != b'.' {
            return;
        }
        let c = b[pos];
        let valid_pair =
            (c == b'2' && b[pos + 2] == b'0') || (matches!(c, b'7' | b'5') && b[pos + 2] == b'1');
        if !valid_pair || (pos > 0 && b[pos - 1].is_ascii_digit()) {
            return;
        }
        let after = pos + 3;
        if after < len && b[after].is_ascii_digit() {
            return;
        }
        let mut u = after;
        while u < len && b[u].is_ascii_whitespace() {
            u += 1;
        }
        let is_size_unit = (starts_icase(&b[u..], b"gib") && word_boundary_after(b, u + 3))
            || (starts_icase(&b[u..], b"mib") && word_boundary_after(b, u + 3))
            || (starts_icase(&b[u..], b"gb") && word_boundary_after(b, u + 2))
            || (starts_icase(&b[u..], b"mb") && word_boundary_after(b, u + 2));
        if !is_size_unit {
            let ch_rank = match c {
                b'7' => 3,
                b'5' => 2,
                _ => 1,
            };
            if ch_rank > self.channels_rank {
                self.channels_rank = ch_rank;
            }
        }
    }

    #[inline]
    fn set_source(&mut self, r: u8) {
        if r > self.source_rank {
            self.source_rank = r;
        }
    }

    fn scan_slice(&mut self, s: &str) {
        let b = s.as_bytes();
        let len = b.len();
        let mut i = 0usize;

        while i < len {
            let c = b[i];

            // UTF-8 emoji checks: ⚡ (E2 9A A1), 👤 (F0 9F 91 A4), 🌱 (F0 9F 8C B1)
            if c == 0xE2 && i + 2 < len && b[i + 1] == 0x9A && b[i + 2] == 0xA1 {
                self.cached = true;
                i += 3;
                continue;
            }
            if c == 0xF0
                && i + 3 < len
                && b[i + 1] == 0x9F
                && ((b[i + 2] == 0x91 && b[i + 3] == 0xA4)
                    || (b[i + 2] == 0x8C && b[i + 3] == 0xB1))
            {
                if self.seeders.is_none() {
                    let mut j = i + 4;
                    while j < len && matches!(b[j], b' ' | b'\t' | b':') {
                        j += 1;
                    }
                    let dstart = j;
                    let mut val: u32 = 0;
                    while j < len && b[j].is_ascii_digit() {
                        val = val.saturating_mul(10).saturating_add((b[j] - b'0') as u32);
                        j += 1;
                    }
                    if j > dstart {
                        self.seeders = Some(val);
                    }
                }
                i += 4;
                continue;
            }

            // Debrid cache badges: `[RD+]`, `[TB+]`, `[AD+]`, `[PM+]`, `[ED+]`, `[DL+]`, `[OC+]`
            if c == b'[' && i + 4 < len && b[i + 3] == b'+' && b[i + 4] == b']' {
                let code = [b[i + 1].to_ascii_uppercase(), b[i + 2].to_ascii_uppercase()];
                if matches!(&code, b"RD" | b"TB" | b"AD" | b"PM" | b"ED" | b"DL" | b"OC") {
                    self.cached = true;
                    i += 5;
                    continue;
                }
            }

            // Channel count (`7.1` / `5.1` / `2.0`), matching `(?:^|[^0-9])(?:7\.1|5\.1|2\.0)(?![0-9]|\s*(?:gb|gib|mb|mib)\b)`
            self.check_channel_at(b, i);

            // Only match word-started tokens at word boundaries
            if !word_boundary_before(b, i) {
                i += 1;
                continue;
            }

            // Numeric tokens: resolution (2160p/4k/1440p/2k/1080p/720p/480p/360p), size (64.5 GB), seeders (142 seeds)
            if c.is_ascii_digit() {
                let mut j = i;
                while j < len && b[j].is_ascii_digit() {
                    j += 1;
                }
                // Check size: `\b(\d+(?:\.\d{1,2})?)\s*(GB|GiB|MB|MiB)\b`
                if self.size_bytes.is_none() {
                    let mut num_end = j;
                    if j < len && b[j] == b'.' && j + 1 < len && b[j + 1].is_ascii_digit() {
                        num_end = j + 2;
                        if num_end < len && b[num_end].is_ascii_digit() {
                            num_end += 1;
                        }
                    }
                    let mut u_pos = num_end;
                    while u_pos < len && matches!(b[u_pos], b' ' | b'\t') {
                        u_pos += 1;
                    }
                    let unit_info: Option<(bool, usize)> = if starts_icase(&b[u_pos..], b"gib")
                        && word_boundary_after(b, u_pos + 3)
                    {
                        Some((true, u_pos + 3))
                    } else if starts_icase(&b[u_pos..], b"mib") && word_boundary_after(b, u_pos + 3)
                    {
                        Some((false, u_pos + 3))
                    } else if starts_icase(&b[u_pos..], b"gb") && word_boundary_after(b, u_pos + 2)
                    {
                        Some((true, u_pos + 2))
                    } else if starts_icase(&b[u_pos..], b"mb") && word_boundary_after(b, u_pos + 2)
                    {
                        Some((false, u_pos + 2))
                    } else {
                        None
                    };
                    if let Some((is_gb, _end)) = unit_info {
                        if let Ok(val) = s[i..num_end].parse::<f64>() {
                            if val.is_finite() && val > 0.0 {
                                let mult = if is_gb {
                                    1024.0 * 1024.0 * 1024.0
                                } else {
                                    1024.0 * 1024.0
                                };
                                self.size_bytes = Some((val * mult).round());
                            }
                        }
                    }
                }

                // Check `<digits> seeders|seeds`
                if self.seeders.is_none() && j - i <= 7 {
                    let mut sp = j;
                    while sp < len && matches!(b[sp], b' ' | b'\t') {
                        sp += 1;
                    }
                    if sp > j
                        && ((starts_icase(&b[sp..], b"seeders") && word_boundary_after(b, sp + 7))
                            || (starts_icase(&b[sp..], b"seeds") && word_boundary_after(b, sp + 5)))
                    {
                        if let Ok(v) = s[i..j].parse::<u32>() {
                            self.seeders = Some(v);
                        }
                    }
                }

                // Check resolution token: 2160p, 1440p, 1080p, 720p, 480p, 360p, 4k, 2k
                let mut tok_end = j;
                while tok_end < len && b[tok_end].is_ascii_alphanumeric() {
                    tok_end += 1;
                }
                if word_boundary_after(b, tok_end) {
                    let tok = &b[i..tok_end];
                    if eq_icase(tok, b"2160p") || eq_icase(tok, b"4k") {
                        self.set_height(2160);
                    } else if eq_icase(tok, b"1440p") || eq_icase(tok, b"2k") {
                        self.set_height(1440);
                    } else if eq_icase(tok, b"1080p") {
                        self.set_height(1080);
                    } else if eq_icase(tok, b"720p") {
                        self.set_height(720);
                    } else if eq_icase(tok, b"480p") {
                        self.set_height(480);
                    } else if eq_icase(tok, b"360p") {
                        self.set_height(360);
                    }
                }
                i = tok_end.max(i + 1);
                continue;
            }

            if !c.is_ascii_alphabetic() {
                i += 1;
                continue;
            }

            let mut tok_end = i + 1;
            while tok_end < len && b[tok_end].is_ascii_alphanumeric() {
                tok_end += 1;
            }
            let tok = &b[i..tok_end];
            let next_char = if tok_end < len { b[tok_end] } else { 0 };
            let ends_word = word_boundary_after(b, tok_end);

            // Multi-part & compound tags first (hyphenated / dotted / spaced)
            match c | 0x20 {
                b'a' => {
                    if ends_word {
                        if eq_icase(tok, b"av1") {
                            self.set_codec(2);
                        } else if eq_icase(tok, b"avc") {
                            self.set_codec(1);
                        } else if eq_icase(tok, b"atmos") {
                            self.set_audio(7);
                        } else if eq_icase(tok, b"ac3") {
                            self.set_audio(2);
                        } else if eq_icase(tok, b"aac") {
                            self.set_audio(1);
                        } else if eq_icase(tok, b"arabic") || eq_icase(tok, b"ara") {
                            self.lang_mask |= 1 << 9;
                        } else if eq_icase(tok, b"ac")
                            && next_char == b'-'
                            && tok_end + 1 < len
                            && b[tok_end + 1] == b'3'
                            && word_boundary_after(b, tok_end + 2)
                        {
                            self.set_audio(2);
                        }
                    }
                }
                b'b' => {
                    if ends_word
                        && (eq_icase(tok, b"bluray")
                            || eq_icase(tok, b"bdrip")
                            || eq_icase(tok, b"brrip")
                            || (eq_icase(tok, b"blu")
                                && next_char == b'-'
                                && starts_icase(&b[tok_end + 1..], b"ray")
                                && word_boundary_after(b, tok_end + 4)))
                    {
                        self.set_source(4);
                    }
                }
                b'c' => {
                    if ends_word && eq_icase(tok, b"cached") {
                        self.cached = true;
                    }
                }
                b'd' => {
                    // Check `dolby[\s._-]*(vision|digital([\s._-]*plus)?)`
                    if eq_icase(tok, b"dolby") {
                        let mut k = tok_end;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"vision") && word_boundary_after(b, k + 6) {
                            self.set_hdr(3);
                        } else if starts_icase(&b[k..], b"digital") {
                            let d_end = k + 7;
                            let mut p = d_end;
                            while p < len && is_sep(b[p]) {
                                p += 1;
                            }
                            if starts_icase(&b[p..], b"plus") && word_boundary_after(b, p + 4) {
                                self.set_audio(3);
                            } else if word_boundary_after(b, d_end) {
                                self.set_audio(2);
                            }
                        }
                    } else if eq_icase(tok, b"dual") {
                        let mut k = tok_end;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"audio") && word_boundary_after(b, k + 5) {
                            self.lang_mask |= 1 << 0;
                        }
                    } else if starts_icase(tok, b"dts") {
                        let after_dts = i + 3;
                        let mut k = after_dts;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"hd") {
                            // Matches `\bdts[\s._-]*hd` (even `DTS-HD.MA`)
                            self.set_audio(5);
                        } else if k < len && (b[k] | 0x20) == b'x' && word_boundary_after(b, k + 1)
                        {
                            self.set_audio(5);
                        } else if ends_word && tok.len() == 3 {
                            self.set_audio(4);
                        }
                    } else if eq_icase(tok, b"dd") && next_char == b'+' {
                        // Matches `DD+` and `DD+5.1` (`\bdd\+(?![a-z])`)
                        if tok_end + 1 >= len || !b[tok_end + 1].is_ascii_alphabetic() {
                            self.set_audio(3);
                        }
                    } else if tok.len() == 4
                        && starts_icase(tok, b"ddp")
                        && tok[3].is_ascii_digit()
                        && next_char == b'.'
                        && tok_end + 1 < len
                        && b[tok_end + 1].is_ascii_digit()
                    {
                        self.set_audio(3);
                    } else if (eq_icase(tok, b"dd5")
                        && next_char == b'.'
                        && tok_end + 1 < len
                        && b[tok_end + 1] == b'1'
                        && word_boundary_after(b, tok_end + 2))
                        || (eq_icase(tok, b"dd2")
                            && next_char == b'.'
                            && tok_end + 1 < len
                            && b[tok_end + 1] == b'0'
                            && word_boundary_after(b, tok_end + 2))
                    {
                        self.set_audio(2);
                    } else if ends_word {
                        if eq_icase(tok, b"dv") || eq_icase(tok, b"dovi") {
                            self.set_hdr(3);
                        } else if eq_icase(tok, b"ddp") {
                            self.set_audio(3);
                        } else if eq_icase(tok, b"deu") {
                            self.lang_mask |= 1 << 7;
                        }
                    }
                    // Also handle `dual_audio` / `dolby_vision` where `_` joins words
                    if starts_icase(&b[i..], b"dual") {
                        let mut k = i + 4;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"audio") && word_boundary_after(b, k + 5) {
                            self.lang_mask |= 1 << 0;
                        }
                    }
                    if starts_icase(&b[i..], b"dolby") {
                        let mut k = i + 5;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"vision") && word_boundary_after(b, k + 6) {
                            self.set_hdr(3);
                        }
                    }
                }
                b'e' => {
                    if ends_word {
                        if eq_icase(tok, b"eac3") {
                            self.set_audio(3);
                        } else if eq_icase(tok, b"english") || eq_icase(tok, b"eng") {
                            self.lang_mask |= 1 << 3;
                        } else if eq_icase(tok, b"esp") {
                            self.lang_mask |= 1 << 5;
                        } else if eq_icase(tok, b"e")
                            && next_char == b'-'
                            && starts_icase(&b[tok_end + 1..], b"ac")
                        {
                            let after_ac = tok_end + 3;
                            if (after_ac < len
                                && b[after_ac] == b'3'
                                && word_boundary_after(b, after_ac + 1))
                                || (after_ac + 1 < len
                                    && b[after_ac] == b'-'
                                    && b[after_ac + 1] == b'3'
                                    && word_boundary_after(b, after_ac + 2))
                            {
                                self.set_audio(3);
                            }
                        } else if eq_icase(tok, b"eac")
                            && next_char == b'-'
                            && tok_end + 1 < len
                            && b[tok_end + 1] == b'3'
                            && word_boundary_after(b, tok_end + 2)
                        {
                            self.set_audio(3);
                        }
                    }
                }
                b'f' => {
                    if ends_word {
                        if eq_icase(tok, b"fhd") {
                            self.set_height(1080);
                        } else if eq_icase(tok, b"full") {
                            let mut k = tok_end;
                            while k < len && matches!(b[k], b' ' | b'\t') {
                                k += 1;
                            }
                            if starts_icase(&b[k..], b"hd") && word_boundary_after(b, k + 2) {
                                self.set_height(1080);
                            }
                        } else if eq_icase(tok, b"french") || eq_icase(tok, b"fre") {
                            self.lang_mask |= 1 << 6;
                        }
                    }
                }
                b'g' => {
                    if ends_word && (eq_icase(tok, b"german") || eq_icase(tok, b"ger")) {
                        self.lang_mask |= 1 << 7;
                    }
                }
                b'h' => {
                    if eq_icase(tok, b"hdr10") {
                        if next_char == b'+' {
                            self.set_hdr(2);
                        } else if ends_word {
                            let mut k = tok_end;
                            while k < len && is_sep(b[k]) {
                                k += 1;
                            }
                            if starts_icase(&b[k..], b"plus") && word_boundary_after(b, k + 4) {
                                self.set_hdr(2);
                            } else {
                                self.set_hdr(1);
                            }
                        }
                    } else if ends_word && eq_icase(tok, b"hdr10plus") {
                        self.set_hdr(2);
                    } else if ends_word {
                        if eq_icase(tok, b"hdr") {
                            self.set_hdr(1);
                        } else if eq_icase(tok, b"hevc") || eq_icase(tok, b"h265") {
                            self.set_codec(3);
                        } else if eq_icase(tok, b"h264") {
                            self.set_codec(1);
                        } else if eq_icase(tok, b"hdtv") {
                            self.set_source(1);
                        } else if eq_icase(tok, b"hd") {
                            self.set_height(720);
                        } else if eq_icase(tok, b"hindi") || eq_icase(tok, b"hin") {
                            self.lang_mask |= 1 << 2;
                        } else if eq_icase(tok, b"h") && next_char == b'.' {
                            if starts_icase(&b[tok_end + 1..], b"265")
                                && word_boundary_after(b, tok_end + 4)
                            {
                                self.set_codec(3);
                            } else if starts_icase(&b[tok_end + 1..], b"264")
                                && word_boundary_after(b, tok_end + 4)
                            {
                                self.set_codec(1);
                            }
                        }
                    }
                }
                b'i' => {
                    if ends_word && eq_icase(tok, b"instant") {
                        self.cached = true;
                    }
                }
                b'j' => {
                    if ends_word && (eq_icase(tok, b"japanese") || eq_icase(tok, b"jpn")) {
                        self.lang_mask |= 1 << 4;
                    }
                }
                b'k' => {
                    if ends_word && (eq_icase(tok, b"korean") || eq_icase(tok, b"kor")) {
                        self.lang_mask |= 1 << 8;
                    }
                }
                b'l' => {
                    if ends_word && eq_icase(tok, b"latino") {
                        self.lang_mask |= 1 << 5;
                    }
                }
                b'm' => {
                    if ends_word && eq_icase(tok, b"multi") {
                        self.lang_mask |= 1 << 1;
                    }
                }
                b'q' => {
                    if ends_word && eq_icase(tok, b"qhd") {
                        self.set_height(1440);
                    }
                }
                b'r' => {
                    if ends_word && eq_icase(tok, b"remux") {
                        self.set_source(5);
                    }
                }
                b's' => {
                    if ends_word {
                        if eq_icase(tok, b"sd") {
                            self.set_height(480);
                        } else if eq_icase(tok, b"spanish") {
                            self.lang_mask |= 1 << 5;
                        } else if self.seeders.is_none()
                            && (eq_icase(tok, b"seeders")
                                || eq_icase(tok, b"seeds")
                                || (eq_icase(tok, b"s") && next_char == b':'))
                        {
                            let mut j = tok_end;
                            while j < len && matches!(b[j], b' ' | b'\t') {
                                j += 1;
                            }
                            if j < len && b[j] == b':' {
                                j += 1;
                            }
                            while j < len && matches!(b[j], b' ' | b'\t') {
                                j += 1;
                            }
                            let dstart = j;
                            let mut val: u32 = 0;
                            while j < len && b[j].is_ascii_digit() {
                                val = val.saturating_mul(10).saturating_add((b[j] - b'0') as u32);
                                j += 1;
                            }
                            if j > dstart && word_boundary_after(b, j) {
                                self.seeders = Some(val);
                            }
                        }
                    }
                }
                b't' => {
                    if ends_word {
                        if eq_icase(tok, b"truehd") {
                            self.set_audio(6);
                        } else if eq_icase(tok, b"tamil") || eq_icase(tok, b"tam") {
                            self.lang_mask |= 1 << 10;
                        } else if eq_icase(tok, b"telugu") || eq_icase(tok, b"tel") {
                            self.lang_mask |= 1 << 11;
                        }
                    }
                }
                b'u' => {
                    if ends_word && eq_icase(tok, b"uhd") {
                        self.set_height(2160);
                    }
                }
                b'v' => {
                    if ends_word && (eq_icase(tok, b"vfq") || eq_icase(tok, b"vff")) {
                        self.lang_mask |= 1 << 6;
                    }
                }
                b'w' => {
                    if ends_word {
                        if eq_icase(tok, b"webdl") {
                            self.set_source(3);
                        } else if eq_icase(tok, b"webrip") {
                            self.set_source(2);
                        } else if eq_icase(tok, b"web")
                            && next_char == b'-'
                            && starts_icase(&b[tok_end + 1..], b"dl")
                            && word_boundary_after(b, tok_end + 3)
                        {
                            self.set_source(3);
                        }
                    }
                }
                b'x' if ends_word => {
                    if eq_icase(tok, b"x265") {
                        self.set_codec(3);
                    } else if eq_icase(tok, b"x264") {
                        self.set_codec(1);
                    }
                }
                _ => {}
            }

            if tok_end > i + 1 {
                self.check_channel_at(b, tok_end - 1);
            }
            i = tok_end;
        }
    }

    fn push_languages(&self, out: &mut Vec<String>) {
        for (bit, &code) in LANG_CODES.iter().enumerate() {
            if (self.lang_mask & (1u16 << bit)) != 0 {
                out.push(code.to_string());
                if out.len() >= 4 {
                    break;
                }
            }
        }
    }

    fn meta_score(&self) -> f64 {
        height_base_score(self.height).0
            + if self.cached { 250.0 } else { 0.0 }
            + tag_meta_score(&HDR_INFO, self.hdr_rank)
            + tag_meta_score(&SOURCE_INFO, self.source_rank)
            + tag_meta_score(&AUDIO_INFO, self.audio_rank)
            + tag_meta_score(&CODEC_INFO, self.codec_rank)
            + self.seeders.map_or(0.0, |s| (s.min(200) as f64) * 0.25)
    }

    fn finish(self) -> NativeStreamMeta {
        let mut languages = Vec::with_capacity(4);
        self.push_languages(&mut languages);

        let channels = match self.channels_rank {
            3 => Some("7.1".to_string()),
            2 => Some("5.1".to_string()),
            1 => Some("2.0".to_string()),
            _ => None,
        };
        NativeStreamMeta {
            resolution: (self.height > 0).then(|| height_label(self.height).to_string()),
            height: self.height,
            hdr: tag_name(&HDR_INFO, self.hdr_rank).map(str::to_string),
            audio: tag_name(&AUDIO_INFO, self.audio_rank).map(str::to_string),
            codec: tag_name(&CODEC_INFO, self.codec_rank).map(str::to_string),
            source: tag_name(&SOURCE_INFO, self.source_rank).map(str::to_string),
            channels,
            cached: self.cached,
            size_bytes: self.size_bytes,
            seeders: self.seeders,
            languages,
            score: self.meta_score(),
        }
    }
}

pub fn parse_stream_meta_core(name: &str, title: &str, url: Option<&str>) -> NativeStreamMeta {
    let mut acc = MetaAcc::new();
    acc.scan_slice(name);
    acc.scan_slice(title);
    if let Some(u) = url {
        acc.scan_slice(u);
    }
    acc.finish()
}

#[cfg(not(test))]
#[napi(js_name = "parseStreamMetaNative")]
pub fn parse_stream_meta_native(
    name: String,
    title: String,
    url: Option<String>,
) -> Result<NativeStreamMeta> {
    napi_catch(|| parse_stream_meta_core(&name, &title, url.as_deref()))
}

// ---------------------------------------------------------------------------
// 2. Zero-Regex HTML/JS Media URL Extractor (`extractMediaUrlsNative`)
// ---------------------------------------------------------------------------

const MAX_HTML_SCAN_BYTES: usize = 512_000;
const MAX_SRCDOC_DEPTH: usize = 2;

#[inline]
fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut i = max_bytes;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn unescape_js_string(s: &str) -> String {
    if !s.as_bytes().contains(&b'\\') {
        return s.to_string();
    }
    let b = s.as_bytes();
    let len = b.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    while i < len {
        if b[i] == b'\\' && i + 1 < len {
            let nxt = b[i + 1];
            if matches!(nxt, b'\'' | b'"' | b'\\' | b'/') {
                out.push(nxt as char);
                i += 2;
                continue;
            }
            if (nxt == b'x' || nxt == b'X') && i + 3 < len {
                if let (Some(hi), Some(lo)) = (hex_val(b[i + 2]), hex_val(b[i + 3])) {
                    out.push(((hi << 4) | lo) as char);
                    i += 4;
                    continue;
                }
            }
            if (nxt == b'u' || nxt == b'U') && i + 5 < len && starts_icase(&b[i + 2..], b"002f") {
                out.push('/');
                i += 6;
                continue;
            }
        }
        // Safe UTF-8 step
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[inline]
fn decode_packer_token(tok: &str, radix: usize, count: usize) -> Option<usize> {
    let bytes = tok.as_bytes();
    if bytes.is_empty() || (bytes.len() > 1 && bytes[0] == b'0') {
        return None;
    }
    let mut idx = 0usize;
    for &b in bytes {
        let d = match b {
            b'0'..=b'9' => (b - b'0') as usize,
            b'a'..=b'z' => (b - b'a' + 10) as usize,
            b'A'..=b'Z' => (b - b'A' + 36) as usize,
            _ => return None,
        };
        if d >= radix {
            return None;
        }
        idx = idx.checked_mul(radix)?.checked_add(d)?;
    }
    (idx < count).then_some(idx)
}

/// Parse a JS single- or double-quoted string starting at `b[pos]` (where `b[pos]` is `'` or `"`).
/// Linear O(N), zero backtracking. Returns `(inner_slice, end_pos_after_quote)`.
fn parse_js_quoted_string(s: &str, pos: usize, max_len: usize) -> Option<(&str, usize)> {
    let b = s.as_bytes();
    if pos >= b.len() {
        return None;
    }
    let quote = b[pos];
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let start = pos + 1;
    let limit = b.len().min(start + max_len);
    let mut i = start;
    while i < limit {
        let ch = b[i];
        if ch == b'\\' {
            i += 2;
            continue;
        }
        if ch == quote {
            return Some((&s[start..i], i + 1));
        }
        i += 1;
    }
    None
}

/// Linear, ReDoS-proof Dean Edwards `eval(function(p,a,c,k,e,d/r){...}(...))` unpacker.
fn unpack_dean_edwards_core(input: &str, max_blocks: usize) -> String {
    let b = input.as_bytes();
    if find_bytes(b, b"eval(").is_none() || find_bytes(b, b".split(").is_none() {
        return String::new();
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut pos = 0usize;

    while chunks.len() < max_blocks {
        let rel = match find_bytes(&b[pos..], b"eval(") {
            Some(r) => r,
            None => break,
        };
        let mut i = skip_ws(b, pos + rel + 5);
        pos = pos + rel + 5;

        if !b[i..].starts_with(b"function") {
            continue;
        }
        i = skip_ws(b, i + 8);
        if i >= b.len() || b[i] != b'(' {
            continue;
        }
        // Match `(p, a, c, k, e, d|r)`
        let expected_params = *b"packe";
        let mut ok = true;
        i += 1;
        for &ep in &expected_params {
            i = skip_ws(b, i);
            if i >= b.len() || b[i] != ep {
                ok = false;
                break;
            }
            i = skip_ws(b, i + 1);
            if i >= b.len() || b[i] != b',' {
                ok = false;
                break;
            }
            i += 1;
        }
        if !ok {
            continue;
        }
        i = skip_ws(b, i);
        if i >= b.len() || (b[i] != b'd' && b[i] != b'r') {
            continue;
        }
        i = skip_ws(b, i + 1);
        if i >= b.len() || b[i] != b')' {
            continue;
        }
        i = skip_ws(b, i + 1);
        if i >= b.len() || b[i] != b'{' {
            continue;
        }
        // Scan function body (up to 620 bytes) tracking brace depth
        let body_start = i;
        let body_limit = b.len().min(body_start + 620);
        let mut depth = 0i32;
        while i < body_limit {
            if b[i] == b'{' {
                depth += 1;
            } else if b[i] == b'}' {
                depth -= 1;
                if depth == 0 {
                    i += 1;
                    break;
                }
            }
            i += 1;
        }
        if depth != 0 {
            continue;
        }
        i = skip_ws(b, i);
        if i >= b.len() || b[i] != b'(' {
            continue;
        }
        i = skip_ws(b, i + 1);
        let (payload_raw, after_payload) = match parse_js_quoted_string(input, i, 260_000) {
            Some((s, end)) if s.len() >= 10 => (s, end),
            _ => continue,
        };
        i = skip_ws(b, after_payload);
        if i >= b.len() || b[i] != b',' {
            continue;
        }
        i = skip_ws(b, i + 1);
        let r_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == r_start || i - r_start > 2 {
            continue;
        }
        let radix: usize = match input[r_start..i].parse() {
            Ok(v) if (2..=62).contains(&v) => v,
            _ => continue,
        };
        i = skip_ws(b, i);
        if i >= b.len() || b[i] != b',' {
            continue;
        }
        i = skip_ws(b, i + 1);
        let c_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == c_start || i - c_start > 5 {
            continue;
        }
        let count: usize = match input[c_start..i].parse() {
            Ok(v) if (1..=8192).contains(&v) => v,
            _ => continue,
        };
        i = skip_ws(b, i);
        if i >= b.len() || b[i] != b',' {
            continue;
        }
        i = skip_ws(b, i + 1);
        let (sym_raw, after_sym) = match parse_js_quoted_string(input, i, 260_000) {
            Some((s, end)) if !s.is_empty() => (s, end),
            _ => continue,
        };
        if !b[after_sym..].starts_with(b".split(") {
            continue;
        }
        let mut sp = skip_ws(b, after_sym + 7);
        if sp + 2 >= b.len()
            || !((b[sp] == b'\'' && b[sp + 1] == b'|' && b[sp + 2] == b'\'')
                || (b[sp] == b'"' && b[sp + 1] == b'|' && b[sp + 2] == b'"'))
        {
            continue;
        }
        sp = skip_ws(b, sp + 3);
        if sp >= b.len() || b[sp] != b')' {
            continue;
        }
        pos = sp + 1;

        let payload = unescape_js_string(payload_raw);
        let sym_unesc = unescape_js_string(sym_raw);
        let symtab: Vec<&str> = sym_unesc.split('|').collect();
        let eff_count = count.min(symtab.len());
        // Replace word tokens `\b[0-9a-zA-Z]+\b`
        let pb = payload.as_bytes();
        let mut expanded = String::with_capacity(payload.len() + payload.len() / 2);
        let mut p = 0usize;
        while p < pb.len() {
            if pb[p].is_ascii_alphanumeric() {
                let start = p;
                while p < pb.len() && pb[p].is_ascii_alphanumeric() {
                    p += 1;
                }
                let prev_word = start > 0 && is_word_byte(pb[start - 1]);
                let next_word = p < pb.len() && is_word_byte(pb[p]);
                let tok = &payload[start..p];
                if !prev_word && !next_word {
                    if let Some(rep) = decode_packer_token(tok, radix, eff_count)
                        .and_then(|idx| symtab.get(idx).copied())
                        .filter(|s| !s.is_empty())
                    {
                        expanded.push_str(rep);
                        continue;
                    }
                }
                expanded.push_str(tok);
            } else {
                let ch = payload[p..].chars().next().unwrap();
                expanded.push(ch);
                p += ch.len_utf8();
            }
        }
        chunks.push(expanded);
    }

    chunks.join("\n")
}

#[inline]
fn push_unesc_char(
    out: &mut String,
    s: &str,
    copy_from: &mut usize,
    at: usize,
    next_i: usize,
    ch: char,
) -> usize {
    if out.is_empty() {
        out.reserve(s.len());
    }
    out.push_str(&s[*copy_from..at]);
    out.push(ch);
    *copy_from = next_i;
    next_i
}

fn unescape_html_js(s: &str) -> std::borrow::Cow<'_, str> {
    let b = s.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    let mut out = String::new();
    let mut copy_from = 0usize;
    while i < len {
        let ch = b[i];
        if ch == b'\\' && i + 1 < len {
            let nxt = b[i + 1];
            if nxt == b'/' {
                i = push_unesc_char(&mut out, s, &mut copy_from, i, i + 2, '/');
                continue;
            }
            if i + 3 < len && (nxt | 0x20) == b'x' && b[i + 2] == b'2' {
                if let Some(c) = match b[i + 3] | 0x20 {
                    b'f' => Some('/'),
                    0x36 => Some('&'),
                    _ => None,
                } {
                    i = push_unesc_char(&mut out, s, &mut copy_from, i, i + 4, c);
                    continue;
                }
            }
            if i + 5 < len && (nxt | 0x20) == b'u' && &b[i + 2..i + 5] == b"002" {
                if let Some(c) = match b[i + 5] | 0x20 {
                    b'f' => Some('/'),
                    0x36 => Some('&'),
                    _ => None,
                } {
                    i = push_unesc_char(&mut out, s, &mut copy_from, i, i + 6, c);
                    continue;
                }
            }
        } else if ch == b'&' && i + 4 < len && starts_icase(&b[i..], b"&amp;") {
            i = push_unesc_char(&mut out, s, &mut copy_from, i, i + 5, '&');
            continue;
        }
        i += 1;
    }
    if copy_from == 0 {
        std::borrow::Cow::Borrowed(s)
    } else {
        out.push_str(&s[copy_from..]);
        std::borrow::Cow::Owned(out)
    }
}

#[inline(always)]
fn is_url_stop(b: u8) -> bool {
    b <= 0x20 || matches!(b, b'"' | b'\'' | b'<' | b'>' | b'(' | b')' | b'\\')
}

fn match_media_ext(b: &[u8], dot: usize, include_ts: bool) -> Option<usize> {
    let rest = &b[dot..];
    if starts_icase(rest, b".m3u8") || starts_icase(rest, b".webm") {
        Some(dot + 5)
    } else if starts_icase(rest, b".mpd")
        || starts_icase(rest, b".mp4")
        || starts_icase(rest, b".mkv")
    {
        Some(dot + 4)
    } else if include_ts && starts_icase(rest, b".ts") {
        Some(dot + 3)
    } else {
        None
    }
}

fn has_player_url_hint(url: &str) -> bool {
    let b = url.as_bytes();
    let len = b.len();
    for (i, &ch) in b.iter().enumerate() {
        if ch == b'.' {
            if let Some(end) = match_media_ext(b, i, true) {
                if end == len || b[end] == b'?' {
                    return true;
                }
            }
        } else if ch == b'/' {
            let rest = &b[i + 1..];
            const HINTS: [&[u8]; 6] = [
                b"hls",
                b"dash",
                b"master",
                b"playlist",
                b"manifest",
                b"stream",
            ];
            for h in &HINTS {
                if starts_icase(rest, h) && word_boundary_after(b, i + 1 + h.len()) {
                    return true;
                }
            }
        }
    }
    false
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return None;
            }
            let hi = hex_val(b[i + 1])?;
            let lo = hex_val(b[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn decode_base64_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for &ch in bytes {
        if ch == b'=' {
            break;
        }
        let v = b64_val(ch)?;
        buf = (buf << 6) | (v as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

fn decode_srcdoc_entities(s: &str) -> String {
    let mut out = String::with_capacity(if s.as_bytes().contains(&b'&') {
        s.len()
    } else {
        0
    });
    push_xml_decoded::<true>(&mut out, s);
    out
}

#[inline]
fn is_trailer_sep_byte(c: u8) -> bool {
    matches!(
        c,
        b'/' | b'.' | b'_' | b'-' | b'?' | b'&' | b' ' | b'\t' | b'\r' | b'\n' | b'=' | b'+'
    )
}

#[inline]
fn is_encoded_sep_at(b: &[u8], pos: usize) -> usize {
    if pos + 3 <= b.len() && b[pos] == b'%' {
        let a = b[pos + 1];
        let c = b[pos + 2] | 0x20;
        if (a == b'2' && matches!(c, b'f' | b'e' | b'd' | b'0')) || (a == b'5' && c == b'f') {
            return 3;
        }
    }
    0
}

#[inline]
fn has_trailer_left_boundary(b: &[u8], pos: usize) -> bool {
    if pos == 0 || is_trailer_sep_byte(b[pos - 1]) {
        return true;
    }
    pos >= 3 && is_encoded_sep_at(b, pos - 3) == 3
}

#[inline]
fn has_trailer_right_boundary(b: &[u8], pos: usize) -> bool {
    pos >= b.len() || is_trailer_sep_byte(b[pos]) || is_encoded_sep_at(b, pos) == 3
}

fn match_multiword_trailer_at(b: &[u8], pos: usize) -> Option<usize> {
    let rest = &b[pos..];
    if starts_icase(rest, b"behind") {
        let mut p = pos + 6;
        if p < b.len() && matches!(b[p], b'.' | b'_' | b' ' | b'-') {
            p += 1;
        }
        if p + 3 <= b.len() && starts_icase(&b[p..], b"the") {
            p += 3;
            if p < b.len() && matches!(b[p], b'.' | b'_' | b' ' | b'-') {
                p += 1;
            }
            if p + 6 <= b.len() && starts_icase(&b[p..], b"scenes") {
                return Some(p + 6);
            }
        }
    } else if starts_icase(rest, b"sizzle") {
        let mut p = pos + 6;
        if p < b.len() && matches!(b[p], b'.' | b'_' | b' ' | b'-') {
            p += 1;
        }
        if p + 4 <= b.len() && starts_icase(&b[p..], b"reel") {
            return Some(p + 4);
        }
    } else if starts_icase(rest, b"tv") {
        let mut p = pos + 2;
        if p < b.len() && matches!(b[p], b'.' | b'_' | b' ' | b'-') {
            p += 1;
        }
        if p + 4 <= b.len() && starts_icase(&b[p..], b"spot") {
            return Some(p + 4);
        }
    }
    None
}

fn match_trailer_keyword_bit_at(b: &[u8], pos: usize) -> Option<(usize, u32)> {
    const WORDS: &[(&[u8], u32)] = &[
        (b"trailers", 0),
        (b"trailer", 1),
        (b"teasers", 2),
        (b"teaser", 3),
        (b"promos", 4),
        (b"promo", 5),
        (b"preroll", 6),
        (b"pre-roll", 6),
        (b"bumpers", 7),
        (b"bumper", 8),
        (b"previews", 9),
        (b"preview", 10),
        (b"samples", 11),
        (b"sample", 12),
        (b"featurette", 13),
    ];
    let tail = &b[pos..];
    for &(w, bit) in WORDS {
        if starts_icase(tail, w) && has_trailer_right_boundary(b, pos + w.len()) {
            return Some((pos + w.len(), bit));
        }
    }
    if let Some(end) = match_multiword_trailer_at(b, pos) {
        if has_trailer_right_boundary(b, end) {
            let bit = match b[pos] | 0x20 {
                b'b' => 14,
                b's' => 15,
                _ => 16,
            };
            return Some((end, bit));
        }
    }
    None
}

fn collect_title_allowed_mask(title_hint: Option<&str>) -> u32 {
    let Some(hint) = title_hint else {
        return 0;
    };
    let trimmed = hint.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let b = trimmed.as_bytes();
    let len = b.len();
    let mut mask = 0u32;
    let mut i = 0usize;
    while i < len {
        if has_trailer_left_boundary(b, i) {
            if let Some((end, bit)) = match_trailer_keyword_bit_at(b, i) {
                mask |= 1u32 << bit;
                i = end.max(i + 1);
                continue;
            }
        }
        i += 1;
    }
    mask
}

fn contains_disallowed_trailer_keyword(text: &str, allowed_mask: u32) -> bool {
    let b = text.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    while i < len {
        if has_trailer_left_boundary(b, i) {
            if let Some((end, bit)) = match_trailer_keyword_bit_at(b, i) {
                if (allowed_mask & (1u32 << bit)) == 0 {
                    return true;
                }
                i = end.max(i + 1);
                continue;
            }
        }
        i += 1;
    }
    false
}

fn is_trailer_embed_host_or_path(url: &str) -> bool {
    const PATS: &[&[u8]] = &[
        b"googlevideo.com",
        b"youtube.com/embed",
        b"youtube-nocookie.com/embed",
        b"youtu.be",
        b"imdb.com/video",
    ];
    let b = url.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    while i < len {
        if i == 0 || b[i - 1] == b'.' || b[i - 1] == b'/' {
            let tail = &b[i..];
            for &p in PATS {
                if starts_icase(tail, p) {
                    let e = i + p.len();
                    if e == len || matches!(b[e], b'/' | b'?' | b'#' | b'&' | b':') {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

pub(crate) fn is_trailer_or_promo_label_with_hint(label: &str, allowed_mask: u32) -> bool {
    let trimmed = label.trim();
    !trimmed.is_empty() && contains_disallowed_trailer_keyword(trimmed, allowed_mask)
}

pub(crate) fn is_trailer_or_promo_url_with_hint(url: &str, allowed_mask: u32) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if is_trailer_embed_host_or_path(trimmed) {
        return true;
    }
    let body = trimmed
        .find("://")
        .map(|p| &trimmed[p + 3..])
        .unwrap_or(trimmed);
    contains_disallowed_trailer_keyword(body, allowed_mask)
}

pub(crate) fn is_trailer_or_promo_url(url: &str) -> bool {
    is_trailer_or_promo_url_with_hint(url, 0)
}

fn add_url(raw: &str, seen: &mut HashSet<String>, out: &mut Vec<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let clean: std::borrow::Cow<'_, str> =
        if trimmed.contains("\\/") || trimmed.contains("&amp;") || trimmed.contains("&AMP;") {
            let mut tmp = trimmed.replace("\\/", "/");
            if tmp.as_bytes().contains(&b'&') {
                let unesc = unescape_html_js(&tmp);
                tmp = unesc.into_owned();
            }
            std::borrow::Cow::Owned(tmp)
        } else {
            std::borrow::Cow::Borrowed(trimmed)
        };
    let cb = clean.as_bytes();
    if (starts_icase(cb, b"http://") || starts_icase(cb, b"https://"))
        && !is_trailer_or_promo_url(clean.as_ref())
        && !seen.contains(clean.as_ref())
    {
        let owned = clean.into_owned();
        seen.insert(owned.clone());
        out.push(owned);
    }
}

fn extract_media_recursive(
    html: &str,
    _base_url: &str,
    parsed_base: Option<&ParsedBase>,
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<String>,
    scratch: &mut String,
) {
    if html.is_empty() {
        return;
    }
    let bounded = &html[..floor_char_boundary(html, MAX_HTML_SCAN_BYTES)];
    let unpacked = unpack_dean_edwards_core(bounded, 4);
    let combined_owned: String;
    let combined: &str = if !unpacked.is_empty() {
        combined_owned = format!("{}\n{}", bounded, unpacked);
        &combined_owned
    } else {
        bounded
    };
    let unescaped = unescape_html_js(combined);
    let text = unescaped.as_ref();
    let b = text.as_bytes();
    let len = b.len();

    const PLAYER_KEYS: [&[u8]; 10] = [
        b"file",
        b"hls",
        b"hlsurl",
        b"hls_url",
        b"stream",
        b"streamurl",
        b"stream_url",
        b"manifest",
        b"playlist",
        b"source",
    ];

    let mut atob_count = 0usize;
    let mut saw_iframe = false;
    let mut i = 0usize;

    // Single-pass fused scanner across direct URLs, encoded URLs, <video>/<source>,
    // relative .m3u8/.mpd, player JSON fields, and atob(...)
    while i < len {
        let ch = b[i];
        match ch {
            b'h' | b'H' => {
                if i + 12 < len
                    && (starts_icase(&b[i..], b"https://") || starts_icase(&b[i..], b"http://"))
                {
                    let scheme_end = if (b[i + 4] | 0x20) == b's' {
                        i + 8
                    } else {
                        i + 7
                    };
                    let mut j = scheme_end;
                    let max_end = len.min(scheme_end + 480 + 250);
                    while j < max_end && !is_url_stop(b[j]) {
                        j += 1;
                    }
                    let cand = &b[i..j];
                    let body_start = scheme_end - i;
                    let mut k = body_start + 8;
                    let ext_scan_end = cand.len().min(body_start + 480);
                    let mut matched_end: Option<usize> = None;
                    while k < ext_scan_end {
                        if cand[k] == b'.' {
                            if let Some(ext_end) = match_media_ext(cand, k, true) {
                                if ext_end == cand.len() {
                                    matched_end = Some(ext_end);
                                    break;
                                } else if cand[ext_end] == b'?' {
                                    matched_end = Some(cand.len().min(ext_end + 1 + 240));
                                    break;
                                } else if is_url_stop(cand[ext_end])
                                    || matches!(cand[ext_end], b'#' | b',' | b';' | b']' | b'}')
                                {
                                    matched_end = Some(ext_end);
                                    break;
                                }
                            }
                        }
                        k += 1;
                    }
                    if let Some(me) = matched_end {
                        let end = floor_char_boundary(text, i + me);
                        if end > i {
                            add_url(&text[i..end], seen, out);
                        }
                        i = end.max(i + 1);
                        continue;
                    }
                    i = scheme_end;
                    continue;
                } else if i + 18 < len
                    && (starts_icase(&b[i..], b"https%3a%2f%2f")
                        || starts_icase(&b[i..], b"http%3a%2f%2f"))
                {
                    let mut j = i;
                    let max_end = len.min(i + 760);
                    while j < max_end && !is_url_stop(b[j]) {
                        j += 1;
                    }
                    let cand = &b[i..j];
                    let mut k = 14usize;
                    let mut matched_end: Option<usize> = None;
                    while k < cand.len() {
                        if cand[k] == b'.' {
                            if let Some(ext_end) = match_media_ext(cand, k, false) {
                                if ext_end == cand.len() || starts_icase(&cand[ext_end..], b"%3f") {
                                    matched_end = Some(cand.len());
                                    break;
                                } else if is_url_stop(cand[ext_end])
                                    || matches!(cand[ext_end], b'#' | b',' | b';' | b']' | b'}')
                                {
                                    matched_end = Some(ext_end);
                                    break;
                                }
                            }
                        }
                        k += 1;
                    }
                    if let Some(me) = matched_end {
                        let end = floor_char_boundary(text, i + me);
                        if end > i {
                            if let Some(dec) = percent_decode(&text[i..end]) {
                                add_url(&dec, seen, out);
                            }
                        }
                        i = end.max(i + 1);
                        continue;
                    }
                    i += 13;
                    continue;
                }
            }
            b'<' => {
                if i + 7 < len {
                    if starts_icase(&b[i..], b"<iframe") {
                        saw_iframe = true;
                    } else {
                        let tag_len = if starts_icase(&b[i..], b"<video") {
                            6
                        } else if starts_icase(&b[i..], b"<source") {
                            7
                        } else {
                            0
                        };
                        if tag_len > 0 {
                            if let Some(gt_rel) = b[i + tag_len..].iter().position(|&c| c == b'>') {
                                let gt = i + tag_len + gt_rel;
                                let tag_slice = &text[i + tag_len..gt];
                                let tb = tag_slice.as_bytes();
                                let mut k = 0usize;
                                while k + 5 < tb.len() {
                                    let is_attr = if starts_icase(&tb[k..], b"data-src=") {
                                        Some(9usize)
                                    } else if starts_icase(&tb[k..], b"src=")
                                        && (k == 0
                                            || (!is_word_byte(tb[k - 1]) && tb[k - 1] != b'-'))
                                    {
                                        Some(4usize)
                                    } else {
                                        None
                                    };
                                    if let Some(alen) = is_attr {
                                        let q_pos = k + alen;
                                        if q_pos < tb.len()
                                            && (tb[q_pos] == b'"' || tb[q_pos] == b'\'')
                                        {
                                            let q = tb[q_pos];
                                            if let Some(end_rel) =
                                                tb[q_pos + 1..].iter().position(|&c| c == q)
                                            {
                                                let val =
                                                    &tag_slice[q_pos + 1..q_pos + 1 + end_rel];
                                                if !val.is_empty() {
                                                    if let Some(pb) = parsed_base {
                                                        if resolve_abs_into(val, pb, scratch) {
                                                            add_url(scratch, seen, out);
                                                        }
                                                    } else {
                                                        add_url(val, seen, out);
                                                    }
                                                }
                                                k = q_pos + 1 + end_rel + 1;
                                                continue;
                                            }
                                        }
                                    }
                                    k += 1;
                                }
                                i = gt + 1;
                                continue;
                            }
                        }
                    }
                }
            }
            b'"' | b'\'' => {
                // Relative manifest URL `"(/|./)...(.m3u8|.mpd)(?...)?"`
                if i + 6 < len
                    && (b[i + 1] == b'/' || (b[i + 1] == b'.' && i + 2 < len && b[i + 2] == b'/'))
                {
                    let mut j = i + 1;
                    let limit = len.min(i + 512);
                    while j < limit && b[j] != ch && b[j] > 0x20 {
                        j += 1;
                    }
                    if j < limit && b[j] == ch {
                        let rel_url = &text[i + 1..j];
                        let rb = rel_url.as_bytes();
                        let path_part = match rb.iter().position(|&c| c == b'?') {
                            Some(q) => &rb[..q],
                            None => rb,
                        };
                        let has_manifest = (path_part.len() > 5
                            && path_part[path_part.len() - 5..].eq_ignore_ascii_case(b".m3u8"))
                            || (path_part.len() > 4
                                && path_part[path_part.len() - 4..].eq_ignore_ascii_case(b".mpd"));
                        if has_manifest {
                            if let Some(pb) = parsed_base {
                                if resolve_abs_into(rel_url, pb, scratch) {
                                    add_url(scratch, seen, out);
                                }
                            }
                            i = j + 1;
                            continue;
                        }
                    }
                }
                // Player JSON URL field `"file":"https://..."`
                if i + 12 < len {
                    if let Some(key_end_rel) =
                        b[i + 1..len.min(i + 16)].iter().position(|&c| c == ch)
                    {
                        let key = &b[i + 1..i + 1 + key_end_rel];
                        if PLAYER_KEYS.iter().any(|k| eq_icase(key, k)) {
                            let mut k = skip_ws(b, i + 1 + key_end_rel + 1);
                            if k < len && b[k] == b':' {
                                k = skip_ws(b, k + 1);
                                if k < len && (b[k] == b'"' || b[k] == b'\'') {
                                    let vq = b[k];
                                    let vstart = k + 1;
                                    let vlimit = len.min(vstart + 500);
                                    let mut ve = vstart;
                                    while ve < vlimit
                                        && b[ve] != vq
                                        && b[ve] > 0x20
                                        && b[ve] != b'<'
                                        && b[ve] != b'>'
                                    {
                                        ve += 1;
                                    }
                                    if ve < vlimit && b[ve] == vq && ve - vstart >= 10 {
                                        let val = &text[vstart..ve];
                                        if (starts_icase(val.as_bytes(), b"http://")
                                            || starts_icase(val.as_bytes(), b"https://"))
                                            && has_player_url_hint(val)
                                        {
                                            add_url(val, seen, out);
                                            i = ve + 1;
                                            continue;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            b'a' | b'A' if atob_count < 16 && i + 22 < len && starts_icase(&b[i..], b"atob(") => {
                let mut k = skip_ws(b, i + 5);
                if k < len && (b[k] == b'"' || b[k] == b'\'') {
                    let q = b[k];
                    k += 1;
                    let bstart = k;
                    let blimit = len.min(bstart + 802);
                    while k < blimit
                        && (b[k].is_ascii_alphanumeric()
                            || matches!(b[k], b'+' | b'/' | b'=' | b'_' | b'-'))
                    {
                        k += 1;
                    }
                    let blen = k - bstart;
                    if (16..=800).contains(&blen) && k < len && b[k] == q {
                        let after_q = skip_ws(b, k + 1);
                        if after_q < len && b[after_q] == b')' {
                            atob_count += 1;
                            if let Some(decoded) = decode_base64_utf8(&text[bstart..k]) {
                                let d = decoded.trim();
                                let db = d.as_bytes();
                                if (starts_icase(db, b"http://") || starts_icase(db, b"https://"))
                                    && db.len() <= 500
                                    && !db.iter().any(|&c| is_url_stop(c))
                                {
                                    let mut has_ext = false;
                                    for (idx, &ch) in db.iter().enumerate().skip(8) {
                                        if ch == b'.' && match_media_ext(db, idx, false).is_some() {
                                            has_ext = true;
                                            break;
                                        }
                                    }
                                    if has_ext {
                                        add_url(d, seen, out);
                                    }
                                }
                            }
                            i = after_q + 1;
                            continue;
                        }
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }

    // Nested `<iframe ... srcdoc="...">` (depth < 2, up to 3 per level) — only scanned if `<iframe` was seen
    if saw_iframe && depth < MAX_SRCDOC_DEPTH {
        let bb = bounded.as_bytes();
        let blen = bb.len();
        let mut inner_docs: Vec<String> = Vec::new();
        let mut p = 0usize;
        while p < blen && inner_docs.len() < 3 {
            let rel = match bb[p..].iter().position(|&c| c == b'<') {
                Some(r) => r,
                None => break,
            };
            let at = p + rel;
            if !starts_icase(&bb[at..], b"<iframe") || (at + 7 < blen && is_word_byte(bb[at + 7])) {
                p = at + 1;
                continue;
            }
            let mut k = at + 7;
            while k + 8 < blen && bb[k] != b'>' {
                if (bb[k] | 0x20) == b's'
                    && starts_icase(&bb[k..], b"srcdoc")
                    && (k == 0 || !is_word_byte(bb[k - 1]))
                {
                    let mut eq = skip_ws(bb, k + 6);
                    if eq < blen && bb[eq] == b'=' {
                        eq = skip_ws(bb, eq + 1);
                        if eq < blen && (bb[eq] == b'"' || bb[eq] == b'\'') {
                            let q = bb[eq];
                            let vstart = eq + 1;
                            if let Some(end_rel) = bb[vstart..blen.min(vstart + 16_001)]
                                .iter()
                                .position(|&c| c == q)
                            {
                                if (20..=16_000).contains(&end_rel) {
                                    inner_docs.push(decode_srcdoc_entities(
                                        &bounded[vstart..vstart + end_rel],
                                    ));
                                }
                                k = vstart + end_rel + 1;
                                break;
                            }
                        }
                    }
                }
                k += 1;
            }
            p = k + 1;
        }
        for doc in inner_docs {
            extract_media_recursive(&doc, _base_url, parsed_base, depth + 1, seen, out, scratch);
        }
    }
}

pub fn extract_media_urls_core(html: &str, base_url: &str) -> Vec<String> {
    if html.is_empty() {
        return Vec::new();
    }
    let parsed_base = parse_base(base_url);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut scratch = String::with_capacity(256);
    extract_media_recursive(
        html,
        base_url,
        parsed_base.as_ref(),
        0,
        &mut seen,
        &mut out,
        &mut scratch,
    );
    out
}

#[cfg(not(test))]
#[napi(js_name = "extractMediaUrlsNative")]
pub fn extract_media_urls_native(html: String, base_url: String) -> Result<Vec<String>> {
    napi_catch(|| extract_media_urls_core(&html, &base_url))
}

// ---------------------------------------------------------------------------
// 3. Zero-Dependency RFC 8259 JSON Helpers + Stremio Batch Parser (#28)
//    & Auto-Play Profile Stream Scorer/Ranker (#29)
// ---------------------------------------------------------------------------

const MAX_STREMIO_INPUT_ITEMS: usize = 5_000;
const MAX_STREAM_HEADERS: usize = 32;
const BYTES_PER_GB: f64 = 1024.0 * 1024.0 * 1024.0;

#[inline]
fn is_valid_http_url(url: &str) -> bool {
    let b = url.as_bytes();
    if b.len() <= 7 || !(starts_icase(b, b"https://") || starts_icase(b, b"http://")) {
        return false;
    }
    if b.iter().any(|&c| c <= 0x20) {
        return false;
    }
    let host_start = if (b[4] | 0x20) == b's' { 8 } else { 7 };
    host_start < b.len() && !matches!(b[host_start], b'/' | b'?' | b'#')
}

#[inline]
fn is_forbidden_addon_header(lower: &str) -> bool {
    matches!(
        lower,
        "host" | "connection" | "content-length" | "transfer-encoding" | "upgrade"
    )
}

fn parse_sanitized_headers_object(
    json: &str,
    pos: usize,
    val_scratch: &mut String,
    out: &mut Vec<(String, String)>,
) -> Option<usize> {
    let mut sub_k = String::new();
    let b = json.as_bytes();
    scan_object(json, pos, &mut sub_k, val_scratch, |raw_k, vp, vs| {
        let rk = raw_k.trim();
        let clean_key = (!rk.is_empty()
            && rk.len() <= 64
            && rk.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
        .then(|| rk.to_ascii_lowercase())
        .filter(|k| !is_forbidden_addon_header(k));
        if b[vp] == b'"' {
            let (v, after_v) = scan_str(json, vp, vs)?;
            if let Some(key) = clean_key {
                let raw_v = v.trim();
                if !raw_v.is_empty()
                    && raw_v.len() <= 4096
                    && !raw_v.bytes().any(|c| matches!(c, b'\r' | b'\n' | 0))
                {
                    if let Some(slot) = out.iter_mut().find(|(ek, _)| ek == &key) {
                        slot.1.clear();
                        slot.1.push_str(raw_v);
                    } else if out.len() < MAX_STREAM_HEADERS {
                        out.push((key, raw_v.to_string()));
                    }
                }
            }
            Some(after_v)
        } else {
            skip_value(b, vp)
        }
    })
}

fn parse_behavior_hints_headers(
    json: &str,
    pos: usize,
    val_scratch: &mut String,
    out: &mut Vec<(String, String)>,
    filename_out: &mut String,
) -> Option<usize> {
    let b = json.as_bytes();
    if pos >= b.len() || b[pos] != b'{' {
        return skip_value(b, pos);
    }
    let mut k1 = String::new();
    scan_object(json, pos, &mut k1, val_scratch, |key, vp, vs| {
        if key == "proxyHeaders" && b[vp] == b'{' {
            let mut k2 = String::new();
            scan_object(json, vp, &mut k2, vs, |pk, ppos, vs2| {
                if pk == "request" && b[ppos] == b'{' {
                    parse_sanitized_headers_object(json, ppos, vs2, out)
                } else {
                    skip_value(b, ppos)
                }
            })
        } else if key == "filename" && b[vp] == b'"' {
            take_str(json, vp, vs, |s| {
                filename_out.clear();
                let trimmed = s.trim();
                let end = floor_char_boundary(trimmed, 260);
                filename_out.push_str(&trimmed[..end]);
            })
        } else {
            skip_value(b, vp)
        }
    })
}

fn detect_debrid_in_slice(s: &str, allow_short_codes: bool) -> (bool, Option<&'static str>) {
    let b = s.as_bytes();
    let len = b.len();
    let mut found_generic = false;
    let mut i = 0usize;

    while i < len {
        let c = b[i];
        // Bracketed badges: `[RD+]`, `[RD]`, `[TB+]`, `[AD+]`, `[PM+]`, `[ED+]`, `[DL+]`, `[OC+]`
        if c == b'[' && i + 3 < len {
            let valid_close =
                b[i + 3] == b']' || (i + 4 < len && b[i + 3] == b'+' && b[i + 4] == b']');
            if valid_close {
                let prov = match [b[i + 1].to_ascii_uppercase(), b[i + 2].to_ascii_uppercase()] {
                    [b'R', b'D'] => Some("realdebrid"),
                    [b'T', b'B'] => Some("torbox"),
                    [b'A', b'D'] => Some("alldebrid"),
                    [b'P', b'M'] => Some("premiumize"),
                    [b'E', b'D'] => Some("easydebrid"),
                    [b'D', b'L'] => Some("debridlink"),
                    [b'O', b'C'] => Some("offcloud"),
                    _ => None,
                };
                if let Some(p) = prov {
                    return (true, Some(p));
                }
            }
        }
        if c == b'/' && starts_icase(&b[i..], b"/api/debrid") && word_boundary_after(b, i + 11) {
            found_generic = true;
        }
        if word_boundary_before(b, i) && c.is_ascii_alphabetic() {
            let tail = &b[i..];
            match c | 0x20 {
                b'r' => {
                    if starts_icase(tail, b"realdebrid") && word_boundary_after(b, i + 10) {
                        return (true, Some("realdebrid"));
                    }
                    if starts_icase(tail, b"real") && i + 4 < len && is_sep(b[i + 4]) {
                        let mut k = i + 5;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"debrid") && word_boundary_after(b, k + 6) {
                            return (true, Some("realdebrid"));
                        }
                    }
                    if allow_short_codes
                        && starts_icase(tail, b"rd")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("realdebrid"));
                    }
                }
                b't' => {
                    if starts_icase(tail, b"torbox") && word_boundary_after(b, i + 6) {
                        return (true, Some("torbox"));
                    }
                    if allow_short_codes
                        && starts_icase(tail, b"tb")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("torbox"));
                    }
                }
                b'a' => {
                    if starts_icase(tail, b"alldebrid") && word_boundary_after(b, i + 9) {
                        return (true, Some("alldebrid"));
                    }
                    if allow_short_codes
                        && starts_icase(tail, b"ad")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("alldebrid"));
                    }
                }
                b'p' => {
                    if starts_icase(tail, b"premiumize") && word_boundary_after(b, i + 10) {
                        return (true, Some("premiumize"));
                    }
                    if allow_short_codes
                        && starts_icase(tail, b"pm")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("premiumize"));
                    }
                }
                b'e' => {
                    if starts_icase(tail, b"easydebrid") && word_boundary_after(b, i + 10) {
                        return (true, Some("easydebrid"));
                    }
                }
                b'o' => {
                    if starts_icase(tail, b"offcloud") && word_boundary_after(b, i + 8) {
                        return (true, Some("offcloud"));
                    }
                }
                b'd' => {
                    if starts_icase(tail, b"debrid-link") && word_boundary_after(b, i + 11) {
                        return (true, Some("debridlink"));
                    }
                    if starts_icase(tail, b"debridlink") && word_boundary_after(b, i + 10) {
                        return (true, Some("debridlink"));
                    }
                    if starts_icase(tail, b"debrid") && word_boundary_after(b, i + 6) {
                        found_generic = true;
                    }
                }
                _ => {}
            }
            while i < len && is_word_byte(b[i]) {
                i += 1;
            }
            continue;
        }
        i += 1;
    }

    (found_generic, None)
}

fn detect_debrid_fields(
    name: &str,
    title: &str,
    url: &str,
    source: &str,
) -> (bool, Option<&'static str>) {
    let mut generic = false;
    for &(slice, short_ok) in &[(source, true), (name, false), (title, false), (url, false)] {
        if slice.is_empty() {
            continue;
        }
        let (is_d, prov) = detect_debrid_in_slice(slice, short_ok);
        if prov.is_some() {
            return (true, prov);
        }
        if is_d {
            generic = true;
        }
    }
    (generic, None)
}

struct ParsedSubtitle {
    url: String,
    lang: Option<String>,
}

fn parse_stream_subtitles_array(
    json: &str,
    pos: usize,
    val_scratch: &mut String,
    out: &mut Vec<ParsedSubtitle>,
) -> Option<usize> {
    let b = json.as_bytes();
    if pos >= b.len() || b[pos] != b'[' {
        return skip_value(b, pos);
    }
    let len = b.len();
    let mut i = skip_ws(b, pos + 1);
    let mut sk = String::new();
    while i < len && b[i] != b']' {
        if b[i] == b'{' {
            let mut sub_url = String::new();
            let mut sub_lang: Option<String> = None;
            let after = scan_object(json, i, &mut sk, val_scratch, |key, vp, vs| match key {
                "url" => take_str(json, vp, vs, |s| {
                    sub_url.clear();
                    sub_url.push_str(s.trim());
                }),
                "lang" => take_str(json, vp, vs, |s| {
                    let t = s.trim();
                    sub_lang = (!t.is_empty()).then(|| t.to_string());
                }),
                _ => skip_value(b, vp),
            })?;
            if out.len() < 20 && is_valid_http_url(&sub_url) {
                out.push(ParsedSubtitle {
                    url: sub_url,
                    lang: sub_lang,
                });
            }
            i = after;
        } else {
            i = skip_value(b, i)?;
        }
        i = skip_ws(b, i);
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else {
            break;
        }
    }
    if i < len && b[i] == b']' {
        Some(i + 1)
    } else {
        None
    }
}

struct ParsedBatchStream {
    orig_idx: usize,
    url: String,
    title: String,
    name: String,
    quality: &'static str,
    quality_rank: u32,
    codec: Option<String>,
    hdr: Option<String>,
    audio: Option<String>,
    channels: Option<&'static str>,
    size_bytes: Option<f64>,
    seeders: Option<u32>,
    source: Option<String>,
    language: Option<String>,
    is_debrid: bool,
    debrid_provider: Option<&'static str>,
    is_cached: bool,
    is_dolby_vision: bool,
    headers: Vec<(String, String)>,
    subtitles: Vec<ParsedSubtitle>,
    meta_score: f64,
}

/// Op #28: Single-pass Stremio stream JSON parser + `MetaAcc` extraction + URL scheme validation
/// + proxyHeaders sanitization + subtitle extraction + URL deduplication + quality/seeders sorting + top-K truncation.
pub fn parse_stremio_streams_batch_core_with_hint(
    streams_json: &str,
    addon_host: &str,
    limit: Option<u32>,
    title_hint: Option<&str>,
) -> String {
    let cap = match limit {
        Some(0) => return "[]".to_string(),
        Some(n) => (n as usize).min(200),
        None => 24,
    };
    let json = streams_json
        .strip_prefix('\u{feff}')
        .unwrap_or(streams_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_ws(b, 0);
    if i >= len {
        return "[]".to_string();
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(256);

    // Accept either a raw `[...]` array or a Stremio response object `{"streams":[...]}`
    if b[i] == b'{' {
        i = match find_array_field(json, i, "streams", &mut key_scratch) {
            Some(arr_pos) => arr_pos,
            None => return "[]".to_string(),
        };
    }

    if i >= len || b[i] != b'[' {
        return "[]".to_string();
    }

    let addon_host_trimmed = addon_host.trim();
    let allowed_trailer_mask = collect_title_allowed_mask(title_hint);
    let mut seen_urls: HashSet<String> = HashSet::with_capacity(64);
    let mut parsed: Vec<ParsedBatchStream> = Vec::with_capacity(cap.min(64));
    let mut scanned = 0usize;

    i = skip_ws(b, i + 1);
    while i < len && b[i] != b']' && scanned < MAX_STREMIO_INPUT_ITEMS {
        scanned += 1;
        if b[i] == b'{' {
            let mut url = String::new();
            let mut name = String::new();
            let mut title = String::new();
            let mut description = String::new();
            let mut filename = String::new();
            let mut headers: Vec<(String, String)> = Vec::new();
            let mut subtitles: Vec<ParsedSubtitle> = Vec::new();

            let Some(after_obj) = scan_object(
                json,
                i,
                &mut key_scratch,
                &mut val_scratch,
                |key, vp, vs| match key {
                    "url" => take_str(json, vp, vs, |s| {
                        url.clear();
                        url.push_str(s.trim());
                    }),
                    "name" => take_str(json, vp, vs, |s| {
                        name.clear();
                        name.push_str(s.trim());
                    }),
                    "title" => take_str(json, vp, vs, |s| {
                        title.clear();
                        title.push_str(s.trim());
                    }),
                    "description" => take_str(json, vp, vs, |s| {
                        description.clear();
                        description.push_str(s.trim());
                    }),
                    "behaviorHints" if b[vp] == b'{' => {
                        parse_behavior_hints_headers(json, vp, vs, &mut headers, &mut filename)
                    }
                    "subtitles" if b[vp] == b'[' => {
                        parse_stream_subtitles_array(json, vp, vs, &mut subtitles)
                    }
                    _ => skip_value(b, vp),
                },
            ) else {
                break;
            };
            i = after_obj;

            if is_valid_http_url(&url)
                && !is_trailer_or_promo_url_with_hint(&url, allowed_trailer_mask)
                && !is_trailer_or_promo_label_with_hint(&name, allowed_trailer_mask)
                && !is_trailer_or_promo_label_with_hint(&title, allowed_trailer_mask)
                && !is_trailer_or_promo_label_with_hint(&description, allowed_trailer_mask)
                && !is_trailer_or_promo_label_with_hint(&filename, allowed_trailer_mask)
                && seen_urls.insert(url.clone())
            {
                let effective_title = if !title.is_empty() {
                    title
                } else {
                    description
                };
                let mut acc = MetaAcc::new();
                acc.scan_slice(&name);
                acc.scan_slice(&effective_title);
                if !filename.is_empty() {
                    acc.scan_slice(&filename);
                }
                acc.scan_slice(&url);
                let (is_debrid, debrid_provider) =
                    detect_debrid_fields(&name, &effective_title, &url, addon_host_trimmed);
                let mut langs = Vec::with_capacity(4);
                acc.push_languages(&mut langs);
                let language = (!langs.is_empty()).then(|| langs.join(", "));
                let source = tag_name(&SOURCE_INFO, acc.source_rank)
                    .map(str::to_string)
                    .or_else(|| {
                        (!addon_host_trimmed.is_empty()).then(|| addon_host_trimmed.to_string())
                    });
                let orig_idx = parsed.len();
                parsed.push(ParsedBatchStream {
                    orig_idx,
                    url,
                    title: effective_title,
                    name,
                    quality: height_label(acc.height),
                    quality_rank: acc.height,
                    codec: tag_name(&CODEC_INFO, acc.codec_rank).map(str::to_string),
                    hdr: tag_name(&HDR_INFO, acc.hdr_rank).map(str::to_string),
                    audio: tag_name(&AUDIO_INFO, acc.audio_rank).map(str::to_string),
                    channels: match acc.channels_rank {
                        3 => Some("7.1"),
                        2 => Some("5.1"),
                        1 => Some("2.0"),
                        _ => None,
                    },
                    size_bytes: acc.size_bytes,
                    seeders: acc.seeders,
                    source,
                    language,
                    is_debrid,
                    debrid_provider,
                    is_cached: acc.cached,
                    is_dolby_vision: acc.hdr_rank == 3,
                    headers,
                    subtitles,
                    meta_score: acc.meta_score(),
                });
            }
        } else if let Some(after_v) = skip_value(b, i) {
            i = after_v;
        } else {
            break;
        }
        i = skip_ws(b, i);
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else {
            break;
        }
    }

    parsed.sort_by(|a, b| {
        b.quality_rank
            .cmp(&a.quality_rank)
            .then_with(|| b.meta_score.total_cmp(&a.meta_score))
            .then_with(|| b.seeders.unwrap_or(0).cmp(&a.seeders.unwrap_or(0)))
            .then_with(|| a.orig_idx.cmp(&b.orig_idx))
    });
    parsed.truncate(cap);

    let mut out = String::with_capacity(parsed.len().saturating_mul(256).saturating_add(4));
    out.push('[');
    for (idx, item) in parsed.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("{\"url\":");
        push_str(&mut out, &item.url);
        out.push_str(",\"title\":");
        push_str(&mut out, &item.title);
        out.push_str(",\"name\":");
        push_str(&mut out, &item.name);
        out.push_str(",\"quality\":");
        push_str(&mut out, item.quality);
        out.push_str(",\"qualityRank\":");
        push_f64(&mut out, item.quality_rank as f64);
        out.push_str(",\"codec\":");
        push_opt_str(&mut out, item.codec.as_deref());
        out.push_str(",\"hdr\":");
        push_opt_str(&mut out, item.hdr.as_deref());
        out.push_str(",\"audio\":");
        push_opt_str(&mut out, item.audio.as_deref());
        if let Some(ch) = item.channels {
            out.push_str(",\"channels\":");
            push_str(&mut out, ch);
        }
        out.push_str(",\"sizeBytes\":");
        push_opt_f64(&mut out, item.size_bytes);
        out.push_str(",\"seeders\":");
        push_opt_f64(&mut out, item.seeders.map(|s| s as f64));
        out.push_str(",\"source\":");
        push_opt_str(&mut out, item.source.as_deref());
        out.push_str(",\"language\":");
        push_opt_str(&mut out, item.language.as_deref());
        out.push_str(",\"isDebrid\":");
        push_bool(&mut out, item.is_debrid);
        out.push_str(",\"debridProvider\":");
        push_opt_str(&mut out, item.debrid_provider);
        out.push_str(",\"isCached\":");
        push_bool(&mut out, item.is_cached);
        out.push_str(",\"isDolbyVision\":");
        push_bool(&mut out, item.is_dolby_vision);
        out.push_str(",\"headers\":{");
        for (hi, (hk, hv)) in item.headers.iter().enumerate() {
            if hi > 0 {
                out.push(',');
            }
            push_str(&mut out, hk);
            out.push(':');
            push_str(&mut out, hv);
        }
        out.push('}');
        if !item.subtitles.is_empty() {
            out.push_str(",\"subtitles\":[");
            for (si, sub) in item.subtitles.iter().enumerate() {
                if si > 0 {
                    out.push(',');
                }
                out.push_str("{\"url\":");
                push_str(&mut out, &sub.url);
                out.push_str(",\"label\":");
                push_str(&mut out, sub.lang.as_deref().unwrap_or("Sub"));
                if let Some(ref lang) = sub.lang {
                    out.push_str(",\"lang\":");
                    push_str(&mut out, lang);
                }
                out.push('}');
            }
            out.push(']');
        }
        out.push('}');
    }
    out.push(']');
    out
}

#[cfg(test)]
pub fn parse_stremio_streams_batch_core(
    streams_json: &str,
    addon_host: &str,
    limit: Option<u32>,
) -> String {
    parse_stremio_streams_batch_core_with_hint(streams_json, addon_host, limit, None)
}

#[cfg(not(test))]
#[napi(js_name = "parseStremioStreamsBatchNative")]
pub fn parse_stremio_streams_batch_native(
    streams_json: String,
    addon_host: String,
    limit: Option<u32>,
    title_hint: Option<String>,
) -> Result<String> {
    napi_catch(|| {
        parse_stremio_streams_batch_core_with_hint(
            &streams_json,
            &addon_host,
            limit,
            title_hint.as_deref(),
        )
    })
}

// ---------------------------------------------------------------------------
// 4. Auto-Play Profile Stream Scorer & Ranker (`scoreRankStreamsNative`, #29)
// ---------------------------------------------------------------------------

struct ScoreProfile {
    max_resolution: u32,
    prefer_hdr: bool,
    prefer_dolby_vision: bool,
    avoid_dolby_vision: bool,
    prefer_cached: bool,
    prefer_debrid: bool,
    max_size_gb: f64,
    target_langs: Vec<String>,
    prefer_audio_codec: Option<u8>,
}

impl Default for ScoreProfile {
    fn default() -> Self {
        Self {
            max_resolution: 2160,
            prefer_hdr: true,
            prefer_dolby_vision: false,
            avoid_dolby_vision: false,
            prefer_cached: true,
            prefer_debrid: true,
            max_size_gb: 0.0,
            target_langs: Vec::new(),
            prefer_audio_codec: None,
        }
    }
}

fn fold_latin_lower(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let lc = match ch {
            'A'..='Z' => ch.to_ascii_lowercase(),
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'Á' | 'À' | 'Â' | 'Ä' | 'Ã' | 'Å' => {
                'a'
            }
            'é' | 'è' | 'ê' | 'ë' | 'É' | 'È' | 'Ê' | 'Ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' | 'Í' | 'Ì' | 'Î' | 'Ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'Ó' | 'Ò' | 'Ô' | 'Ö' | 'Õ' => 'o',
            'ú' | 'ù' | 'û' | 'ü' | 'Ú' | 'Ù' | 'Û' | 'Ü' => 'u',
            'ñ' | 'Ñ' => 'n',
            'ç' | 'Ç' => 'c',
            other => {
                for c in other.to_lowercase() {
                    out.push(c);
                }
                continue;
            }
        };
        out.push(lc);
    }
    out
}

fn map_audio_lang_token(norm: &str, allow_two_letter: bool) -> Option<&'static str> {
    match norm {
        "eng" | "english" => Some("EN"),
        "hin" | "hindi" => Some("HI"),
        "jpn" | "jap" | "japanese" => Some("JA"),
        "esp" | "spa" | "spanish" | "espanol" | "latino" | "castilian" => Some("ES"),
        "fre" | "fra" | "french" | "francais" | "vfq" | "vff" | "vfi" => Some("FR"),
        "ger" | "deu" | "german" | "deutsch" => Some("DE"),
        "kor" | "korean" => Some("KO"),
        "ara" | "arabic" => Some("AR"),
        "tam" | "tamil" => Some("TA"),
        "tel" | "telugu" => Some("TE"),
        "ita" | "italian" | "italiano" => Some("IT"),
        "por" | "portuguese" | "portugues" | "brazilian" => Some("PT"),
        "rus" | "russian" => Some("RU"),
        "zho" | "chinese" | "mandarin" | "cantonese" => Some("ZH"),
        "pol" | "polish" => Some("PL"),
        "tur" | "turkish" => Some("TR"),
        "nld" | "dut" | "dutch" => Some("NL"),
        "malayalam" => Some("ML"),
        "bengali" | "bangla" => Some("BN"),
        "dual" => Some("DUAL"),
        "multi" => Some("MULTI"),
        "en" if allow_two_letter => Some("EN"),
        "hi" if allow_two_letter => Some("HI"),
        "ja" if allow_two_letter => Some("JA"),
        "es" if allow_two_letter => Some("ES"),
        "fr" if allow_two_letter => Some("FR"),
        "de" if allow_two_letter => Some("DE"),
        "ko" if allow_two_letter => Some("KO"),
        "ar" if allow_two_letter => Some("AR"),
        "ta" if allow_two_letter => Some("TA"),
        "te" if allow_two_letter => Some("TE"),
        "it" if allow_two_letter => Some("IT"),
        "pt" if allow_two_letter => Some("PT"),
        "ru" if allow_two_letter => Some("RU"),
        "zh" if allow_two_letter => Some("ZH"),
        "pl" if allow_two_letter => Some("PL"),
        "tr" if allow_two_letter => Some("TR"),
        "nl" if allow_two_letter => Some("NL"),
        "ml" if allow_two_letter => Some("ML"),
        "bn" if allow_two_letter => Some("BN"),
        _ => None,
    }
}

fn normalize_lang_code(raw: &str) -> Option<String> {
    let norm = fold_latin_lower(raw.trim());
    if norm.is_empty() || matches!(norm.as_str(), "auto" | "any" | "all") {
        return None;
    }
    if let Some(code) = map_audio_lang_token(&norm, true) {
        Some(code.to_string())
    } else {
        Some(norm.to_ascii_uppercase())
    }
}

fn parse_audio_codec_rank(raw: &str) -> Option<u8> {
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "atmos" | "dolby atmos" => Some(7),
        "truehd" => Some(6),
        "dts-hd" | "dtshd" | "dts-x" | "dtsx" => Some(5),
        "dts" => Some(4),
        "eac3" | "e-ac-3" | "e-ac3" | "dd+" | "ddp" => Some(3),
        "ac3" | "ac-3" | "dd5.1" => Some(2),
        "aac" => Some(1),
        _ => None,
    }
}

fn parse_hdr_rank(raw: &str) -> Option<u8> {
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "dv" | "dovi" | "dolby vision" | "dolbyvision" => Some(3),
        "hdr10+" | "hdr10plus" => Some(2),
        "hdr" | "hdr10" => Some(1),
        "" | "sdr" | "none" => Some(0),
        _ => None,
    }
}

fn parse_codec_rank(raw: &str) -> Option<u8> {
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "hevc" | "h265" | "h.265" | "x265" => Some(3),
        "av1" => Some(2),
        "avc" | "h264" | "h.264" | "x264" => Some(1),
        _ => None,
    }
}

fn parse_source_rank(raw: &str) -> Option<u8> {
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "remux" => Some(5),
        "bluray" | "blu-ray" | "bdrip" | "brrip" => Some(4),
        "web-dl" | "webdl" => Some(3),
        "webrip" => Some(2),
        "hdtv" => Some(1),
        _ => None,
    }
}

#[inline]
fn detect_dims_height(s: &str) -> u32 {
    if s.contains("3840x2160") {
        2160
    } else if s.contains("2560x1440") {
        1440
    } else if s.contains("1920x1080") {
        1080
    } else if s.contains("1280x720") {
        720
    } else {
        0
    }
}

fn parse_height_str(raw: &str) -> u32 {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return 0;
    }
    // Check bare numeric height like "1080", "1080p", "2160", "2160p"
    let stripped = trimmed
        .strip_suffix('p')
        .or_else(|| trimmed.strip_suffix('P'))
        .unwrap_or(trimmed);
    if (3..=4).contains(&stripped.len()) && stripped.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(h) = stripped.parse::<u32>() {
            if h > 0 {
                return h;
            }
        }
    }
    let mut acc = MetaAcc::new();
    acc.scan_slice(trimmed);
    if acc.height > 0 {
        acc.height
    } else {
        detect_dims_height(trimmed)
    }
}

fn parse_score_profile(profile_json: &str) -> ScoreProfile {
    let mut prof = ScoreProfile::default();
    let json = profile_json
        .strip_prefix('\u{feff}')
        .unwrap_or(profile_json);
    let b = json.as_bytes();
    let i = skip_ws(b, 0);
    if i >= b.len() || b[i] != b'{' {
        return prof;
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(64);
    let mut explicit_prefer_debrid = false;
    let mut prefer_cached_debrid_opt: Option<bool> = None;

    let _ = scan_object(
        json,
        i,
        &mut key_scratch,
        &mut val_scratch,
        |key, vp, vs| match key {
            "maxResolution" | "maxQuality" => {
                if b[vp] == b'"' {
                    scan_str(json, vp, vs).map(|(v, av)| {
                        let h = parse_height_str(v);
                        if h > 0 {
                            prof.max_resolution = h;
                        }
                        av
                    })
                } else if let Some((v, av)) = scan_number(json, vp) {
                    if v > 0.0 {
                        prof.max_resolution = v.round() as u32;
                    }
                    Some(av)
                } else {
                    skip_value(b, vp)
                }
            }
            "preferHdr" => take_bool(b, vp, |v| prof.prefer_hdr = v),
            "preferDolbyVision" => take_bool(b, vp, |v| prof.prefer_dolby_vision = v),
            "avoidDolbyVision" => take_bool(b, vp, |v| prof.avoid_dolby_vision = v),
            "preferCached" => take_bool(b, vp, |v| prof.prefer_cached = v),
            "preferCachedDebrid" => take_bool(b, vp, |v| {
                prof.prefer_cached = v;
                prefer_cached_debrid_opt = Some(v);
            }),
            "preferDebrid" => take_bool(b, vp, |v| {
                prof.prefer_debrid = v;
                explicit_prefer_debrid = true;
            }),
            "maxSizeGb" => take_num(json, vp, |v| {
                if v > 0.0 {
                    prof.max_size_gb = v;
                }
            }),
            "preferredAudio" | "preferAudio" => take_str(json, vp, vs, |s| {
                let raw = s.trim();
                if let Some(ar) = parse_audio_codec_rank(raw) {
                    prof.prefer_audio_codec = Some(ar);
                } else if let Some(code) = normalize_lang_code(raw) {
                    if !prof.target_langs.contains(&code) {
                        prof.target_langs.push(code);
                    }
                }
            }),
            "preferredLanguages" if b[vp] == b'[' => {
                let mut raw_langs = Vec::new();
                let av = scan_string_array(json, vp, vs, &mut raw_langs)?;
                for rl in raw_langs {
                    if let Some(code) = normalize_lang_code(&rl) {
                        if !prof.target_langs.contains(&code) {
                            prof.target_langs.push(code);
                        }
                    }
                }
                Some(av)
            }
            _ => skip_value(b, vp),
        },
    );

    if !explicit_prefer_debrid {
        if let Some(v) = prefer_cached_debrid_opt {
            prof.prefer_debrid = v;
        }
    }
    prof
}

#[derive(Default)]
struct CandidateInput<'a> {
    url: Cow<'a, str>,
    label: Cow<'a, str>,
    name: Cow<'a, str>,
    title: Cow<'a, str>,
    quality: Cow<'a, str>,
    quality_height: Option<u32>,
    source: Cow<'a, str>,
    provider: Cow<'a, str>,
    hdr: Option<u8>,
    codec: Option<u8>,
    audio: Option<u8>,
    source_tag: Option<u8>,
    cached: Option<bool>,
    is_debrid: Option<bool>,
    is_dolby_vision: Option<bool>,
    size_bytes: Option<f64>,
    size_label: Cow<'a, str>,
    seeders: Option<u32>,
    probe_ms: Option<f64>,
    languages: Vec<String>,
    has_explicit_meta: bool,
}

impl<'a> CandidateInput<'a> {
    fn reset(&mut self) {
        self.url = Cow::Borrowed("");
        self.label = Cow::Borrowed("");
        self.name = Cow::Borrowed("");
        self.title = Cow::Borrowed("");
        self.quality = Cow::Borrowed("");
        self.quality_height = None;
        self.source = Cow::Borrowed("");
        self.provider = Cow::Borrowed("");
        self.hdr = None;
        self.codec = None;
        self.audio = None;
        self.source_tag = None;
        self.cached = None;
        self.is_debrid = None;
        self.is_dolby_vision = None;
        self.size_bytes = None;
        self.size_label = Cow::Borrowed("");
        self.seeders = None;
        self.probe_ms = None;
        self.languages.clear();
        self.has_explicit_meta = false;
    }

    fn parse_shared_meta_field(
        &mut self,
        json: &'a str,
        key: &str,
        vp: usize,
        vs: &mut String,
    ) -> Option<Option<usize>> {
        let b = json.as_bytes();
        match key {
            "hdr" if b[vp] == b'"' => Some(scan_str(json, vp, vs).map(|(v, av)| {
                if let Some(r) = parse_hdr_rank(v) {
                    self.hdr = Some(r);
                }
                av
            })),
            "codec" if b[vp] == b'"' => Some(scan_str(json, vp, vs).map(|(v, av)| {
                if let Some(r) = parse_codec_rank(v) {
                    self.codec = Some(r);
                }
                av
            })),
            "audio" if b[vp] == b'"' => Some(scan_str(json, vp, vs).map(|(v, av)| {
                if let Some(r) = parse_audio_codec_rank(v) {
                    self.audio = Some(r);
                }
                av
            })),
            "cached" => Some(take_bool(b, vp, |v| self.cached = Some(v))),
            "sizeBytes" => Some(take_num(json, vp, |v| {
                if v > 0.0 {
                    self.size_bytes = Some(v);
                }
            })),
            "sizeLabel" => Some(take_str_cow(json, vp, vs, |s| self.size_label = s)),
            "languages" if b[vp] == b'[' => {
                Some(scan_string_array(json, vp, vs, &mut self.languages))
            }
            _ => None,
        }
    }
}

fn parse_candidate_meta_obj<'a>(
    json: &'a str,
    pos: usize,
    sub_k: &mut String,
    val_scratch: &mut String,
    cand: &mut CandidateInput<'a>,
) -> Option<usize> {
    let b = json.as_bytes();
    if pos >= b.len() || b[pos] != b'{' {
        return skip_value(b, pos);
    }
    sub_k.clear();
    scan_object(json, pos, sub_k, val_scratch, |key, vp, vs| {
        if let Some(res) = cand.parse_shared_meta_field(json, key, vp, vs) {
            return res;
        }
        if key == "source" && b[vp] == b'"' {
            return scan_str(json, vp, vs).map(|(v, av)| {
                if let Some(r) = parse_source_rank(v) {
                    cand.source_tag = Some(r);
                }
                av
            });
        }
        skip_value(b, vp)
    })
}

#[inline]
fn record_lang_match(
    code: &str,
    target_langs: &[String],
    direct_hit: &mut bool,
    has_dual_multi: &mut bool,
) -> bool {
    if target_langs.iter().any(|tl| tl == code) {
        *direct_hit = true;
        return true;
    }
    if code == "DUAL" || code == "MULTI" {
        *has_dual_multi = true;
    }
    false
}

#[inline]
fn fold_latin_to_ascii(ch: char) -> Option<u8> {
    match ch {
        'a'..='z' => Some(ch as u8),
        'A'..='Z' => Some((ch as u8).to_ascii_lowercase()),
        '0'..='9' => Some(ch as u8),
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'Á' | 'À' | 'Â' | 'Ä' | 'Ã' | 'Å' => {
            Some(b'a')
        }
        'é' | 'è' | 'ê' | 'ë' | 'É' | 'È' | 'Ê' | 'Ë' => Some(b'e'),
        'í' | 'ì' | 'î' | 'ï' | 'Í' | 'Ì' | 'Î' | 'Ï' => Some(b'i'),
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'Ó' | 'Ò' | 'Ô' | 'Ö' | 'Õ' => Some(b'o'),
        'ú' | 'ù' | 'û' | 'ü' | 'Ú' | 'Ù' | 'Û' | 'Ü' => Some(b'u'),
        'ñ' | 'Ñ' => Some(b'n'),
        'ç' | 'Ç' => Some(b'c'),
        _ => None,
    }
}

fn match_candidate_langs(
    explicit_langs: &[String],
    parsed_lang_mask: u16,
    text_sources: &[&str],
    target_langs: &[String],
) -> (bool, bool) {
    let mut direct_hit = false;
    let mut has_dual_multi = false;

    if !explicit_langs.is_empty() {
        for raw in explicit_langs {
            for part in raw.split([',', ';', '/']) {
                let tr = part.trim();
                if tr.is_empty() {
                    continue;
                }
                if tr.is_ascii() {
                    let tb = tr.as_bytes();
                    if tb.len() <= 32 {
                        let mut lower = [0u8; 32];
                        for (k, &by) in tb.iter().enumerate() {
                            lower[k] = by.to_ascii_lowercase();
                        }
                        if let Ok(low_str) = std::str::from_utf8(&lower[..tb.len()]) {
                            if matches!(low_str, "auto" | "any" | "all") {
                                continue;
                            }
                            if let Some(code) = map_audio_lang_token(low_str, true) {
                                if record_lang_match(
                                    code,
                                    target_langs,
                                    &mut direct_hit,
                                    &mut has_dual_multi,
                                ) {
                                    return (true, true);
                                }
                                continue;
                            }
                            for by in &mut lower[..tb.len()] {
                                *by = by.to_ascii_uppercase();
                            }
                            if let Ok(up_str) = std::str::from_utf8(&lower[..tb.len()]) {
                                if record_lang_match(
                                    up_str,
                                    target_langs,
                                    &mut direct_hit,
                                    &mut has_dual_multi,
                                ) {
                                    return (true, true);
                                }
                            }
                        }
                        continue;
                    }
                }
                if let Some(code) = normalize_lang_code(tr) {
                    if record_lang_match(&code, target_langs, &mut direct_hit, &mut has_dual_multi)
                    {
                        return (true, true);
                    }
                }
            }
        }
    } else if parsed_lang_mask != 0 {
        let mut count = 0usize;
        for (bit, &code) in LANG_CODES.iter().enumerate() {
            if (parsed_lang_mask & (1u16 << bit)) != 0 {
                if record_lang_match(code, target_langs, &mut direct_hit, &mut has_dual_multi) {
                    return (true, true);
                }
                count += 1;
                if count >= 4 {
                    break;
                }
            }
        }
    }

    for &txt in text_sources {
        if txt.is_empty() {
            continue;
        }
        let tb = txt.as_bytes();
        let tlen = tb.len();
        let mut buf = [0u8; 32];
        let mut blen = 0usize;
        let mut overflow = false;
        let mut idx = 0usize;
        while idx < tlen {
            let by = tb[idx];
            let folded = if by < 0x80 {
                idx += 1;
                if by.is_ascii_alphanumeric() {
                    Some(by.to_ascii_lowercase())
                } else {
                    None
                }
            } else if let Some(ch) = txt[idx..].chars().next() {
                idx += ch.len_utf8();
                fold_latin_to_ascii(ch)
            } else {
                idx = tlen;
                None
            };
            if let Some(ab) = folded {
                if blen < buf.len() {
                    buf[blen] = ab;
                    blen += 1;
                } else {
                    overflow = true;
                }
            } else if blen > 0 {
                if !overflow {
                    if let Ok(tok) = std::str::from_utf8(&buf[..blen]) {
                        if let Some(code) = map_audio_lang_token(tok, false) {
                            if record_lang_match(
                                code,
                                target_langs,
                                &mut direct_hit,
                                &mut has_dual_multi,
                            ) {
                                return (true, true);
                            }
                        }
                    }
                }
                blen = 0;
                overflow = false;
            }
        }
        if blen > 0 && !overflow {
            if let Ok(tok) = std::str::from_utf8(&buf[..blen]) {
                if let Some(code) = map_audio_lang_token(tok, false) {
                    if record_lang_match(code, target_langs, &mut direct_hit, &mut has_dual_multi) {
                        return (true, true);
                    }
                }
            }
        }
    }

    (direct_hit, has_dual_multi)
}

struct RankedStream {
    index: usize,
    score: f64,
    disqualified: bool,
    reasons: [&'static str; 16],
    reasons_len: u8,
}

#[inline]
fn push_reason(reasons: &mut [&'static str; 16], len: &mut u8, r: &'static str) {
    let idx = *len as usize;
    if idx < reasons.len() {
        reasons[idx] = r;
        *len += 1;
    }
}

fn score_single_candidate(
    idx: usize,
    cand: &CandidateInput<'_>,
    profile: &ScoreProfile,
) -> RankedStream {
    let explicit_height: Option<u32> = cand.quality_height.or_else(|| {
        let from_q = parse_height_str(&cand.quality);
        (from_q > 0).then_some(from_q)
    });

    // Combine slices cleanly using MetaAcc (mirrors `scoreStreamForProfile` in @easyplay/core:
    // skip text metadata parsing when an explicit `meta` object and height are already supplied).
    let parsed_acc: Option<(MetaAcc, u32)> = if !cand.has_explicit_meta || explicit_height.is_none()
    {
        let mut acc = MetaAcc::new();
        for s in [
            cand.label.as_ref(),
            cand.name.as_ref(),
            cand.title.as_ref(),
            cand.quality.as_ref(),
            cand.source.as_ref(),
            cand.provider.as_ref(),
            cand.url.as_ref(),
        ] {
            if !s.is_empty() {
                acc.scan_slice(s);
            }
        }
        // Check WxH dimensions (e.g. 3840x2160, 1920x1080) & underscore-separated tags
        let mut eh = 0u32;
        for s in [
            cand.label.as_ref(),
            cand.name.as_ref(),
            cand.title.as_ref(),
            cand.quality.as_ref(),
            cand.url.as_ref(),
        ] {
            eh = eh.max(detect_dims_height(s));
            if s.contains('_') {
                let replaced = s.replace('_', " ");
                acc.scan_slice(&replaced);
            }
        }
        Some((acc, eh))
    } else {
        None
    };

    let height: u32 =
        explicit_height.unwrap_or_else(|| parsed_acc.map_or(0, |(acc, eh)| acc.height.max(eh)));

    let (hdr_rank, codec_rank, audio_rank, source_rank, cached, mut size_bytes) =
        if cand.has_explicit_meta {
            let hdr = if cand.is_dolby_vision == Some(true) {
                3
            } else {
                cand.hdr.unwrap_or(0)
            };
            (
                hdr,
                cand.codec.unwrap_or(0),
                cand.audio.unwrap_or(0),
                cand.source_tag.unwrap_or(0),
                cand.cached.unwrap_or(false),
                cand.size_bytes,
            )
        } else {
            let pm = parsed_acc.as_ref().map(|(acc, _)| acc);
            let hdr = if cand.is_dolby_vision == Some(true) {
                3
            } else {
                cand.hdr.unwrap_or_else(|| pm.map_or(0, |a| a.hdr_rank))
            };
            let codec = cand.codec.unwrap_or_else(|| pm.map_or(0, |a| a.codec_rank));
            let audio = cand.audio.unwrap_or_else(|| pm.map_or(0, |a| a.audio_rank));
            let source = cand
                .source_tag
                .or_else(|| parse_source_rank(&cand.source))
                .unwrap_or_else(|| pm.map_or(0, |a| a.source_rank));
            let is_cached = cand.cached.unwrap_or_else(|| pm.is_some_and(|a| a.cached));
            let sb = cand.size_bytes.or_else(|| pm.and_then(|a| a.size_bytes));
            (hdr, codec, audio, source, is_cached, sb)
        };

    if size_bytes.is_none() && !cand.size_label.is_empty() {
        let mut sz_acc = MetaAcc::new();
        sz_acc.scan_slice(&cand.size_label);
        size_bytes = sz_acc.size_bytes;
    }

    let is_debrid = cand.is_debrid.unwrap_or_else(|| {
        let (d1, _) = detect_debrid_fields(&cand.name, &cand.title, &cand.url, &cand.source);
        if d1 {
            return true;
        }
        let (d2, _) = detect_debrid_fields(&cand.label, "", "", &cand.provider);
        d2
    });

    let mut reasons = [""; 16];
    let mut reasons_len = 0u8;
    let mut disqualified = false;

    let (mut score, res_reason) = height_base_score(height);
    if let Some(rr) = res_reason {
        push_reason(&mut reasons, &mut reasons_len, rr);
    }

    if profile.max_resolution > 0 && height > profile.max_resolution {
        score -= 450.0 + ((height - profile.max_resolution) as f64 * 0.2).round();
        disqualified = true;
        push_reason(&mut reasons, &mut reasons_len, "exceeds_max_resolution");
    }

    if profile.avoid_dolby_vision {
        if hdr_rank == 3 {
            score -= 600.0;
            disqualified = true;
            push_reason(&mut reasons, &mut reasons_len, "avoid_dolby_vision");
        } else if hdr_rank == 2 {
            score += if profile.prefer_hdr { 120.0 } else { 40.0 };
            push_reason(&mut reasons, &mut reasons_len, "hdr:HDR10+");
        } else if hdr_rank == 1 {
            score += if profile.prefer_hdr { 100.0 } else { 40.0 };
            push_reason(&mut reasons, &mut reasons_len, "hdr:HDR");
        } else {
            score += if profile.prefer_hdr { 60.0 } else { 80.0 };
        }
    } else if profile.prefer_hdr || profile.prefer_dolby_vision {
        if hdr_rank == 3 {
            score += if profile.prefer_dolby_vision {
                100.0
            } else {
                70.0
            };
            push_reason(&mut reasons, &mut reasons_len, "hdr:DV");
        } else if hdr_rank == 2 && profile.prefer_hdr {
            score += 60.0;
            push_reason(&mut reasons, &mut reasons_len, "hdr:HDR10+");
        } else if hdr_rank == 1 && profile.prefer_hdr {
            score += 50.0;
            push_reason(&mut reasons, &mut reasons_len, "hdr:HDR");
        }
    } else {
        score += if hdr_rank > 0 { -25.0 } else { 25.0 };
    }

    if profile.prefer_cached && cached {
        score += 220.0;
        push_reason(&mut reasons, &mut reasons_len, "cached");
    }

    if profile.prefer_debrid && is_debrid {
        score += 180.0;
        push_reason(&mut reasons, &mut reasons_len, "debrid");
    }

    if profile.max_size_gb > 0.0 {
        if let Some(sb) = size_bytes {
            if sb.is_finite() && sb > 0.0 {
                let size_gb = sb / BYTES_PER_GB;
                if size_gb > profile.max_size_gb {
                    let excess_ratio = (size_gb - profile.max_size_gb) / profile.max_size_gb;
                    score -= 350.0 + (excess_ratio * 150.0).round().min(350.0);
                    disqualified = true;
                    push_reason(&mut reasons, &mut reasons_len, "exceeds_max_size");
                }
            }
        }
    }

    if !profile.target_langs.is_empty() {
        let parsed_mask = if !cand.has_explicit_meta && cand.languages.is_empty() {
            parsed_acc.as_ref().map_or(0, |(acc, _)| acc.lang_mask)
        } else {
            0
        };
        let (direct_hit, has_dual_multi) = match_candidate_langs(
            &cand.languages,
            parsed_mask,
            &[&cand.label, &cand.name, &cand.title],
            &profile.target_langs,
        );
        if direct_hit {
            score += 160.0;
            push_reason(&mut reasons, &mut reasons_len, "preferred_language");
        } else if has_dual_multi {
            let wants_dual_multi = profile
                .target_langs
                .iter()
                .any(|tl| tl.as_str() == "DUAL" || tl.as_str() == "MULTI");
            if !wants_dual_multi {
                score += 35.0;
                push_reason(&mut reasons, &mut reasons_len, "multi_audio");
            }
        }
    }

    if let Some(info) = SOURCE_INFO
        .get(source_rank as usize)
        .filter(|t| !t.reason.is_empty())
    {
        push_reason(&mut reasons, &mut reasons_len, info.reason);
        score += info.rank_score;
    }
    if let Some(info) = AUDIO_INFO
        .get(audio_rank as usize)
        .filter(|t| !t.reason.is_empty())
    {
        push_reason(&mut reasons, &mut reasons_len, info.reason);
        score += info.rank_score;
    }

    if let Some(pref_aud) = profile.prefer_audio_codec {
        if audio_rank == pref_aud && pref_aud > 0 {
            score += 30.0;
            push_reason(&mut reasons, &mut reasons_len, "preferred_audio");
        }
    }

    if let Some(info) = CODEC_INFO
        .get(codec_rank as usize)
        .filter(|t| !t.reason.is_empty())
    {
        push_reason(&mut reasons, &mut reasons_len, info.reason);
        score += info.rank_score;
    }

    if let Some(s) = cand.seeders {
        if s > 0 {
            score += (s.min(200) as f64) * 0.25;
        }
    }

    if let Some(ms) = cand.probe_ms {
        if ms.is_finite() && ms > 0.0 {
            score += ((2000.0 - ms.clamp(0.0, 2000.0)) / 40.0).round();
            if ms <= 400.0 {
                push_reason(&mut reasons, &mut reasons_len, "fast_probe");
            }
        }
    }

    RankedStream {
        index: idx,
        score,
        disqualified,
        reasons,
        reasons_len,
    }
}

#[inline]
fn push_i64(out: &mut String, n: i64) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 24];
    let mut pos = buf.len();
    let neg = n < 0;
    let mut v = n.unsigned_abs();
    while v > 0 {
        pos -= 1;
        buf[pos] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    if neg {
        pos -= 1;
        buf[pos] = b'-';
    }
    if let Ok(s) = std::str::from_utf8(&buf[pos..]) {
        out.push_str(s);
    }
}

/// Op #29: Scores & ranks candidate streams in Rust matching `@easyplay/core` `scoreStreamForProfile`
/// semantics, returning JSON array `[{"index", "score", "disqualified", "reasons"}]` sorted by
/// `score DESC, index ASC` (matching JS `racer.ts`), with `disqualified` computed and returned.
pub fn score_rank_streams_core(candidates_json: &str, profile_json: &str) -> String {
    let profile = parse_score_profile(profile_json);
    let json = candidates_json
        .strip_prefix('\u{feff}')
        .unwrap_or(candidates_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_ws(b, 0);
    if i >= len || b[i] != b'[' {
        return "[]".to_string();
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(256);
    let mut sub_k = String::with_capacity(32);
    let mut cand = CandidateInput::<'_>::default();
    let mut ranked: Vec<RankedStream> = Vec::with_capacity((len / 128).clamp(32, 1024));

    i = skip_ws(b, i + 1);
    let mut idx = 0usize;
    while i < len && b[i] != b']' && idx < MAX_STREMIO_INPUT_ITEMS {
        if b[i] == b'{' {
            cand.reset();
            let Some(after_obj) = scan_object(
                json,
                i,
                &mut key_scratch,
                &mut val_scratch,
                |key, vp, vs| {
                    if let Some(res) = cand.parse_shared_meta_field(json, key, vp, vs) {
                        return res;
                    }
                    match key {
                        "url" => take_str_cow(json, vp, vs, |s| cand.url = s),
                        "label" => take_str_cow(json, vp, vs, |s| cand.label = s),
                        "name" => take_str_cow(json, vp, vs, |s| cand.name = s),
                        "title" => take_str_cow(json, vp, vs, |s| cand.title = s),
                        "quality" => {
                            if b[vp] == b'"' {
                                take_str_cow(json, vp, vs, |s| cand.quality = s)
                            } else {
                                take_num(json, vp, |v| {
                                    if v > 0.0 {
                                        cand.quality_height = Some(v.round() as u32);
                                    }
                                })
                            }
                        }
                        "qualityHeight" | "qualityRank" => take_num(json, vp, |v| {
                            if v > 0.0 {
                                cand.quality_height = Some(v.round() as u32);
                            }
                        }),
                        "source" => take_str_cow(json, vp, vs, |s| cand.source = s),
                        "provider" | "debridProvider" => {
                            take_str_cow(json, vp, vs, |s| cand.provider = s)
                        }
                        "seeders" => take_num(json, vp, |v| {
                            if v >= 0.0 {
                                cand.seeders = Some(v.round().min(u32::MAX as f64) as u32);
                            }
                        }),
                        "probeMs" => take_num(json, vp, |v| cand.probe_ms = Some(v)),
                        "isDebrid" => take_bool(b, vp, |v| cand.is_debrid = Some(v)),
                        "isCached" => take_bool(b, vp, |v| cand.cached = Some(v)),
                        "isDolbyVision" => take_bool(b, vp, |v| cand.is_dolby_vision = Some(v)),
                        "language" => take_str(json, vp, vs, |s| {
                            let t = s.trim();
                            if !t.is_empty() {
                                cand.languages.push(t.to_string());
                            }
                        }),
                        "meta" if b[vp] == b'{' => {
                            cand.has_explicit_meta = true;
                            parse_candidate_meta_obj(json, vp, &mut sub_k, vs, &mut cand)
                        }
                        _ => skip_value(b, vp),
                    }
                },
            ) else {
                break;
            };
            ranked.push(score_single_candidate(idx, &cand, &profile));
            idx += 1;
            i = after_obj;
        } else if let Some(after_v) = skip_value(b, i) {
            let mut reasons = [""; 16];
            reasons[0] = "invalid_candidate";
            ranked.push(RankedStream {
                index: idx,
                score: -10_000.0,
                disqualified: true,
                reasons,
                reasons_len: 1,
            });
            idx += 1;
            i = after_v;
        } else {
            break;
        }
        i = skip_ws(b, i);
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else {
            break;
        }
    }

    ranked.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.index.cmp(&b.index))
    });

    let mut out = String::with_capacity(ranked.len().saturating_mul(160).saturating_add(4));
    out.push('[');
    for (pos_i, item) in ranked.iter().enumerate() {
        if pos_i > 0 {
            out.push(',');
        }
        out.push_str("{\"index\":");
        push_i64(&mut out, item.index as i64);
        out.push_str(",\"score\":");
        if item.score.is_finite()
            && item.score.fract() == 0.0
            && item.score.abs() < 9_007_199_254_740_992.0
        {
            push_i64(&mut out, item.score as i64);
        } else {
            push_f64(&mut out, item.score);
        }
        out.push_str(",\"disqualified\":");
        push_bool(&mut out, item.disqualified);
        out.push_str(",\"reasons\":[");
        for (ri, &r) in item.reasons[..item.reasons_len as usize].iter().enumerate() {
            if ri > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(r);
            out.push('"');
        }
        out.push_str("]}");
    }
    out.push(']');
    out
}

#[cfg(not(test))]
#[napi(js_name = "scoreRankStreamsNative")]
pub fn score_rank_streams_native(candidates_json: String, profile_json: String) -> Result<String> {
    napi_catch(|| score_rank_streams_core(&candidates_json, &profile_json))
}

// ---------------------------------------------------------------------------
// 5. Debrid Cloud Batch Matcher (`matchDebridCloudBatchNative`, #34)
// ---------------------------------------------------------------------------

#[inline]
fn fold_latin_base_nfd(c: char) -> Option<char> {
    if ('\u{0300}'..='\u{036f}').contains(&c) {
        return None;
    }
    let out = match c {
        'À'..='Å'
        | 'à'..='å'
        | 'Ā'..='ą'
        | 'Ǎ'
        | 'ǎ'
        | 'Ǟ'..='ǡ'
        | 'Ǻ'
        | 'ǻ'
        | 'Ȁ'..='ȃ'
        | 'Ȧ'
        | 'ȧ'
        | 'Ạ'..='Ậ'
        | 'ạ'..='ậ' => 'a',
        'Ç' | 'ç' | 'Ć'..='č' => 'c',
        'Ď' | 'ď' | 'Ḋ'..='ḓ' => 'd',
        'È'..='Ë' | 'è'..='ë' | 'Ē'..='ě' | 'Ȅ'..='ȇ' | 'Ȩ' | 'ȩ' | 'Ẹ'..='Ệ' | 'ẹ'..='ệ' => {
            'e'
        }
        'Ĝ'..='ģ' | 'Ǧ' | 'ǧ' | 'Ǵ' | 'ǵ' => 'g',
        'Ĥ' | 'ĥ' | 'Ȟ' | 'ȟ' | 'Ḣ'..='ḫ' => 'h',
        'Ì'..='Ï' | 'ì'..='ï' | 'Ĩ'..='İ' | 'Ǐ' | 'ǐ' | 'Ȉ'..='ȋ' | 'Ỉ'..='ị' => 'i',
        'Ĵ' | 'ĵ' | 'ǰ' => 'j',
        'Ķ' | 'ķ' | 'Ǩ' | 'ǩ' => 'k',
        'Ĺ'..='ľ' | 'Ḷ'..='ḽ' => 'l',
        'Ñ' | 'ñ' | 'Ń'..='ň' | 'Ǹ' | 'ǹ' | 'Ṅ'..='ṋ' => 'n',
        'Ò'..='Ö'
        | 'ò'..='ö'
        | 'Ō'..='ő'
        | 'Ơ'
        | 'ơ'
        | 'Ǒ'
        | 'ǒ'
        | 'Ǫ'..='ǭ'
        | 'Ȍ'..='ȏ'
        | 'Ȫ'..='ȱ'
        | 'Ọ'..='Ợ'
        | 'ọ'..='ợ' => 'o',
        'Ŕ'..='ř' | 'Ȑ'..='ȓ' => 'r',
        'Ś'..='š' | 'Ș' | 'ș' | 'Ṡ'..='ṩ' => 's',
        'Ţ'..='ť' | 'Ț' | 'ț' | 'Ṫ'..='ṱ' => 't',
        'Ù'..='Ü'
        | 'ù'..='ü'
        | 'Ũ'..='ų'
        | 'Ư'
        | 'ư'
        | 'Ǔ'..='ǜ'
        | 'Ȕ'..='ȗ'
        | 'Ụ'..='Ự'
        | 'ụ'..='ự' => 'u',
        'Ŵ' | 'ŵ' => 'w',
        'Ý' | 'ý' | 'ÿ' | 'Ŷ'..='Ÿ' | 'Ȳ' | 'ȳ' | 'Ỳ'..='Ỹ' | 'ỳ'..='ỹ' => 'y',
        'Ź'..='ž' => 'z',
        _ => return Some(c),
    };
    Some(out)
}

fn strip_diacritics_lower_into(text: &str, out: &mut String) {
    out.clear();
    if text.is_ascii() {
        out.extend(text.bytes().map(|b| b.to_ascii_lowercase() as char));
        return;
    }
    out.reserve(text.len());
    for ch in text.chars() {
        if ch.is_ascii() {
            out.push(ch.to_ascii_lowercase());
            continue;
        }
        if ('\u{0300}'..='\u{036f}').contains(&ch) {
            continue;
        }
        if let Some(mapped) = fold_latin_base_nfd(ch) {
            if mapped != ch {
                out.push(mapped);
            } else {
                for lc in ch.to_lowercase() {
                    out.push(lc);
                }
            }
        }
    }
}

#[inline]
fn tokenize_alnum_spans(norm: &str, out: &mut Vec<(usize, usize)>) {
    out.clear();
    let b = norm.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    while i < len {
        while i < len && !(b[i].is_ascii_lowercase() || b[i].is_ascii_digit()) {
            i += 1;
        }
        let start = i;
        while i < len && (b[i].is_ascii_lowercase() || b[i].is_ascii_digit()) {
            i += 1;
        }
        if i > start {
            out.push((start, i));
        }
    }
}

#[inline]
fn parse_digits_u32(b: &[u8], pos: usize, min_d: usize, max_d: usize) -> Option<(u32, usize)> {
    let mut end = pos;
    let lim = b.len().min(pos + max_d);
    let mut val = 0u32;
    while end < lim && b[end].is_ascii_digit() {
        val = val
            .saturating_mul(10)
            .saturating_add((b[end] - b'0') as u32);
        end += 1;
    }
    (end - pos >= min_d).then_some((val, end))
}

#[inline(always)]
fn is_cloud_ep_word(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

#[inline]
fn skip_ascii_ws(b: &[u8], mut p: usize) -> usize {
    while p < b.len() && b[p].is_ascii_whitespace() {
        p += 1;
    }
    p
}

#[inline]
fn match_ep_word_token(b: &[u8], p: usize) -> Option<usize> {
    if b[p..].starts_with(b"episode") {
        Some(p + 7)
    } else if b[p..].starts_with(b"ep.") {
        Some(p + 3)
    } else if b[p..].starts_with(b"ep") {
        Some(p + 2)
    } else {
        None
    }
}

struct CloudEpisodeInfo {
    pairs: Vec<(u32, u32)>,
    seasons: Vec<u32>,
    episodes: Vec<u32>,
    has_explicit_episode: bool,
}

#[inline]
fn push_u32_unique(vec: &mut Vec<u32>, v: u32) {
    if !vec.contains(&v) {
        vec.push(v);
    }
}

fn parse_cloud_episodes(norm: &str, ep_scratch: &mut Vec<u8>, info: &mut CloudEpisodeInfo) {
    info.pairs.clear();
    info.seasons.clear();
    info.episodes.clear();
    info.has_explicit_episode = false;

    ep_scratch.clear();
    ep_scratch.extend(norm.bytes().map(|b| if b == b'_' { b' ' } else { b }));
    let b = ep_scratch.as_slice();
    let len = b.len();

    let mut i = 0usize;
    while i < len {
        if b[i] == b's' && (i == 0 || !is_cloud_ep_word(b[i - 1])) {
            if let Some((s, after_s)) = parse_digits_u32(b, i + 1, 1, 2) {
                let mut p = skip_ascii_ws(b, after_s);
                if p < len && matches!(b[p], b'.' | b':' | b'-') {
                    p = skip_ascii_ws(b, p + 1);
                }
                if p < len && b[p] == b'e' {
                    if let Some((e1, after_e1)) = parse_digits_u32(b, p + 1, 1, 4) {
                        let mut end_pos = None;
                        let mut e2_val = None;
                        let r0 = skip_ascii_ws(b, after_e1);
                        let mut r1 = r0;
                        let has_dash = if r1 < len && b[r1] == b'-' {
                            r1 += 1;
                            true
                        } else if r1 + 2 < len && &b[r1..r1 + 3] == "\u{2013}".as_bytes() {
                            r1 += 3;
                            true
                        } else {
                            false
                        };
                        if has_dash {
                            let mut d = skip_ascii_ws(b, r1);
                            if d < len && b[d] == b'e' {
                                d += 1;
                            }
                            if let Some((e2, ae2)) = parse_digits_u32(b, d, 1, 4) {
                                if ae2 >= len || !is_cloud_ep_word(b[ae2]) {
                                    e2_val = Some(e2);
                                    end_pos = Some(ae2);
                                }
                            }
                        } else if r0 < len && b[r0] == b'e' {
                            if let Some((e2, ae2)) = parse_digits_u32(b, r0 + 1, 1, 4) {
                                if ae2 >= len || !is_cloud_ep_word(b[ae2]) {
                                    e2_val = Some(e2);
                                    end_pos = Some(ae2);
                                }
                            }
                        }
                        if end_pos.is_none() && (after_e1 >= len || !is_cloud_ep_word(b[after_e1]))
                        {
                            end_pos = Some(after_e1);
                        }
                        if let Some(ep) = end_pos {
                            info.pairs.push((s, e1));
                            push_u32_unique(&mut info.seasons, s);
                            push_u32_unique(&mut info.episodes, e1);
                            if let Some(e2) = e2_val {
                                if e2 > e1 && e2 - e1 <= 12 {
                                    for x in (e1 + 1)..=e2 {
                                        info.pairs.push((s, x));
                                        push_u32_unique(&mut info.episodes, x);
                                    }
                                }
                            }
                            i = ep;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    i = 0;
    while i < len {
        if b[i].is_ascii_digit() && (i == 0 || !is_cloud_ep_word(b[i - 1])) {
            if let Some((s, ax)) = parse_digits_u32(b, i, 1, 2) {
                if ax < len && b[ax] == b'x' {
                    if let Some((e, ae)) = parse_digits_u32(b, ax + 1, 1, 4) {
                        if ae >= len || !is_cloud_ep_word(b[ae]) {
                            info.pairs.push((s, e));
                            push_u32_unique(&mut info.seasons, s);
                            push_u32_unique(&mut info.episodes, e);
                            i = ae;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    i = 0;
    while i < len {
        if b[i] == b's' && (i == 0 || !is_cloud_ep_word(b[i - 1])) && b[i..].starts_with(b"season")
        {
            let mut p = i + 6;
            while p < len && (b[p].is_ascii_whitespace() || matches!(b[p], b'.' | b'-')) {
                p += 1;
            }
            if let Some((s, after_s)) = parse_digits_u32(b, p, 1, 2) {
                let mut q = after_s;
                while q < len && (b[q].is_ascii_whitespace() || matches!(b[q], b'.' | b':' | b'-'))
                {
                    q += 1;
                }
                if let Some(mut after_ep_word) = match_ep_word_token(b, q) {
                    while after_ep_word < len
                        && (b[after_ep_word].is_ascii_whitespace()
                            || matches!(b[after_ep_word], b'.' | b'-'))
                    {
                        after_ep_word += 1;
                    }
                    if let Some((e, ae)) = parse_digits_u32(b, after_ep_word, 1, 4) {
                        if ae >= len || !is_cloud_ep_word(b[ae]) {
                            info.pairs.push((s, e));
                            push_u32_unique(&mut info.seasons, s);
                            push_u32_unique(&mut info.episodes, e);
                            i = ae;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    i = 0;
    while i < len {
        if b[i] == b's' && (i == 0 || !is_cloud_ep_word(b[i - 1])) {
            if b[i..].starts_with(b"season") {
                let mut p = i + 6;
                while p < len && (b[p].is_ascii_whitespace() || matches!(b[p], b'.' | b'-')) {
                    p += 1;
                }
                if let Some((s, ae)) = parse_digits_u32(b, p, 1, 2) {
                    if ae >= len || !is_cloud_ep_word(b[ae]) {
                        push_u32_unique(&mut info.seasons, s);
                        i = ae;
                        continue;
                    }
                }
            } else if let Some((s, ae)) = parse_digits_u32(b, i + 1, 1, 2) {
                if ae >= len || !is_cloud_ep_word(b[ae]) {
                    push_u32_unique(&mut info.seasons, s);
                    i = ae;
                    continue;
                }
            }
        }
        i += 1;
    }

    let mut has_word_ep = false;
    if info.pairs.is_empty() {
        i = 0;
        while i < len {
            if b[i] == b'e' && (i == 0 || !is_cloud_ep_word(b[i - 1])) {
                if let Some(mut after_w) = match_ep_word_token(b, i) {
                    while after_w < len
                        && (b[after_w].is_ascii_whitespace() || matches!(b[after_w], b'.' | b'-'))
                    {
                        after_w += 1;
                    }
                    if let Some((e, ae)) = parse_digits_u32(b, after_w, 1, 4) {
                        if ae >= len || !is_cloud_ep_word(b[ae]) {
                            push_u32_unique(&mut info.episodes, e);
                            has_word_ep = true;
                            i = ae;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
        i = 0;
        while i < len {
            if b[i] == b'e' && (i == 0 || !is_cloud_ep_word(b[i - 1])) {
                if let Some((e, ae)) = parse_digits_u32(b, i + 1, 1, 4) {
                    if ae >= len || !is_cloud_ep_word(b[ae]) {
                        push_u32_unique(&mut info.episodes, e);
                        i = ae;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }

    info.has_explicit_episode = !info.pairs.is_empty() || has_word_ep;
}

#[inline]
fn is_cloud_release_stop_token(tok: &str, idx: usize) -> bool {
    let b = tok.as_bytes();
    if idx > 0
        && b.len() == 4
        && (b.starts_with(b"19") || b.starts_with(b"20"))
        && b[2].is_ascii_digit()
        && b[3].is_ascii_digit()
    {
        return true;
    }
    if b.len() >= 2 && b[0] == b's' {
        if let Some((_, after_s)) = parse_digits_u32(b, 1, 1, 2) {
            if after_s == b.len() {
                return true;
            }
            if b[after_s] == b'e' {
                if let Some((_, ae)) = parse_digits_u32(b, after_s + 1, 1, 4) {
                    if ae == b.len() {
                        return true;
                    }
                }
            }
        }
    }
    if let Some((_, ax)) = parse_digits_u32(b, 0, 1, 2) {
        if ax < b.len() && b[ax] == b'x' {
            if let Some((_, ae)) = parse_digits_u32(b, ax + 1, 1, 4) {
                if ae == b.len() {
                    return true;
                }
            }
        }
    }
    matches!(
        tok,
        "2160p"
            | "1440p"
            | "1080p"
            | "720p"
            | "480p"
            | "360p"
            | "4k"
            | "uhd"
            | "fhd"
            | "hdr"
            | "hdr10"
            | "dv"
            | "dovi"
            | "hevc"
            | "av1"
            | "avc"
            | "x265"
            | "x264"
            | "h265"
            | "h264"
            | "bluray"
            | "bdrip"
            | "brrip"
            | "remux"
            | "web"
            | "webdl"
            | "webrip"
            | "hdtv"
            | "aac"
            | "ac3"
            | "eac3"
            | "ddp"
            | "dts"
            | "truehd"
            | "atmos"
            | "mkv"
            | "mp4"
            | "avi"
            | "mov"
            | "m4v"
            | "ts"
            | "webm"
            | "complete"
            | "repack"
            | "proper"
            | "extended"
            | "unrated"
            | "imax"
            | "season"
            | "episode"
            | "ep"
            | "1920x1080"
            | "3840x2160"
            | "1280x720"
    )
}

#[inline]
fn infer_height_for_cloud(name: &str) -> u32 {
    let mut best = 0u32;
    let b = name.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    let is_w = |c: u8| c.is_ascii_alphanumeric();
    while i < len {
        if (i == 0 || !is_w(b[i - 1])) && is_w(b[i]) {
            let mut e = i + 1;
            while e < len && is_w(b[e]) {
                e += 1;
            }
            if e >= len || !is_w(b[e]) {
                let tok = &b[i..e];
                let h = if eq_icase(tok, b"2160p")
                    || eq_icase(tok, b"4k")
                    || eq_icase(tok, b"uhd")
                    || eq_icase(tok, b"3840x2160")
                {
                    2160
                } else if eq_icase(tok, b"1440p")
                    || eq_icase(tok, b"2k")
                    || eq_icase(tok, b"qhd")
                    || eq_icase(tok, b"2560x1440")
                {
                    1440
                } else if eq_icase(tok, b"1080p")
                    || eq_icase(tok, b"fhd")
                    || eq_icase(tok, b"fullhd")
                    || eq_icase(tok, b"1920x1080")
                {
                    1080
                } else if eq_icase(tok, b"full") {
                    let mut k = e;
                    while k < len && (b[k].is_ascii_whitespace() || b[k] == b'_') {
                        k += 1;
                    }
                    if starts_icase(&b[k..], b"hd") && (k + 2 >= len || !is_w(b[k + 2])) {
                        1080
                    } else {
                        0
                    }
                } else if eq_icase(tok, b"720p")
                    || eq_icase(tok, b"hd")
                    || eq_icase(tok, b"1280x720")
                {
                    720
                } else if eq_icase(tok, b"480p") || eq_icase(tok, b"sd") {
                    480
                } else if eq_icase(tok, b"360p") {
                    360
                } else {
                    0
                };
                if h > best {
                    best = h;
                    if best == 2160 {
                        return 2160;
                    }
                }
            }
            i = e;
            continue;
        }
        i += 1;
    }
    best
}

pub fn match_debrid_cloud_batch_core(
    items_json: &str,
    title: &str,
    season: Option<f64>,
    episode: Option<f64>,
) -> Vec<u32> {
    let mut title_norm = String::new();
    strip_diacritics_lower_into(title, &mut title_norm);
    let mut raw_spans = Vec::with_capacity(12);
    tokenize_alnum_spans(&title_norm, &mut raw_spans);
    if raw_spans.is_empty() {
        return Vec::new();
    }
    let raw_title_tokens: Vec<&str> = raw_spans.iter().map(|&(a, b)| &title_norm[a..b]).collect();
    let mut title_tokens: Vec<&str> = Vec::with_capacity(raw_title_tokens.len());
    for &t in &raw_title_tokens {
        if !title_tokens.contains(&t) {
            title_tokens.push(t);
        }
    }
    let mut significant: Vec<&str> = title_tokens
        .iter()
        .copied()
        .filter(|&t| !matches!(t, "the" | "a" | "an" | "of" | "and"))
        .collect();
    if significant.is_empty() {
        significant = title_tokens.clone();
    }

    let want_season = season
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.floor().min(u32::MAX as f64) as u32);
    let want_episode = episode
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.floor().min(u32::MAX as f64) as u32);

    let json = items_json.strip_prefix('\u{feff}').unwrap_or(items_json);
    let jb = json.as_bytes();
    let jlen = jb.len();
    let mut i = skip_ws(jb, 0);
    if i >= jlen || jb[i] != b'[' {
        return Vec::new();
    }
    i = skip_ws(jb, i + 1);

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(256);
    let mut name_buf = String::with_capacity(128);
    let mut status_buf = String::with_capacity(16);
    let mut stream_url_buf = String::with_capacity(128);
    let mut meta_key_scratch = String::with_capacity(16);

    let mut item_norm = String::with_capacity(128);
    let mut item_spans = Vec::with_capacity(32);
    let mut ep_scratch = Vec::with_capacity(128);
    let mut ep_info = CloudEpisodeInfo {
        pairs: Vec::with_capacity(4),
        seasons: Vec::with_capacity(2),
        episodes: Vec::with_capacity(4),
        has_explicit_episode: false,
    };

    let mut scored: Vec<(i64, u32)> = Vec::new();
    let mut idx = 0u32;

    while i < jlen && jb[i] != b']' {
        if jb[i] == b'{' {
            name_buf.clear();
            status_buf.clear();
            stream_url_buf.clear();
            let mut cached = false;

            let Some(after_obj) = scan_object(
                json,
                i,
                &mut key_scratch,
                &mut val_scratch,
                |key, vp, vs| match key {
                    "name" if jb[vp] == b'"' => take_str(json, vp, vs, |s| {
                        name_buf.clear();
                        name_buf.push_str(s);
                    }),
                    "status" if jb[vp] == b'"' => take_str(json, vp, vs, |s| {
                        status_buf.clear();
                        status_buf.push_str(s);
                    }),
                    "streamUrl" if jb[vp] == b'"' => take_str(json, vp, vs, |s| {
                        stream_url_buf.clear();
                        stream_url_buf.push_str(s);
                    }),
                    "meta" if jb[vp] == b'{' => {
                        scan_object(json, vp, &mut meta_key_scratch, vs, |mk, mvp, _vs2| {
                            if mk == "cached" {
                                take_bool(jb, mvp, |v| cached = v)
                            } else {
                                skip_value(jb, mvp)
                            }
                        })
                    }
                    _ => skip_value(jb, vp),
                },
            ) else {
                break;
            };
            i = after_obj;

            if status_buf == "ready" && !name_buf.trim().is_empty() {
                strip_diacritics_lower_into(&name_buf, &mut item_norm);
                tokenize_alnum_spans(&item_norm, &mut item_spans);
                if !item_spans.is_empty() {
                    let has_tok =
                        |target: &str| item_spans.iter().any(|&(a, b)| &item_norm[a..b] == target);
                    let mut matched_sig = 0usize;
                    for &sig in &significant {
                        if has_tok(sig) {
                            matched_sig += 1;
                        }
                    }
                    let sig_count = significant.len();
                    let passes_sig = if sig_count <= 3 {
                        matched_sig >= sig_count
                    } else {
                        (matched_sig as f64) / (sig_count as f64) >= 0.75
                    };
                    if passes_sig {
                        parse_cloud_episodes(&item_norm, &mut ep_scratch, &mut ep_info);
                        let ep_bonus: Option<i64> = match (want_season, want_episode) {
                            (Some(ws), Some(we)) => ep_info
                                .pairs
                                .iter()
                                .any(|&(s, e)| s == ws && e == we)
                                .then_some(300),
                            (Some(ws), None) => ep_info.seasons.contains(&ws).then_some(200),
                            (None, Some(we)) => ep_info.episodes.contains(&we).then_some(200),
                            (None, None) => Some(if ep_info.has_explicit_episode {
                                -120
                            } else {
                                0
                            }),
                        };
                        if let Some(ep_b) = ep_bonus {
                            let mut matched_all = 0usize;
                            for &t in &title_tokens {
                                if has_tok(t) {
                                    matched_all += 1;
                                }
                            }
                            let mut score =
                                ((matched_all as f64 / title_tokens.len() as f64) * 200.0 + 0.5)
                                    .floor() as i64
                                    + ep_b;

                            if raw_title_tokens.len() <= item_spans.len() {
                                let max_s = item_spans.len() - raw_title_tokens.len();
                                let contig = (0..=max_s).any(|s_i| {
                                    item_spans[s_i..s_i + raw_title_tokens.len()]
                                        .iter()
                                        .zip(raw_title_tokens.iter())
                                        .all(|(&(a, b), &rt)| &item_norm[a..b] == rt)
                                });
                                if contig {
                                    score += 100;
                                    let starts_with = item_spans[..raw_title_tokens.len()]
                                        .iter()
                                        .zip(raw_title_tokens.iter())
                                        .all(|(&(a, b), &rt)| &item_norm[a..b] == rt);
                                    if starts_with {
                                        score += 40;
                                    }
                                }
                            }

                            let mut prefix_len = 0usize;
                            for (ti, &(a, b)) in item_spans.iter().enumerate() {
                                if is_cloud_release_stop_token(&item_norm[a..b], ti) {
                                    break;
                                }
                                prefix_len += 1;
                            }
                            let extra_prefix = prefix_len.saturating_sub(raw_title_tokens.len());
                            if extra_prefix == 0 && prefix_len > 0 {
                                score += 80;
                            } else if extra_prefix > 0 {
                                score -= (extra_prefix * 25).min(120) as i64;
                            }

                            if !stream_url_buf.trim().is_empty() {
                                score += 25;
                            }

                            let h = infer_height_for_cloud(&name_buf);
                            if h >= 2160 {
                                score += 40;
                            } else if h >= 1440 {
                                score += 32;
                            } else if h >= 1080 {
                                score += 25;
                            } else if h >= 720 {
                                score += 15;
                            } else if h >= 480 {
                                score += 5;
                            }

                            if cached {
                                score += 10;
                            }

                            scored.push((score, idx));
                        }
                    }
                }
            }
        } else if let Some(after_v) = skip_value(jb, i) {
            i = after_v;
        } else {
            break;
        }
        idx = idx.saturating_add(1);
        i = skip_ws(jb, i);
        if i < jlen && jb[i] == b',' {
            i = skip_ws(jb, i + 1);
        } else {
            break;
        }
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored.into_iter().map(|(_, ix)| ix).collect()
}

#[cfg(not(test))]
#[napi(js_name = "matchDebridCloudBatchNative")]
pub fn match_debrid_cloud_batch_native(
    items_json: String,
    title: String,
    season: Option<f64>,
    episode: Option<f64>,
) -> Result<Vec<u32>> {
    napi_catch(|| match_debrid_cloud_batch_core(&items_json, &title, season, episode))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_debrid_stream_metadata_and_scores() {
        let m1 = parse_stream_meta_core(
            "[RD+] Torrentio 4K",
            "Dune.Part.Two.2024.2160p.REMUX.DV.HEVC.TrueHD.Atmos.7.1.Dual Audio.Hindi.English\n👤 142 💾 64.5 GB",
            Some("https://debrid.example/movie.mkv"),
        );
        assert_eq!(m1.resolution.as_deref(), Some("4K"));
        assert_eq!(m1.height, 2160);
        assert_eq!(m1.hdr.as_deref(), Some("DV"));
        assert_eq!(m1.codec.as_deref(), Some("HEVC"));
        assert_eq!(m1.audio.as_deref(), Some("Atmos"));
        assert_eq!(m1.source.as_deref(), Some("REMUX"));
        assert!(m1.cached);
        assert_eq!(m1.seeders, Some(142));
        assert!(m1.size_bytes.unwrap() > 60.0 * 1024.0 * 1024.0 * 1024.0);
        assert_eq!(m1.languages, vec!["Dual", "HI", "EN"]);
        assert!(m1.score > 800.0);

        let m2 = parse_stream_meta_core("⚡ Comet 1080p", "WEB-DL HDR10+ AV1 DDP 5.1 2.4GB", None);
        assert_eq!(m2.resolution.as_deref(), Some("1080p"));
        assert_eq!(m2.height, 1080);
        assert_eq!(m2.hdr.as_deref(), Some("HDR10+"));
        assert_eq!(m2.codec.as_deref(), Some("AV1"));
        assert_eq!(m2.audio.as_deref(), Some("EAC3"));
        assert_eq!(m2.source.as_deref(), Some("WEB-DL"));
        assert!(m2.cached);
        assert!(m1.score > m2.score);
    }

    #[test]
    fn extracts_packed_encoded_atob_srcdoc_and_escaped_media_urls() {
        let packed = r#"eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--)if(k[c])p=p.replace(new RegExp('\\b'+e(c)+'\\b','g'),k[c]);return p}('0 1="2://3.4/5/6.7";',8,8,'var|src|https|cdn|packed|v|master|m3u8'.split('|'),0,{}))"#;
        // base64("https://cdn.b64.test/live/index.m3u8") = aHR0cHM6Ly9jZG4uYjY0LnRlc3QvbGl2ZS9pbmRleC5tM3U4
        let html = format!(
            r#"<script>{}</script>
            <script>
              var u = "https%3A%2F%2Fcdn.enc.test%2Fstream%2Fhd.m3u8%3Ftok%3Dabc";
              var s = atob("aHR0cHM6Ly9jZG4uYjY0LnRlc3QvbGl2ZS9pbmRleC5tM3U4");
              var j = {{"file":"https:\/\/cdn.json.test\/hls\/play"}};
              var rel = "/rel/live.mpd?k=1";
              var mkv = "https://cdn.mkv.test/video/movie.mkv";
            </script>
            <iframe srcdoc="&lt;video src=&quot;https://cdn.srcdoc.test/clip.mp4&quot;&gt;&lt;/video&gt;"></iframe>"#,
            packed
        );
        let urls = extract_media_urls_core(&html, "https://origin.test/watch/1");
        assert!(
            urls.contains(&"https://cdn.packed/v/master.m3u8".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://cdn.enc.test/stream/hd.m3u8?tok=abc".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://cdn.b64.test/live/index.m3u8".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://cdn.json.test/hls/play".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://origin.test/rel/live.mpd?k=1".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://cdn.mkv.test/video/movie.mkv".to_string()),
            "{:?}",
            urls
        );
        assert!(
            urls.contains(&"https://cdn.srcdoc.test/clip.mp4".to_string()),
            "{:?}",
            urls
        );
    }

    #[test]
    fn resists_backslash_redos_and_caps_srcdoc_depth() {
        let adv = format!(
            "eval(function(p,a,c,k,e,d){{return p+a+c;}}('{}x',10,10,'a|b'",
            "\\".repeat(64)
        );
        assert_eq!(unpack_dean_edwards_core(&adv, 4), "");

        let mut nested = "<video src=\"/deep.m3u8\"></video>".to_string();
        for _ in 0..4 {
            let esc = nested
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;");
            nested = format!("<iframe srcdoc=\"{}\"></iframe>", esc);
        }
        assert!(extract_media_urls_core(&nested, "https://origin.test/").is_empty());
    }

    #[test]
    fn extract_media_urls_does_not_panic_on_long_multibyte_utf8_urls() {
        // Long query string with 3-byte CJK chars crossing the 240-byte and 760-byte cap boundaries
        let cjk_pad = "日".repeat(120); // 360 bytes, hits mid-codepoint at +240 and +760
        let html = format!(
            r#"<script>
              var a = "https://cdn.utf8.test/live/index.m3u8?name={}";
              var b = "https%3A%2F%2Fcdn.encutf8.test%2Fplay%2Fmaster.m3u8%3Fq%3D{}";
            </script>"#,
            cjk_pad,
            "🎬".repeat(220)
        );
        let urls = extract_media_urls_core(&html, "https://origin.test/");
        assert!(
            urls.iter()
                .any(|u| u.starts_with("https://cdn.utf8.test/live/index.m3u8?name=")),
            "got {:?}",
            urls
        );
    }

    #[test]
    fn parse_stream_meta_handles_empty_unicode_and_spaced_seeders_colon() {
        let empty = parse_stream_meta_core("", "", None);
        assert_eq!(empty.height, 0);
        assert_eq!(empty.resolution, None);
        assert!(!empty.cached);
        assert_eq!(empty.score, 0.0);

        let m = parse_stream_meta_core(
            "映画 1440p QHD",
            "Blu-Ray DTS-X E-AC-3 H.265 12.5 GiB seeders : 55 Tamil Telugu",
            Some("https://cdn.test/v.mp4"),
        );
        assert_eq!(m.height, 1440);
        assert_eq!(m.resolution.as_deref(), Some("1440p"));
        assert_eq!(m.source.as_deref(), Some("BluRay"));
        assert_eq!(m.audio.as_deref(), Some("DTS-HD"));
        assert_eq!(m.codec.as_deref(), Some("HEVC"));
        assert_eq!(m.seeders, Some(55));
        assert_eq!(m.languages, vec!["TA", "TE"]);
        assert!(m.size_bytes.unwrap() > 12.0 * 1024.0 * 1024.0 * 1024.0);
    }

    #[test]
    fn extract_media_urls_handles_empty_malformed_tags_and_bad_base64() {
        assert!(extract_media_urls_core("", "https://origin.test/").is_empty());
        let html = r#"<video src="unclosed><source data-src=''><script>atob("!!!not_base64!!!");atob("aHR0cDovLw==")</script>"#;
        assert!(extract_media_urls_core(html, "not-a-base").is_empty());
    }

    #[test]
    fn unpack_dean_edwards_handles_utf8_and_truncated_packer() {
        let packed = "eval(function(p,a,c,k,e,d){return p}('0=\"https://cdn.test/日本語/1.2\"',3,3,'var|stream|m3u8'.split('|')))";
        let out = unpack_dean_edwards_core(packed, 4);
        assert!(
            out.contains("https://cdn.test/日本語/stream.m3u8"),
            "got {out}"
        );
        assert_eq!(
            unpack_dean_edwards_core("eval(function(p,a,c,k,e,d){unclosed", 4),
            ""
        );
    }

    #[test]
    fn parse_stremio_streams_batch_validates_dedups_sanitizes_headers_and_sorts() {
        let json = r#"{
            "streams": [
                {
                    "url": "javascript:alert(1)",
                    "name": "Evil XSS",
                    "title": "2160p"
                },
                {
                    "url": "https://cdn.example/720p.mp4",
                    "name": "Addon 720p",
                    "title": "Movie.720p.WEB-DL.AAC 1.2 GB 10 seeds"
                },
                {
                    "url": "https://download.real-debrid.com/d/abc/movie-4k.mkv",
                    "name": "[RD+] Torrentio 4K",
                    "title": "Dune.2160p.REMUX.DV.HEVC.Atmos.English\n👤 142 💾 64.5 GB",
                    "behaviorHints": {
                        "proxyHeaders": {
                            "request": {
                                "Referer": "https://ref.test/",
                                "Host": "evil.override",
                                "X-Bad\r\nKey": "nope",
                                "X-Injected": "bad\r\nheader",
                                "User-Agent": "EasyPlay/3.2"
                            }
                        }
                    }
                },
                {
                    "url": "https://download.real-debrid.com/d/abc/movie-4k.mkv",
                    "name": "Duplicate URL should be skipped",
                    "title": "2160p"
                },
                {
                    "url": "https://cdn.torbox.app/movie-1080.mkv",
                    "name": "[TB+] Comet 1080p",
                    "description": "Movie.1080p.WEB-DL.HDR10+.AV1.DDP 4.5 GB 🌱 88"
                }
            ]
        }"#;
        let out = parse_stremio_streams_batch_core(json, "torrentio.strem.fun", Some(2));
        // Must contain top 2 sorted: 4K RD+ first, then 1080p TB+ second; 720p truncated; JS scheme & duplicate dropped
        assert!(!out.contains("javascript:"));
        assert!(!out.contains("720p.mp4"));
        assert!(!out.contains("evil.override"));
        assert!(!out.contains("X-Injected"));
        let pos_4k = out.find("movie-4k.mkv").expect("4k stream present");
        let pos_1080 = out.find("movie-1080.mkv").expect("1080p stream present");
        assert!(pos_4k < pos_1080, "4K must sort ahead of 1080p: {out}");
        assert!(out.contains("\"quality\":\"4K\""));
        assert!(out.contains("\"qualityRank\":2160"));
        assert!(out.contains("\"isDebrid\":true"));
        assert!(out.contains("\"debridProvider\":\"realdebrid\""));
        assert!(out.contains("\"isCached\":true"));
        assert!(out.contains("\"isDolbyVision\":true"));
        assert!(out.contains("\"referer\":\"https://ref.test/\""));
        assert!(out.contains("\"user-agent\":\"EasyPlay/3.2\""));
        assert!(out.contains("\"debridProvider\":\"torbox\""));
    }

    #[test]
    fn parse_stremio_streams_batch_handles_raw_array_empty_malformed_and_zero_limit() {
        assert_eq!(parse_stremio_streams_batch_core("", "host", None), "[]");
        assert_eq!(
            parse_stremio_streams_batch_core("{broken", "host", None),
            "[]"
        );
        assert_eq!(parse_stremio_streams_batch_core("[]", "host", None), "[]");
        assert_eq!(
            parse_stremio_streams_batch_core(
                r#"[{"url":"https://a.test/v.mp4","name":"1080p"}]"#,
                "host",
                Some(0)
            ),
            "[]"
        );
        // Raw JSON array (without {"streams":...} wrapper) + truncated second element
        let raw_arr = r#"[{"url":"https://a.test/v.mp4","name":"Test 1080p","title":"Line\n\"quoted\" 日本語"},{"url":"https://cut"#;
        let out = parse_stremio_streams_batch_core(raw_arr, "my.addon", None);
        assert!(out.contains("\"url\":\"https://a.test/v.mp4\""));
        assert!(out.contains("\"source\":\"my.addon\""));
        assert!(out.contains("日本語"));
    }

    #[test]
    fn score_rank_streams_enforces_max_quality_avoid_dv_max_size_and_languages() {
        let candidates = r#"[
            {"title":"[RD+] Dune.2160p.REMUX.DV.HEVC.Atmos 64 GB","quality":"4K","qualityRank":2160,"hdr":"DV","codec":"HEVC","audio":"Atmos","source":"REMUX","sizeBytes":68719476736,"isDebrid":true,"isCached":true,"isDolbyVision":true},
            {"title":"[RD+] Dune.1080p.WEB-DL.HDR10+.HEVC.Hindi 6 GB","quality":"1080p","qualityRank":1080,"hdr":"HDR10+","codec":"HEVC","source":"WEB-DL","sizeBytes":6442450944,"isDebrid":true,"isCached":true,"language":"HI"},
            {"title":"Dune.720p.WEB-DL.AVC.English 2 GB","quality":"720p","qualityRank":720,"codec":"AVC","source":"WEB-DL","sizeBytes":2147483648,"isDebrid":false,"isCached":false,"language":"EN"}
        ]"#;
        let profile = r#"{"maxQuality":1080,"preferHdr":true,"avoidDolbyVision":true,"preferCachedDebrid":true,"preferredLanguages":["hi"],"maxSizeGb":10}"#;
        let ranked = score_rank_streams_core(candidates, profile);

        // Index 1 (1080p HDR10+ Hindi cached debrid 6GB) must rank #1, index 2 #2, index 0 disqualified #3!
        let p1 = ranked.find("\"index\":1").expect("idx 1");
        let p2 = ranked.find("\"index\":2").expect("idx 2");
        let p0 = ranked.find("\"index\":0").expect("idx 0");
        assert!(p1 < p2 && p2 < p0, "expected order 1, 2, 0; got {ranked}");
        assert!(ranked[p0..].contains("\"disqualified\":true"));
        assert!(ranked[p0..].contains("exceeds_max_resolution"));
        assert!(ranked[p0..].contains("avoid_dolby_vision"));
        assert!(ranked[p0..].contains("exceeds_max_size"));
        assert!(ranked[p1..p2].contains("\"disqualified\":false"));
        assert!(ranked[p1..p2].contains("preferred_language"));
    }

    #[test]
    fn score_rank_streams_avoids_two_letter_false_lang_match_and_handles_chaos_json() {
        // Parity with @easyplay/core debrid.test.ts: "It.2017" must NOT match Italian ("it")
        let candidates = r#"[
            {"label":"It.2017.1080p.WEB-DL.mkv","qualityHeight":1080},
            {"label":"It.2017.1080p.WEB-DL.Italian.mkv","qualityHeight":1080}
        ]"#;
        let ranked = score_rank_streams_core(candidates, r#"{"preferredAudio":"it"}"#);
        let p1 = ranked.find("\"index\":1").expect("italian");
        let p0 = ranked.find("\"index\":0").expect("plain");
        assert!(p1 < p0, "Italian stream must outrank It.2017: {ranked}");
        assert!(ranked[p1..p0].contains("preferred_language"));
        assert!(!ranked[p0..].contains("preferred_language"));

        // Chaos inputs: empty, malformed, null elements, huge numbers never panic
        assert_eq!(score_rank_streams_core("", ""), "[]");
        assert_eq!(score_rank_streams_core("not-json", "{bad"), "[]");
        let weird = score_rank_streams_core(
            r#"[null, {"quality":"4K","sizeBytes":9e99,"probeMs":120,"seeders":999999999999}]"#,
            r#"{"maxQuality":2160,"preferDolbyVision":true,"preferAudio":"Atmos"}"#,
        );
        assert!(weird.contains("\"index\":1"));
        assert!(weird.contains("\"index\":0"));
        assert!(weird.contains("invalid_candidate"));
    }

    #[test]
    fn parse_stremio_streams_batch_detects_all_debrid_providers_and_escapes_control_chars() {
        let json = r#"{
            "streams": [
                {"url":"https://alldebrid.com/d/1/a.mkv","name":"[AD+] AllDebrid 1080p","title":"Movie\u0001\t\nLine"},
                {"url":"https://premiumize.me/d/2/b.mkv","name":"[PM+] Premiumize 1080p","title":"Movie 2"},
                {"url":"https://debrid-link.com/d/3/c.mkv","name":"[DL+] DebridLink 1080p","title":"Movie 3"},
                {"url":"https://cdn.example/d/4/d.mkv","name":"[ED+] EasyDebrid 1080p","title":"Movie 4"},
                {"url":"https://cdn.example/d/5/e.mkv","name":"[OC+] Offcloud 1080p","title":"Movie 5"},
                {"url":"ftp://bad.scheme/f.mkv","name":"FTP"},
                {"url":"https://bad host with space/g.mkv","name":"SpaceURL"},
                {"url":"http://","name":"EmptyHost"}
            ]
        }"#;
        let out = parse_stremio_streams_batch_core(json, "addon.test", Some(10));
        assert!(out.contains("\"debridProvider\":\"alldebrid\""));
        assert!(out.contains("\"debridProvider\":\"premiumize\""));
        assert!(out.contains("\"debridProvider\":\"debridlink\""));
        assert!(out.contains("\"debridProvider\":\"easydebrid\""));
        assert!(out.contains("\"debridProvider\":\"offcloud\""));
        assert!(out.contains("\\u0001\\t\\n"));
        assert!(!out.contains("ftp://"));
        assert!(!out.contains("bad host"));
        assert!(!out.contains("EmptyHost"));
    }

    #[test]
    fn score_rank_streams_exact_numeric_parity_with_core_score_stream_for_profile() {
        // Mirrors packages/core/test/debrid.test.ts scenarios and asserts exact numeric scores!
        let cands = r#"[
            {"url":"https://cdn.example/movie-4k.mkv","label":"[RD+] Movie.2160p.REMUX.HDR.Atmos","qualityHeight":2160,"meta":{"hdr":"HDR","source":"REMUX","audio":"Atmos","cached":true}},
            {"url":"https://cdn.example/movie-1080.mkv","label":"[RD+] Movie.1080p.WEB-DL","qualityHeight":1080,"meta":{"source":"WEB-DL","cached":true}},
            {"url":"https://cdn.example/movie-720.mkv","label":"[RD+] Movie.720p.WEB-DL","qualityHeight":720,"meta":{"source":"WEB-DL","cached":true}}
        ]"#;
        // Default profile (maxResolution=2160, preferHdr=true, avoidDv=false, preferCached=true, preferDebrid=true):
        // idx 0: 400 (2160p) + 50 (HDR) + 220 (cached) + 180 (debrid) + 40 (REMUX) + 25 (Atmos) = 915
        // idx 1: 220 (1080p) + 220 (cached) + 180 (debrid) + 25 (WEB-DL) = 645
        // idx 2: 120 (720p) + 220 (cached) + 180 (debrid) + 25 (WEB-DL) = 545
        let res_2160 = score_rank_streams_core(cands, r#"{"maxResolution":2160}"#);
        assert!(
            res_2160.contains("\"index\":0,\"score\":915,\"disqualified\":false"),
            "got {res_2160}"
        );
        assert!(
            res_2160.contains("\"index\":1,\"score\":645,\"disqualified\":false"),
            "got {res_2160}"
        );
        assert!(
            res_2160.contains("\"index\":2,\"score\":545,\"disqualified\":false"),
            "got {res_2160}"
        );

        // Cap at 1080: idx 0 gets 915 - (450 + round(1080*0.2)=216) = 249 and disqualified=true!
        let res_1080 = score_rank_streams_core(cands, r#"{"maxResolution":1080}"#);
        assert!(
            res_1080.starts_with("[{\"index\":1,\"score\":645,\"disqualified\":false"),
            "got {res_1080}"
        );
        assert!(
            res_1080.contains("\"index\":0,\"score\":249,\"disqualified\":true"),
            "got {res_1080}"
        );
    }

    #[test]
    fn score_rank_streams_handles_deeply_nested_ignored_fields_and_size_label_fallback() {
        let cands = r#"[
            {"label":"Movie 4K","quality":"4K","meta":{"sizeLabel":"25 GB","nested":{"a":[{"b":"}"}]}}},
            {"label":"Movie 1080p","quality":"1080p","meta":{"sizeLabel":"4 GB"}}
        ]"#;
        let out = score_rank_streams_core(cands, r#"{"maxSizeGb":10}"#);
        let p1 = out.find("\"index\":1").expect("idx 1");
        let p0 = out.find("\"index\":0").expect("idx 0");
        assert!(
            p1 < p0,
            "4GB stream must beat 25GB stream under 10GB cap: {out}"
        );
        assert!(out[p0..].contains("exceeds_max_size"));
    }

    #[test]
    fn score_rank_streams_prefer_dolby_vision_and_audio_codec_tiebreak_by_index() {
        let cands = r#"[
            {"label":"Movie 1080p WEB-DL","qualityHeight":1080,"hdr":"DV","audio":"Atmos"},
            {"label":"Movie 1080p WEB-DL","qualityHeight":1080,"hdr":"HDR10+","audio":"EAC3"},
            {"label":"Movie 1080p WEB-DL","qualityHeight":1080,"hdr":"DV","audio":"Atmos"}
        ]"#;
        let out = score_rank_streams_core(
            cands,
            r#"{"preferDolbyVision":true,"preferAudio":"Atmos","preferHdr":true}"#,
        );
        // idx 0 and idx 2 tie with identical score -> idx 0 before idx 2, both ahead of idx 1
        let p0 = out.find("\"index\":0").expect("idx 0");
        let p2 = out.find("\"index\":2").expect("idx 2");
        let p1 = out.find("\"index\":1").expect("idx 1");
        assert!(p0 < p2 && p2 < p1, "expected order 0, 2, 1; got {out}");
        assert!(out[p0..p2].contains("preferred_audio"));
    }

    #[test]
    fn score_rank_streams_sorts_by_score_desc_even_when_disqualified() {
        // Mirrors JS racer.ts (`b.score - a.score || a.idx - b.idx`):
        // idx 0 (2160p cached debrid HDR REMUX Atmos, capped at 1080p) scores 249 (disqualified),
        // idx 1 (720p plain uncached SDR) scores 120 (not disqualified) -> idx 0 ranks first!
        let cands = r#"[
            {"url":"https://cdn.example/movie-4k.mkv","label":"[RD+] Movie.2160p.REMUX.HDR.Atmos","qualityHeight":2160,"meta":{"hdr":"HDR","source":"REMUX","audio":"Atmos","cached":true}},
            {"url":"https://cdn.example/movie-720.mkv","label":"Movie.720p.mkv","qualityHeight":720,"meta":{}}
        ]"#;
        let out = score_rank_streams_core(cands, r#"{"maxResolution":1080}"#);
        let p0 = out.find("\"index\":0").expect("idx 0");
        let p1 = out.find("\"index\":1").expect("idx 1");
        assert!(p0 < p1, "higher score must rank first: {out}");
        assert!(out[p0..p1].contains("\"score\":249,\"disqualified\":true"));
        assert!(out[p1..].contains("\"score\":120,\"disqualified\":false"));
    }

    #[test]
    fn score_rank_streams_honors_explicit_meta_without_reparsing_label() {
        // Mirrors @easyplay/core debrid.ts: explicit `meta` object suppresses label reparsing.
        let cands = r#"[
            {"url":"https://cdn.example/a.mkv","label":"Movie.2160p.DV.HEVC.Atmos.50 GB","qualityHeight":1080,"meta":{"source":"WEB-DL"}},
            {"url":"https://cdn.example/b.mkv","label":"Movie.2160p.DV.HEVC.Atmos.50 GB","qualityHeight":1080,"meta":null}
        ]"#;
        let prof = r#"{"maxResolution":2160,"preferHdr":true,"avoidDolbyVision":true,"preferCached":true,"maxSizeGb":10}"#;
        let out = score_rank_streams_core(cands, prof);
        let p0 = out.find("\"index\":0").expect("idx 0");
        let p1 = out.find("\"index\":1").expect("idx 1");
        assert!(p0 < p1, "explicit meta must not reparse DV/50GB: {out}");
        assert!(out[p0..p1].contains("\"score\":305,\"disqualified\":false"));
        assert!(out[p1..].contains("\"disqualified\":true"));
    }

    #[test]
    fn trailer_promo_urls_and_labels_filtered_in_extract_and_stremio_batch() {
        let html = r#"
          <video src="https://cdn.example.com/videos/movie-trailer.mp4"></video>
          <video src="https://www.youtube.com/embed/abc123"></video>
          <source src="https://cdn.example.com/movies/sample_1080p.mkv" />
          <a href="https://cdn.example.com/feature/master.m3u8">Play</a>
        "#;
        let urls = extract_media_urls_core(html, "https://site.example/watch");
        assert_eq!(urls, vec!["https://cdn.example.com/feature/master.m3u8"]);

        let batch = r#"{"streams":[
          {"url":"https://cdn.example.com/a.mp4","name":"Official Trailer 4K","title":"Dune"},
          {"url":"https://youtu.be/xyz999","name":"Main 1080p","title":"Dune"},
          {"url":"https://cdn.example.com/b.mkv","name":"Stream 4K","behaviorHints":{"filename":"Dune.Featurette.2160p.mkv"}},
          {"url":"https://cdn.example.com/full.mkv","name":"Stream 4K","title":"Dune.2160p.WEB-DL.HEVC 18 GB"}
        ]}"#;
        let res = parse_stremio_streams_batch_core(batch, "addon.test", Some(10));
        assert!(
            res.contains("https://cdn.example.com/full.mkv"),
            "got {res}"
        );
        assert!(!res.contains("a.mp4"), "got {res}");
        assert!(!res.contains("youtu.be"), "got {res}");
        assert!(!res.contains("b.mkv"), "got {res}");
    }

    #[test]
    fn meta_detects_channels_ddp51_dd20_hdr10_plus_and_terminators() {
        let m =
            parse_stream_meta_core("HDR10 Plus", "Movie.2024.1080p.HDR10 Plus.DDP5.1.mkv", None);
        assert_eq!(m.hdr.as_deref(), Some("HDR10+"));
        assert_eq!(m.audio.as_deref(), Some("EAC3"));
        assert_eq!(m.channels.as_deref(), Some("5.1"));

        let dd_plus = parse_stream_meta_core("DD+5.1", "Clip.DD+5.1.7.1.5.1 GB", None);
        assert_eq!(dd_plus.audio.as_deref(), Some("EAC3"));
        assert_eq!(dd_plus.channels.as_deref(), Some("7.1"));

        let dd20 = parse_stream_meta_core("DD2.0", "Clip.DD2.0", None);
        assert_eq!(dd20.audio.as_deref(), Some("AC3"));
        assert_eq!(dd20.channels.as_deref(), Some("2.0"));

        let sz_not_ch = parse_stream_meta_core("Plain", "Movie 5.1 GB", None);
        assert_eq!(sz_not_ch.channels, None);

        let html = "[https://cdn.test/a.m3u8,https://cdn.test/b.mp4] {https://cdn.test/c.mkv; https://cdn.test/d.m3u8#frag}";
        let urls = extract_media_urls_core(html, "https://site.test/");
        assert!(urls.contains(&"https://cdn.test/a.m3u8".to_string()));
        assert!(urls.contains(&"https://cdn.test/b.mp4".to_string()));
        assert!(urls.contains(&"https://cdn.test/c.mkv".to_string()));
        assert!(urls.contains(&"https://cdn.test/d.m3u8".to_string()));

        let hint_batch = r#"{"streams":[{"url":"https://cdn.test/the-trailer.mkv","name":"Trailer Park Boys 1080p","subtitles":[{"url":"https://cdn.test/en.vtt","lang":"eng"}]}]}"#;
        let out_with_hint = parse_stremio_streams_batch_core_with_hint(
            hint_batch,
            "addon.test",
            Some(10),
            Some("Trailer Park Boys"),
        );
        assert!(out_with_hint.contains("https://cdn.test/the-trailer.mkv"));
        assert!(out_with_hint.contains("https://cdn.test/en.vtt"));
    }

    #[test]
    fn match_debrid_cloud_batch_parity() {
        let items = r#"[
            {"id":"0","name":"Amelie.2001.1080p.BluRay.x264.mkv","status":"ready","streamUrl":"https://cdn.test/0.mkv","meta":{"cached":true}},
            {"id":"1","name":"Severance.S02E05.2160p.WEB-DL.HEVC.mkv","status":"ready","streamUrl":"https://cdn.test/1.mkv","meta":{"cached":true}},
            {"id":"2","name":"Severance.S02E01-E03.1080p.mkv","status":"ready","streamUrl":"https://cdn.test/2.mkv"},
            {"id":"3","name":"Amélie.720p.mkv","status":"downloading","streamUrl":""},
            {"id":"4","name":"Random.Extra.Amelie.1080p.mkv","status":"ready","streamUrl":"https://cdn.test/4.mkv"}
        ]"#;
        let mv = match_debrid_cloud_batch_core(items, "Amélie", None, None);
        assert_eq!(mv, vec![0, 4]);
        let ep5 = match_debrid_cloud_batch_core(items, "Severance", Some(2.0), Some(5.0));
        assert_eq!(ep5, vec![1]);
        let ep2 = match_debrid_cloud_batch_core(items, "Severance", Some(2.0), Some(2.0));
        assert_eq!(ep2, vec![2]);
    }
}
