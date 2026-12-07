//! Ultra-fast single-pass Stremio/Debrid stream metadata parser & scorer
//! AND zero-regex HTML/JS media URL extractor (including ReDoS-proof Dean Edwards unpacker).

use std::collections::{HashMap, HashSet};

use crate::url_util::{parse_base, resolve_abs_into, ParsedBase};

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
    pub cached: bool,
    #[cfg_attr(not(test), napi(js_name = "sizeBytes"))]
    pub size_bytes: Option<f64>,
    pub seeders: Option<u32>,
    pub languages: Vec<String>,
    pub score: f64,
}

#[inline(always)]
fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline(always)]
fn is_sep(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'.' | b'_' | b'-')
}

#[inline]
fn eq_icase(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.eq_ignore_ascii_case(b)
}

#[inline]
fn starts_icase(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay[..needle.len()].eq_ignore_ascii_case(needle)
}

#[inline]
fn word_boundary_before(b: &[u8], i: usize) -> bool {
    i == 0 || !is_word(b[i - 1])
}

#[inline]
fn word_boundary_after(b: &[u8], end: usize) -> bool {
    end >= b.len() || !is_word(b[end])
}

struct MetaAcc {
    height: u32,
    hdr_rank: u8,    // 3=DV, 2=HDR10+, 1=HDR
    codec_rank: u8,  // 3=HEVC, 2=AV1, 1=AVC
    audio_rank: u8,  // 7=Atmos, 6=TrueHD, 5=DTS-HD, 4=DTS, 3=EAC3, 2=AC3, 1=AAC
    source_rank: u8, // 5=REMUX, 4=BluRay, 3=WEB-DL, 2=WEBRip, 1=HDTV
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
                        // Matches `DD+` followed by non-alnum / end
                        if tok_end + 1 >= len || !b[tok_end + 1].is_ascii_alphanumeric() {
                            self.set_audio(3);
                        }
                    } else if eq_icase(tok, b"dd5")
                        && next_char == b'.'
                        && tok_end + 1 < len
                        && b[tok_end + 1] == b'1'
                        && word_boundary_after(b, tok_end + 2)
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
                            self.set_hdr(1);
                        }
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

            i = tok_end;
        }
    }

    fn finish(self) -> NativeStreamMeta {
        let resolution = match self.height {
            2160 => Some("4K".to_string()),
            1440 => Some("1440p".to_string()),
            1080 => Some("1080p".to_string()),
            720 => Some("720p".to_string()),
            480 => Some("480p".to_string()),
            360 => Some("360p".to_string()),
            _ => None,
        };
        let hdr = match self.hdr_rank {
            3 => Some("DV".to_string()),
            2 => Some("HDR10+".to_string()),
            1 => Some("HDR".to_string()),
            _ => None,
        };
        let codec = match self.codec_rank {
            3 => Some("HEVC".to_string()),
            2 => Some("AV1".to_string()),
            1 => Some("AVC".to_string()),
            _ => None,
        };
        let audio = match self.audio_rank {
            7 => Some("Atmos".to_string()),
            6 => Some("TrueHD".to_string()),
            5 => Some("DTS-HD".to_string()),
            4 => Some("DTS".to_string()),
            3 => Some("EAC3".to_string()),
            2 => Some("AC3".to_string()),
            1 => Some("AAC".to_string()),
            _ => None,
        };
        let source = match self.source_rank {
            5 => Some("REMUX".to_string()),
            4 => Some("BluRay".to_string()),
            3 => Some("WEB-DL".to_string()),
            2 => Some("WEBRip".to_string()),
            1 => Some("HDTV".to_string()),
            _ => None,
        };

        const LANG_CODES: [&str; 12] = [
            "Dual", "Multi", "HI", "EN", "JA", "ES", "FR", "DE", "KO", "AR", "TA", "TE",
        ];
        let mut languages = Vec::with_capacity(4);
        for (bit, &code) in LANG_CODES.iter().enumerate() {
            if (self.lang_mask & (1u16 << bit)) != 0 {
                languages.push(code.to_string());
                if languages.len() >= 4 {
                    break;
                }
            }
        }

        // Composite quality/playability score
        let mut score = match self.height {
            2160 => 400.0,
            1440 => 300.0,
            1080 => 220.0,
            720 => 120.0,
            480 => 60.0,
            360 => 30.0,
            _ => 0.0,
        };
        if self.cached {
            score += 250.0;
        }
        score += match self.hdr_rank {
            3 => 60.0,
            2 => 50.0,
            1 => 40.0,
            _ => 0.0,
        };
        score += match self.source_rank {
            5 => 80.0,
            4 => 60.0,
            3 => 50.0,
            2 => 35.0,
            1 => 20.0,
            _ => 0.0,
        };
        score += match self.audio_rank {
            7 => 45.0,
            6 => 40.0,
            5 => 35.0,
            4 => 25.0,
            3 => 20.0,
            2 => 12.0,
            1 => 8.0,
            _ => 0.0,
        };
        score += match self.codec_rank {
            2 => 20.0, // AV1
            3 => 18.0, // HEVC
            1 => 10.0, // AVC
            _ => 0.0,
        };
        if let Some(s) = self.seeders {
            score += (s.min(200) as f64) * 0.25;
        }

        NativeStreamMeta {
            resolution,
            height: self.height,
            hdr,
            audio,
            codec,
            source,
            cached: self.cached,
            size_bytes: self.size_bytes,
            seeders: self.seeders,
            languages,
            score,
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
) -> NativeStreamMeta {
    parse_stream_meta_core(&name, &title, url.as_deref())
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
    let limit = hay.len() - nlen;
    let mut i = 0usize;
    while i <= limit {
        {
            let rel = hay[i..=limit].iter().position(|&b| b == first)?;
            let at = i + rel;
            if &hay[at..at + nlen] == needle {
                return Some(at);
            }
            i = at + 1;
        }
    }
    None
}

#[inline]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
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

fn encode_packer_token(mut c: usize, a: usize) -> String {
    let mut buf = Vec::with_capacity(8);
    loop {
        let rem = c % a;
        let ch = if rem > 35 {
            (rem + 29) as u8
        } else if rem >= 10 {
            (rem - 10 + b'a' as usize) as u8
        } else {
            (rem + b'0' as usize) as u8
        };
        buf.push(ch);
        c /= a;
        if c == 0 {
            break;
        }
    }
    buf.reverse();
    // SAFETY: ASCII only
    unsafe { String::from_utf8_unchecked(buf) }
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

#[inline]
fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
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
        let mut count: usize = match input[c_start..i].parse() {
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
        if count > symtab.len() {
            count = symtab.len();
        }
        let mut dict: HashMap<String, &str> = HashMap::with_capacity(count);
        for (idx, &sym) in symtab.iter().take(count).enumerate() {
            if !sym.is_empty() {
                dict.insert(encode_packer_token(idx, radix), sym);
            }
        }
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
                let prev_word = start > 0 && is_word(pb[start - 1]);
                let next_word = p < pb.len() && is_word(pb[p]);
                let tok = &payload[start..p];
                if !prev_word && !next_word {
                    if let Some(&rep) = dict.get(tok) {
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
                if out.is_empty() {
                    out.reserve(len);
                }
                out.push_str(&s[copy_from..i]);
                out.push('/');
                i += 2;
                copy_from = i;
                continue;
            }
            if i + 3 < len && (nxt | 0x20) == b'x' && b[i + 2] == b'2' {
                if (b[i + 3] | 0x20) == b'f' {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&s[copy_from..i]);
                    out.push('/');
                    i += 4;
                    copy_from = i;
                    continue;
                } else if b[i + 3] == b'6' {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&s[copy_from..i]);
                    out.push('&');
                    i += 4;
                    copy_from = i;
                    continue;
                }
            }
            if i + 5 < len && (nxt | 0x20) == b'u' && &b[i + 2..i + 5] == b"002" {
                if (b[i + 5] | 0x20) == b'f' {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&s[copy_from..i]);
                    out.push('/');
                    i += 6;
                    copy_from = i;
                    continue;
                } else if b[i + 5] == b'6' {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&s[copy_from..i]);
                    out.push('&');
                    i += 6;
                    copy_from = i;
                    continue;
                }
            }
        } else if ch == b'&' && i + 4 < len && starts_icase(&b[i..], b"&amp;") {
            if out.is_empty() {
                out.reserve(len);
            }
            out.push_str(&s[copy_from..i]);
            out.push('&');
            i += 5;
            copy_from = i;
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
    #[inline]
    fn b64_val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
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
    if !s.as_bytes().contains(&b'&') {
        return s.to_string();
    }
    let b = s.as_bytes();
    let len = b.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < len {
        if b[i] == b'&' {
            let rest = &b[i + 1..];
            let (ch, skip) = if starts_icase(rest, b"quot;") {
                (Some('"'), 6)
            } else if starts_icase(rest, b"#39;") {
                (Some('\''), 5)
            } else if starts_icase(rest, b"apos;") {
                (Some('\''), 6)
            } else if starts_icase(rest, b"lt;") {
                (Some('<'), 4)
            } else if starts_icase(rest, b"gt;") {
                (Some('>'), 4)
            } else if starts_icase(rest, b"amp;") {
                (Some('&'), 5)
            } else {
                (None, 0)
            };
            if let Some(c) = ch {
                out.push_str(&s[copy_from..i]);
                out.push(c);
                i += skip;
                copy_from = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
    out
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
                                } else if is_url_stop(cand[ext_end]) {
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
                                        && (k == 0 || (!is_word(tb[k - 1]) && tb[k - 1] != b'-'))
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
            if !starts_icase(&bb[at..], b"<iframe") || (at + 7 < blen && is_word(bb[at + 7])) {
                p = at + 1;
                continue;
            }
            let mut k = at + 7;
            while k + 8 < blen && bb[k] != b'>' {
                if (bb[k] | 0x20) == b's'
                    && starts_icase(&bb[k..], b"srcdoc")
                    && (k == 0 || !is_word(bb[k - 1]))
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
pub fn extract_media_urls_native(html: String, base_url: String) -> Vec<String> {
    extract_media_urls_core(&html, &base_url)
}

// ---------------------------------------------------------------------------
// 3. Zero-Dependency RFC 8259 JSON Helpers + Stremio Batch Parser (#28)
//    & Auto-Play Profile Stream Scorer/Ranker (#29)
// ---------------------------------------------------------------------------

const MAX_STREMIO_INPUT_ITEMS: usize = 5_000;
const MAX_STREAM_HEADERS: usize = 32;
const BYTES_PER_GB: f64 = 1024.0 * 1024.0 * 1024.0;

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
        let d = hex_val(c)? as u16;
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

/// Iterative, stack-overflow-proof RFC 8259 JSON value skipper.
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

#[inline]
fn scan_json_bool(b: &[u8], pos: usize) -> Option<(bool, usize)> {
    if b[pos..].starts_with(b"true")
        && (pos + 4 == b.len()
            || matches!(
                b[pos + 4],
                b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
            ))
    {
        Some((true, pos + 4))
    } else if b[pos..].starts_with(b"false")
        && (pos + 5 == b.len()
            || matches!(
                b[pos + 5],
                b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
            ))
    {
        Some((false, pos + 5))
    } else {
        None
    }
}

#[inline]
fn scan_json_number(json: &str, pos: usize) -> Option<(f64, usize)> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || !(b[pos] == b'-' || b[pos].is_ascii_digit()) {
        return None;
    }
    let mut i = pos;
    while i < len && !matches!(b[i], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    let val = json[pos..i].parse::<f64>().ok()?;
    if val.is_finite() {
        Some((val, i))
    } else {
        None
    }
}

fn scan_json_string_array(
    json: &str,
    pos: usize,
    scratch: &mut String,
    out: &mut Vec<String>,
) -> Option<usize> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'[' {
        return None;
    }
    let mut i = skip_json_ws(b, pos + 1);
    while i < len {
        if b[i] == b']' {
            return Some(i + 1);
        }
        if b[i] == b'"' {
            let (s_opt, after) = scan_json_string(json, i, scratch)?;
            let val = s_opt.unwrap_or(scratch.as_str()).trim();
            if !val.is_empty() && out.len() < 32 {
                out.push(val.to_string());
            }
            i = skip_json_ws(b, after);
        } else {
            let after = skip_json_value(b, i)?;
            i = skip_json_ws(b, after);
        }
        if i < len && b[i] == b',' {
            i = skip_json_ws(b, i + 1);
        } else if i < len && b[i] == b']' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    let b = s.as_bytes();
    let mut run = 0usize;
    for (i, &c) in b.iter().enumerate() {
        let esc: Option<&str> = match c {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            0x08 => Some("\\b"),
            0x0c => Some("\\f"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            _ if c < 0x20 => None,
            _ => continue,
        };
        if i > run {
            out.push_str(&s[run..i]);
        }
        if let Some(e) = esc {
            out.push_str(e);
        } else {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.push_str("\\u00");
            out.push(HEX[(c >> 4) as usize] as char);
            out.push(HEX[(c & 0x0f) as usize] as char);
        }
        run = i + 1;
    }
    if run < b.len() {
        out.push_str(&s[run..]);
    }
    out.push('"');
}

#[inline]
fn push_json_opt_str(out: &mut String, opt: Option<&str>) {
    match opt {
        Some(s) => push_json_str(out, s),
        None => out.push_str("null"),
    }
}

#[inline]
fn push_json_f64(out: &mut String, v: f64) {
    use std::fmt::Write;
    if !v.is_finite() {
        out.push('0');
        return;
    }
    if v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        let _ = write!(out, "{}", v as i64);
    } else {
        let _ = write!(out, "{v}");
    }
}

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
    key_scratch: &mut String,
    val_scratch: &mut String,
    out: &mut Vec<(String, String)>,
) -> Option<usize> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'{' {
        return None;
    }
    let mut i = skip_json_ws(b, pos + 1);
    while i < len {
        if b[i] == b'}' {
            return Some(i + 1);
        }
        if b[i] != b'"' {
            return None;
        }
        let (k_opt, after_k) = scan_json_string(json, i, key_scratch)?;
        let raw_k = k_opt.unwrap_or(key_scratch.as_str()).trim();
        let clean_key = if !raw_k.is_empty()
            && raw_k.len() <= 64
            && raw_k
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            let lower = raw_k.to_ascii_lowercase();
            if is_forbidden_addon_header(&lower) {
                None
            } else {
                Some(lower)
            }
        } else {
            None
        };
        i = skip_json_ws(b, after_k);
        if i >= len || b[i] != b':' {
            return None;
        }
        i = skip_json_ws(b, i + 1);
        if i >= len {
            return None;
        }
        if b[i] == b'"' {
            let (v_opt, after_v) = scan_json_string(json, i, val_scratch)?;
            if let Some(key) = clean_key {
                let raw_v = v_opt.unwrap_or(val_scratch.as_str()).trim();
                if !raw_v.is_empty()
                    && raw_v.len() <= 4096
                    && !raw_v.bytes().any(|c| matches!(c, b'\r' | b'\n' | 0))
                {
                    if let Some(slot) = out.iter_mut().find(|(ek, _)| ek.as_str() == key.as_str()) {
                        slot.1.clear();
                        slot.1.push_str(raw_v);
                    } else if out.len() < MAX_STREAM_HEADERS {
                        out.push((key, raw_v.to_string()));
                    }
                }
            }
            i = skip_json_ws(b, after_v);
        } else {
            let after_v = skip_json_value(b, i)?;
            i = skip_json_ws(b, after_v);
        }
        if i < len && b[i] == b',' {
            i = skip_json_ws(b, i + 1);
        } else if i < len && b[i] == b'}' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
}

fn parse_behavior_hints_headers(
    json: &str,
    pos: usize,
    key_scratch: &mut String,
    val_scratch: &mut String,
    out: &mut Vec<(String, String)>,
) -> Option<usize> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'{' {
        return skip_json_value(b, pos);
    }
    let mut i = skip_json_ws(b, pos + 1);
    while i < len {
        if b[i] == b'}' {
            return Some(i + 1);
        }
        if b[i] != b'"' {
            return None;
        }
        let (k_opt, after_k) = scan_json_string(json, i, key_scratch)?;
        let is_proxy_headers = k_opt.unwrap_or(key_scratch.as_str()) == "proxyHeaders";
        i = skip_json_ws(b, after_k);
        if i >= len || b[i] != b':' {
            return None;
        }
        i = skip_json_ws(b, i + 1);
        if i >= len {
            return None;
        }
        if is_proxy_headers && b[i] == b'{' {
            let mut j = skip_json_ws(b, i + 1);
            let mut closed = false;
            while j < len {
                if b[j] == b'}' {
                    j += 1;
                    closed = true;
                    break;
                }
                if b[j] != b'"' {
                    return None;
                }
                let (pk_opt, after_pk) = scan_json_string(json, j, key_scratch)?;
                let is_req = pk_opt.unwrap_or(key_scratch.as_str()) == "request";
                j = skip_json_ws(b, after_pk);
                if j >= len || b[j] != b':' {
                    return None;
                }
                j = skip_json_ws(b, j + 1);
                if j >= len {
                    return None;
                }
                if is_req && b[j] == b'{' {
                    j = parse_sanitized_headers_object(json, j, key_scratch, val_scratch, out)?;
                } else {
                    j = skip_json_value(b, j)?;
                }
                j = skip_json_ws(b, j);
                if j < len && b[j] == b',' {
                    j = skip_json_ws(b, j + 1);
                } else if j < len && b[j] == b'}' {
                    j += 1;
                    closed = true;
                    break;
                } else {
                    return None;
                }
            }
            if !closed {
                return None;
            }
            i = skip_json_ws(b, j);
        } else {
            let after_v = skip_json_value(b, i)?;
            i = skip_json_ws(b, after_v);
        }
        if i < len && b[i] == b',' {
            i = skip_json_ws(b, i + 1);
        } else if i < len && b[i] == b'}' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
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
            let code = [b[i + 1].to_ascii_uppercase(), b[i + 2].to_ascii_uppercase()];
            let valid_close =
                b[i + 3] == b']' || (i + 4 < len && b[i + 3] == b'+' && b[i + 4] == b']');
            if valid_close {
                let prov = match &code {
                    b"RD" => Some("realdebrid"),
                    b"TB" => Some("torbox"),
                    b"AD" => Some("alldebrid"),
                    b"PM" => Some("premiumize"),
                    b"ED" => Some("easydebrid"),
                    b"DL" => Some("debridlink"),
                    b"OC" => Some("offcloud"),
                    _ => None,
                };
                if prov.is_some() {
                    return (true, prov);
                }
            }
        }
        if c == b'/' && starts_icase(&b[i..], b"/api/debrid") && word_boundary_after(b, i + 11) {
            found_generic = true;
        }
        if word_boundary_before(b, i) && c.is_ascii_alphabetic() {
            let low = c | 0x20;
            match low {
                b'r' => {
                    if starts_icase(&b[i..], b"realdebrid") && word_boundary_after(b, i + 10) {
                        return (true, Some("realdebrid"));
                    }
                    if starts_icase(&b[i..], b"real") && i + 4 < len && is_sep(b[i + 4]) {
                        let mut k = i + 5;
                        while k < len && is_sep(b[k]) {
                            k += 1;
                        }
                        if starts_icase(&b[k..], b"debrid") && word_boundary_after(b, k + 6) {
                            return (true, Some("realdebrid"));
                        }
                    }
                    if allow_short_codes
                        && starts_icase(&b[i..], b"rd")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("realdebrid"));
                    }
                }
                b't' => {
                    if starts_icase(&b[i..], b"torbox") && word_boundary_after(b, i + 6) {
                        return (true, Some("torbox"));
                    }
                    if allow_short_codes
                        && starts_icase(&b[i..], b"tb")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("torbox"));
                    }
                }
                b'a' => {
                    if starts_icase(&b[i..], b"alldebrid") && word_boundary_after(b, i + 9) {
                        return (true, Some("alldebrid"));
                    }
                    if allow_short_codes
                        && starts_icase(&b[i..], b"ad")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("alldebrid"));
                    }
                }
                b'p' => {
                    if starts_icase(&b[i..], b"premiumize") && word_boundary_after(b, i + 10) {
                        return (true, Some("premiumize"));
                    }
                    if allow_short_codes
                        && starts_icase(&b[i..], b"pm")
                        && word_boundary_after(b, i + 2)
                    {
                        return (true, Some("premiumize"));
                    }
                }
                b'e' => {
                    if starts_icase(&b[i..], b"easydebrid") && word_boundary_after(b, i + 10) {
                        return (true, Some("easydebrid"));
                    }
                }
                b'o' => {
                    if starts_icase(&b[i..], b"offcloud") && word_boundary_after(b, i + 8) {
                        return (true, Some("offcloud"));
                    }
                }
                b'd' => {
                    if starts_icase(&b[i..], b"debrid-link") && word_boundary_after(b, i + 11) {
                        return (true, Some("debridlink"));
                    }
                    if starts_icase(&b[i..], b"debridlink") && word_boundary_after(b, i + 10) {
                        return (true, Some("debridlink"));
                    }
                    if starts_icase(&b[i..], b"debrid") && word_boundary_after(b, i + 6) {
                        found_generic = true;
                    }
                }
                _ => {}
            }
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
    size_bytes: Option<f64>,
    seeders: Option<u32>,
    source: Option<String>,
    language: Option<String>,
    is_debrid: bool,
    debrid_provider: Option<&'static str>,
    is_cached: bool,
    is_dolby_vision: bool,
    headers: Vec<(String, String)>,
    meta_score: f64,
}

/// Op #28: Single-pass Stremio stream JSON parser + `MetaAcc` extraction + URL scheme validation
/// + proxyHeaders sanitization + URL deduplication + quality/seeders sorting + top-K truncation.
pub fn parse_stremio_streams_batch_core(
    streams_json: &str,
    addon_host: &str,
    limit: Option<u32>,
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
    let mut i = skip_json_ws(b, 0);
    if i >= len {
        return "[]".to_string();
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(256);

    // Accept either a raw `[...]` array or a Stremio response object `{"streams":[...]}`
    if b[i] == b'{' {
        i = skip_json_ws(b, i + 1);
        let mut found_arr = false;
        while i < len {
            if b[i] != b'"' {
                break;
            }
            let (k_opt, after_k) = match scan_json_string(json, i, &mut key_scratch) {
                Some(v) => v,
                None => break,
            };
            let is_streams = k_opt.unwrap_or(key_scratch.as_str()) == "streams";
            i = skip_json_ws(b, after_k);
            if i >= len || b[i] != b':' {
                break;
            }
            i = skip_json_ws(b, i + 1);
            if i >= len {
                break;
            }
            if is_streams && b[i] == b'[' {
                found_arr = true;
                break;
            }
            match skip_json_value(b, i) {
                Some(after_v) => i = skip_json_ws(b, after_v),
                None => break,
            }
            if i < len && b[i] == b',' {
                i = skip_json_ws(b, i + 1);
            } else {
                break;
            }
        }
        if !found_arr {
            return "[]".to_string();
        }
    }

    if i >= len || b[i] != b'[' {
        return "[]".to_string();
    }

    let addon_host_trimmed = addon_host.trim();
    let mut seen_urls: HashSet<String> = HashSet::with_capacity(64);
    let mut parsed: Vec<ParsedBatchStream> = Vec::with_capacity(cap.min(64));
    let mut scanned = 0usize;

    i = skip_json_ws(b, i + 1);
    while i < len && b[i] != b']' && scanned < MAX_STREMIO_INPUT_ITEMS {
        scanned += 1;
        if b[i] == b'{' {
            let mut url = String::new();
            let mut name = String::new();
            let mut title = String::new();
            let mut description = String::new();
            let mut headers: Vec<(String, String)> = Vec::new();
            let mut obj_closed = false;

            i = skip_json_ws(b, i + 1);
            while i < len {
                if b[i] == b'}' {
                    i += 1;
                    obj_closed = true;
                    break;
                }
                if b[i] != b'"' {
                    break;
                }
                let (k_opt, after_k) = match scan_json_string(json, i, &mut key_scratch) {
                    Some(v) => v,
                    None => break,
                };
                let field_id: u8 = match k_opt.unwrap_or(key_scratch.as_str()) {
                    "url" => 1,
                    "name" => 2,
                    "title" => 3,
                    "description" => 4,
                    "behaviorHints" => 5,
                    _ => 0,
                };
                i = skip_json_ws(b, after_k);
                if i >= len || b[i] != b':' {
                    break;
                }
                i = skip_json_ws(b, i + 1);
                if i >= len {
                    break;
                }
                if matches!(field_id, 1..=4) && b[i] == b'"' {
                    let (v_opt, after_v) = match scan_json_string(json, i, &mut val_scratch) {
                        Some(v) => v,
                        None => break,
                    };
                    let val = v_opt.unwrap_or(val_scratch.as_str()).trim();
                    match field_id {
                        1 => {
                            url.clear();
                            url.push_str(val);
                        }
                        2 => {
                            name.clear();
                            name.push_str(val);
                        }
                        3 => {
                            title.clear();
                            title.push_str(val);
                        }
                        4 => {
                            description.clear();
                            description.push_str(val);
                        }
                        _ => {}
                    }
                    i = skip_json_ws(b, after_v);
                } else if field_id == 5 && b[i] == b'{' {
                    match parse_behavior_hints_headers(
                        json,
                        i,
                        &mut key_scratch,
                        &mut val_scratch,
                        &mut headers,
                    ) {
                        Some(after_v) => i = skip_json_ws(b, after_v),
                        None => break,
                    }
                } else {
                    match skip_json_value(b, i) {
                        Some(after_v) => i = skip_json_ws(b, after_v),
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

            if is_valid_http_url(&url) && seen_urls.insert(url.clone()) {
                let effective_title = if !title.is_empty() {
                    title
                } else {
                    description
                };
                let meta = parse_stream_meta_core(&name, &effective_title, Some(&url));
                let (is_debrid, debrid_provider) =
                    detect_debrid_fields(&name, &effective_title, &url, addon_host_trimmed);
                let quality: &'static str = match meta.height {
                    2160 => "4K",
                    1440 => "1440p",
                    1080 => "1080p",
                    720 => "720p",
                    480 => "480p",
                    360 => "360p",
                    _ => "Auto",
                };
                let source = meta.source.or_else(|| {
                    if addon_host_trimmed.is_empty() {
                        None
                    } else {
                        Some(addon_host_trimmed.to_string())
                    }
                });
                let language = if meta.languages.is_empty() {
                    None
                } else {
                    Some(meta.languages.join(", "))
                };
                let is_dolby_vision = meta.hdr.as_deref() == Some("DV");
                let orig_idx = parsed.len();
                parsed.push(ParsedBatchStream {
                    orig_idx,
                    url,
                    title: effective_title,
                    name,
                    quality,
                    quality_rank: meta.height,
                    codec: meta.codec,
                    hdr: meta.hdr,
                    audio: meta.audio,
                    size_bytes: meta.size_bytes,
                    seeders: meta.seeders,
                    source,
                    language,
                    is_debrid,
                    debrid_provider,
                    is_cached: meta.cached,
                    is_dolby_vision,
                    headers,
                    meta_score: meta.score,
                });
            }
        } else {
            match skip_json_value(b, i) {
                Some(after_v) => i = after_v,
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
        push_json_str(&mut out, &item.url);
        out.push_str(",\"title\":");
        push_json_str(&mut out, &item.title);
        out.push_str(",\"name\":");
        push_json_str(&mut out, &item.name);
        out.push_str(",\"quality\":");
        push_json_str(&mut out, item.quality);
        out.push_str(",\"qualityRank\":");
        push_json_f64(&mut out, item.quality_rank as f64);
        out.push_str(",\"codec\":");
        push_json_opt_str(&mut out, item.codec.as_deref());
        out.push_str(",\"hdr\":");
        push_json_opt_str(&mut out, item.hdr.as_deref());
        out.push_str(",\"audio\":");
        push_json_opt_str(&mut out, item.audio.as_deref());
        out.push_str(",\"sizeBytes\":");
        match item.size_bytes {
            Some(sz) => push_json_f64(&mut out, sz),
            None => out.push_str("null"),
        }
        out.push_str(",\"seeders\":");
        match item.seeders {
            Some(s) => push_json_f64(&mut out, s as f64),
            None => out.push_str("null"),
        }
        out.push_str(",\"source\":");
        push_json_opt_str(&mut out, item.source.as_deref());
        out.push_str(",\"language\":");
        push_json_opt_str(&mut out, item.language.as_deref());
        out.push_str(",\"isDebrid\":");
        out.push_str(if item.is_debrid { "true" } else { "false" });
        out.push_str(",\"debridProvider\":");
        push_json_opt_str(&mut out, item.debrid_provider);
        out.push_str(",\"isCached\":");
        out.push_str(if item.is_cached { "true" } else { "false" });
        out.push_str(",\"isDolbyVision\":");
        out.push_str(if item.is_dolby_vision {
            "true"
        } else {
            "false"
        });
        out.push_str(",\"headers\":{");
        for (hi, (hk, hv)) in item.headers.iter().enumerate() {
            if hi > 0 {
                out.push(',');
            }
            push_json_str(&mut out, hk);
            out.push(':');
            push_json_str(&mut out, hv);
        }
        out.push_str("}}");
    }
    out.push(']');
    out
}

#[cfg(not(test))]
#[napi(js_name = "parseStremioStreamsBatchNative")]
pub fn parse_stremio_streams_batch_native(
    streams_json: String,
    addon_host: String,
    limit: Option<u32>,
) -> String {
    parse_stremio_streams_batch_core(&streams_json, &addon_host, limit)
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
        return acc.height;
    }
    if trimmed.contains("3840x2160") {
        2160
    } else if trimmed.contains("2560x1440") {
        1440
    } else if trimmed.contains("1920x1080") {
        1080
    } else if trimmed.contains("1280x720") {
        720
    } else {
        0
    }
}

fn parse_score_profile(profile_json: &str) -> ScoreProfile {
    let mut prof = ScoreProfile::default();
    let json = profile_json
        .strip_prefix('\u{feff}')
        .unwrap_or(profile_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_json_ws(b, 0);
    if i >= len || b[i] != b'{' {
        return prof;
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(64);
    let mut explicit_prefer_debrid = false;
    let mut prefer_cached_debrid_opt: Option<bool> = None;

    i = skip_json_ws(b, i + 1);
    while i < len {
        if b[i] != b'"' {
            break;
        }
        let (k_opt, after_k) = match scan_json_string(json, i, &mut key_scratch) {
            Some(v) => v,
            None => break,
        };
        let key = k_opt.unwrap_or(key_scratch.as_str()).to_string();
        i = skip_json_ws(b, after_k);
        if i >= len || b[i] != b':' {
            break;
        }
        i = skip_json_ws(b, i + 1);
        if i >= len {
            break;
        }
        let next_pos = match key.as_str() {
            "maxResolution" | "maxQuality" => {
                if b[i] == b'"' {
                    if let Some((v_opt, after_v)) = scan_json_string(json, i, &mut val_scratch) {
                        let h = parse_height_str(v_opt.unwrap_or(val_scratch.as_str()));
                        if h > 0 {
                            prof.max_resolution = h;
                        }
                        Some(after_v)
                    } else {
                        None
                    }
                } else if let Some((v, after_v)) = scan_json_number(json, i) {
                    if v > 0.0 {
                        prof.max_resolution = v.round() as u32;
                    }
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferHdr" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.prefer_hdr = v;
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferDolbyVision" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.prefer_dolby_vision = v;
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "avoidDolbyVision" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.avoid_dolby_vision = v;
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferCached" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.prefer_cached = v;
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferCachedDebrid" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.prefer_cached = v;
                    prefer_cached_debrid_opt = Some(v);
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferDebrid" => {
                if let Some((v, after_v)) = scan_json_bool(b, i) {
                    prof.prefer_debrid = v;
                    explicit_prefer_debrid = true;
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "maxSizeGb" => {
                if let Some((v, after_v)) = scan_json_number(json, i) {
                    if v > 0.0 {
                        prof.max_size_gb = v;
                    }
                    Some(after_v)
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferredAudio" | "preferAudio" => {
                if b[i] == b'"' {
                    if let Some((v_opt, after_v)) = scan_json_string(json, i, &mut val_scratch) {
                        let raw = v_opt.unwrap_or(val_scratch.as_str()).trim();
                        if let Some(ar) = parse_audio_codec_rank(raw) {
                            prof.prefer_audio_codec = Some(ar);
                        } else if let Some(code) = normalize_lang_code(raw) {
                            if !prof.target_langs.contains(&code) {
                                prof.target_langs.push(code);
                            }
                        }
                        Some(after_v)
                    } else {
                        None
                    }
                } else {
                    skip_json_value(b, i)
                }
            }
            "preferredLanguages" => {
                if b[i] == b'[' {
                    let mut raw_langs = Vec::new();
                    if let Some(after_v) =
                        scan_json_string_array(json, i, &mut val_scratch, &mut raw_langs)
                    {
                        for rl in raw_langs {
                            if let Some(code) = normalize_lang_code(&rl) {
                                if !prof.target_langs.contains(&code) {
                                    prof.target_langs.push(code);
                                }
                            }
                        }
                        Some(after_v)
                    } else {
                        None
                    }
                } else {
                    skip_json_value(b, i)
                }
            }
            _ => skip_json_value(b, i),
        };
        let Some(after_v) = next_pos else { break };
        i = skip_json_ws(b, after_v);
        if i < len && b[i] == b',' {
            i = skip_json_ws(b, i + 1);
        } else {
            break;
        }
    }

    if !explicit_prefer_debrid {
        if let Some(v) = prefer_cached_debrid_opt {
            prof.prefer_debrid = v;
        }
    }
    prof
}

#[derive(Default)]
struct CandidateInput {
    url: String,
    label: String,
    name: String,
    title: String,
    quality: String,
    quality_height: Option<u32>,
    source: String,
    provider: String,
    hdr: Option<u8>,
    codec: Option<u8>,
    audio: Option<u8>,
    source_tag: Option<u8>,
    cached: Option<bool>,
    is_debrid: Option<bool>,
    is_dolby_vision: Option<bool>,
    size_bytes: Option<f64>,
    size_label: String,
    seeders: Option<u32>,
    probe_ms: Option<f64>,
    languages: Vec<String>,
    has_explicit_meta: bool,
}

fn parse_candidate_meta_obj(
    json: &str,
    pos: usize,
    key_scratch: &mut String,
    val_scratch: &mut String,
    cand: &mut CandidateInput,
) -> Option<usize> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'{' {
        return skip_json_value(b, pos);
    }
    let mut i = skip_json_ws(b, pos + 1);
    while i < len {
        if b[i] == b'}' {
            return Some(i + 1);
        }
        if b[i] != b'"' {
            return None;
        }
        let (k_opt, after_k) = scan_json_string(json, i, key_scratch)?;
        let key = k_opt.unwrap_or(key_scratch.as_str()).to_string();
        i = skip_json_ws(b, after_k);
        if i >= len || b[i] != b':' {
            return None;
        }
        i = skip_json_ws(b, i + 1);
        if i >= len {
            return None;
        }
        let after_v = match key.as_str() {
            "hdr" if b[i] == b'"' => {
                let (v_opt, av) = scan_json_string(json, i, val_scratch)?;
                if let Some(r) = parse_hdr_rank(v_opt.unwrap_or(val_scratch.as_str())) {
                    cand.hdr = Some(r);
                }
                av
            }
            "codec" if b[i] == b'"' => {
                let (v_opt, av) = scan_json_string(json, i, val_scratch)?;
                if let Some(r) = parse_codec_rank(v_opt.unwrap_or(val_scratch.as_str())) {
                    cand.codec = Some(r);
                }
                av
            }
            "audio" if b[i] == b'"' => {
                let (v_opt, av) = scan_json_string(json, i, val_scratch)?;
                if let Some(r) = parse_audio_codec_rank(v_opt.unwrap_or(val_scratch.as_str())) {
                    cand.audio = Some(r);
                }
                av
            }
            "source" if b[i] == b'"' => {
                let (v_opt, av) = scan_json_string(json, i, val_scratch)?;
                if let Some(r) = parse_source_rank(v_opt.unwrap_or(val_scratch.as_str())) {
                    cand.source_tag = Some(r);
                }
                av
            }
            "cached" => {
                if let Some((v, av)) = scan_json_bool(b, i) {
                    cand.cached = Some(v);
                    av
                } else {
                    skip_json_value(b, i)?
                }
            }
            "sizeBytes" => {
                if let Some((v, av)) = scan_json_number(json, i) {
                    if v > 0.0 {
                        cand.size_bytes = Some(v);
                    }
                    av
                } else {
                    skip_json_value(b, i)?
                }
            }
            "sizeLabel" if b[i] == b'"' => {
                let (v_opt, av) = scan_json_string(json, i, val_scratch)?;
                cand.size_label.clear();
                cand.size_label
                    .push_str(v_opt.unwrap_or(val_scratch.as_str()));
                av
            }
            "languages" if b[i] == b'[' => {
                scan_json_string_array(json, i, val_scratch, &mut cand.languages)?
            }
            _ => skip_json_value(b, i)?,
        };
        i = skip_json_ws(b, after_v);
        if i < len && b[i] == b',' {
            i = skip_json_ws(b, i + 1);
        } else if i < len && b[i] == b'}' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
}

fn collect_candidate_langs(
    explicit_langs: &[String],
    parsed_langs: &[String],
    text_sources: &[&str],
) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(8);
    let mut push_unique = |code: String| {
        if !out.contains(&code) {
            out.push(code);
        }
    };
    let src_list = if !explicit_langs.is_empty() {
        explicit_langs
    } else {
        parsed_langs
    };
    for raw in src_list {
        for part in raw.split([',', ';', '/']) {
            if let Some(code) = normalize_lang_code(part) {
                push_unique(code);
            }
        }
    }
    for &txt in text_sources {
        if txt.is_empty() {
            continue;
        }
        let folded = fold_latin_lower(txt);
        for tok in folded.split(|c: char| !c.is_ascii_alphanumeric()) {
            if tok.is_empty() {
                continue;
            }
            if let Some(code) = map_audio_lang_token(tok, false) {
                push_unique(code.to_string());
            }
        }
    }
    out
}

struct RankedStream {
    index: usize,
    score: f64,
    disqualified: bool,
    reasons: Vec<&'static str>,
}

fn score_single_candidate(
    idx: usize,
    cand: &CandidateInput,
    profile: &ScoreProfile,
) -> RankedStream {
    let explicit_height: Option<u32> = cand.quality_height.or_else(|| {
        let from_q = parse_height_str(&cand.quality);
        (from_q > 0).then_some(from_q)
    });

    // Combine slices cleanly using MetaAcc (mirrors `scoreStreamForProfile` in @easyplay/core:
    // skip text metadata parsing when an explicit `meta` object and height are already supplied).
    let (parsed_meta, extra_h) = if !cand.has_explicit_meta || explicit_height.is_none() {
        let mut acc = MetaAcc::new();
        for s in [
            cand.label.as_str(),
            cand.name.as_str(),
            cand.title.as_str(),
            cand.quality.as_str(),
            cand.source.as_str(),
            cand.provider.as_str(),
            cand.url.as_str(),
        ] {
            if !s.is_empty() {
                acc.scan_slice(s);
            }
        }
        // Check WxH dimensions (e.g. 3840x2160, 1920x1080) & underscore-separated tags
        let mut eh = 0u32;
        for s in [
            cand.label.as_str(),
            cand.name.as_str(),
            cand.title.as_str(),
            cand.quality.as_str(),
            cand.url.as_str(),
        ] {
            if s.contains("3840x2160") {
                eh = eh.max(2160);
            } else if s.contains("2560x1440") {
                eh = eh.max(1440);
            } else if s.contains("1920x1080") {
                eh = eh.max(1080);
            } else if s.contains("1280x720") {
                eh = eh.max(720);
            }
            if s.contains('_') {
                let replaced = s.replace('_', " ");
                acc.scan_slice(&replaced);
            }
        }
        (Some(acc.finish()), eh)
    } else {
        (None, 0u32)
    };

    let height: u32 = explicit_height.unwrap_or_else(|| {
        let parsed_h = parsed_meta.as_ref().map_or(0, |m| m.height);
        parsed_h.max(extra_h)
    });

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
            let pm = parsed_meta.as_ref();
            let hdr = if cand.is_dolby_vision == Some(true) {
                3
            } else if let Some(h) = cand.hdr {
                h
            } else {
                match pm.and_then(|m| m.hdr.as_deref()) {
                    Some("DV") => 3,
                    Some("HDR10+") => 2,
                    Some("HDR") => 1,
                    _ => 0,
                }
            };
            let codec = cand.codec.unwrap_or_else(|| {
                let name = pm.and_then(|m| m.codec.as_deref());
                match name {
                    Some("HEVC") => 3,
                    Some("AV1") => 2,
                    Some("AVC") => 1,
                    _ => 0,
                }
            });
            let audio = cand.audio.unwrap_or_else(|| {
                let name = pm.and_then(|m| m.audio.as_deref());
                match name {
                    Some("Atmos") => 7,
                    Some("TrueHD") => 6,
                    Some("DTS-HD") => 5,
                    Some("DTS") => 4,
                    Some("EAC3") => 3,
                    Some("AC3") => 2,
                    Some("AAC") => 1,
                    _ => 0,
                }
            });
            let explicit_src = cand.source_tag.or_else(|| parse_source_rank(&cand.source));
            let source = explicit_src.unwrap_or_else(|| {
                let name = pm.and_then(|m| m.source.as_deref());
                match name {
                    Some("REMUX") => 5,
                    Some("BluRay") => 4,
                    Some("WEB-DL") => 3,
                    Some("WEBRip") => 2,
                    Some("HDTV") => 1,
                    _ => 0,
                }
            });
            let is_cached = cand.cached.unwrap_or_else(|| pm.is_some_and(|m| m.cached));
            let sb = cand.size_bytes.or_else(|| pm.and_then(|m| m.size_bytes));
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

    let mut reasons: Vec<&'static str> = Vec::with_capacity(8);
    let mut disqualified = false;

    let mut score: f64 = if height >= 2160 {
        reasons.push("res:2160p");
        400.0
    } else if height >= 1440 {
        reasons.push("res:1440p");
        300.0
    } else if height >= 1080 {
        reasons.push("res:1080p");
        220.0
    } else if height >= 720 {
        reasons.push("res:720p");
        120.0
    } else if height >= 480 {
        reasons.push("res:480p");
        60.0
    } else if height > 0 {
        reasons.push("res:sd");
        30.0
    } else {
        0.0
    };

    if profile.max_resolution > 0 && height > profile.max_resolution {
        score -= 450.0 + ((height - profile.max_resolution) as f64 * 0.2).round();
        disqualified = true;
        reasons.push("exceeds_max_resolution");
    }

    if profile.avoid_dolby_vision {
        if hdr_rank == 3 {
            score -= 600.0;
            disqualified = true;
            reasons.push("avoid_dolby_vision");
        } else if hdr_rank == 2 {
            score += if profile.prefer_hdr { 120.0 } else { 40.0 };
            reasons.push("hdr:HDR10+");
        } else if hdr_rank == 1 {
            score += if profile.prefer_hdr { 100.0 } else { 40.0 };
            reasons.push("hdr:HDR");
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
            reasons.push("hdr:DV");
        } else if hdr_rank == 2 && profile.prefer_hdr {
            score += 60.0;
            reasons.push("hdr:HDR10+");
        } else if hdr_rank == 1 && profile.prefer_hdr {
            score += 50.0;
            reasons.push("hdr:HDR");
        }
    } else {
        score += if hdr_rank > 0 { -25.0 } else { 25.0 };
    }

    if profile.prefer_cached && cached {
        score += 220.0;
        reasons.push("cached");
    }

    if profile.prefer_debrid && is_debrid {
        score += 180.0;
        reasons.push("debrid");
    }

    if profile.max_size_gb > 0.0 {
        if let Some(sb) = size_bytes {
            if sb.is_finite() && sb > 0.0 {
                let size_gb = sb / BYTES_PER_GB;
                if size_gb > profile.max_size_gb {
                    let excess_ratio = (size_gb - profile.max_size_gb) / profile.max_size_gb;
                    score -= 350.0 + (excess_ratio * 150.0).round().min(350.0);
                    disqualified = true;
                    reasons.push("exceeds_max_size");
                }
            }
        }
    }

    if !profile.target_langs.is_empty() {
        let parsed_langs: &[String] = match (cand.has_explicit_meta, parsed_meta.as_ref()) {
            (false, Some(m)) => m.languages.as_slice(),
            _ => &[],
        };
        let stream_langs = collect_candidate_langs(
            &cand.languages,
            parsed_langs,
            &[&cand.label, &cand.name, &cand.title],
        );
        let direct_hit = profile
            .target_langs
            .iter()
            .any(|tl| stream_langs.iter().any(|sl| sl == tl));
        if direct_hit {
            score += 160.0;
            reasons.push("preferred_language");
        } else {
            let wants_dual_multi = profile
                .target_langs
                .iter()
                .any(|tl| tl.as_str() == "DUAL" || tl.as_str() == "MULTI");
            if !wants_dual_multi
                && stream_langs
                    .iter()
                    .any(|sl| sl.as_str() == "DUAL" || sl.as_str() == "MULTI")
            {
                score += 35.0;
                reasons.push("multi_audio");
            }
        }
    }

    score += match source_rank {
        5 => {
            reasons.push("source:REMUX");
            40.0
        }
        4 => {
            reasons.push("source:BluRay");
            30.0
        }
        3 => {
            reasons.push("source:WEB-DL");
            25.0
        }
        2 => {
            reasons.push("source:WEBRip");
            15.0
        }
        1 => {
            reasons.push("source:HDTV");
            10.0
        }
        _ => 0.0,
    };

    score += match audio_rank {
        7 => {
            reasons.push("audio:Atmos");
            25.0
        }
        6 => {
            reasons.push("audio:TrueHD");
            20.0
        }
        5 => {
            reasons.push("audio:DTS-HD");
            18.0
        }
        4 => {
            reasons.push("audio:DTS");
            14.0
        }
        3 => {
            reasons.push("audio:EAC3");
            12.0
        }
        2 => {
            reasons.push("audio:AC3");
            8.0
        }
        1 => {
            reasons.push("audio:AAC");
            4.0
        }
        _ => 0.0,
    };

    if let Some(pref_aud) = profile.prefer_audio_codec {
        if audio_rank == pref_aud && pref_aud > 0 {
            score += 30.0;
            reasons.push("preferred_audio");
        }
    }

    score += match codec_rank {
        2 => {
            reasons.push("codec:AV1");
            12.0
        }
        3 => {
            reasons.push("codec:HEVC");
            10.0
        }
        1 => {
            reasons.push("codec:AVC");
            6.0
        }
        _ => 0.0,
    };

    if let Some(s) = cand.seeders {
        if s > 0 {
            score += (s.min(200) as f64) * 0.25;
        }
    }

    if let Some(ms) = cand.probe_ms {
        if ms.is_finite() && ms > 0.0 {
            score += ((2000.0 - ms.clamp(0.0, 2000.0)) / 40.0).round();
            if ms <= 400.0 {
                reasons.push("fast_probe");
            }
        }
    }

    RankedStream {
        index: idx,
        score,
        disqualified,
        reasons,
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
    let mut i = skip_json_ws(b, 0);
    if i >= len || b[i] != b'[' {
        return "[]".to_string();
    }

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(256);
    let mut ranked: Vec<RankedStream> = Vec::with_capacity(32);

    i = skip_json_ws(b, i + 1);
    let mut idx = 0usize;
    while i < len && b[i] != b']' && idx < MAX_STREMIO_INPUT_ITEMS {
        if b[i] == b'{' {
            let mut cand = CandidateInput::default();
            let mut obj_closed = false;
            i = skip_json_ws(b, i + 1);
            while i < len {
                if b[i] == b'}' {
                    i += 1;
                    obj_closed = true;
                    break;
                }
                if b[i] != b'"' {
                    break;
                }
                let (k_opt, after_k) = match scan_json_string(json, i, &mut key_scratch) {
                    Some(v) => v,
                    None => break,
                };
                let key = k_opt.unwrap_or(key_scratch.as_str()).to_string();
                i = skip_json_ws(b, after_k);
                if i >= len || b[i] != b':' {
                    break;
                }
                i = skip_json_ws(b, i + 1);
                if i >= len {
                    break;
                }
                let next_pos =
                    match key.as_str() {
                        "url" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                cand.url = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            })
                        }
                        "label" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                cand.label = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            })
                        }
                        "name" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                cand.name = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            })
                        }
                        "title" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                cand.title = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            })
                        }
                        "quality" => {
                            if b[i] == b'"' {
                                scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                    cand.quality = v.unwrap_or(val_scratch.as_str()).to_string();
                                    av
                                })
                            } else if let Some((v, av)) = scan_json_number(json, i) {
                                if v > 0.0 {
                                    cand.quality_height = Some(v.round() as u32);
                                }
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "qualityHeight" | "qualityRank" => {
                            if let Some((v, av)) = scan_json_number(json, i) {
                                if v > 0.0 {
                                    cand.quality_height = Some(v.round() as u32);
                                }
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "source" if b[i] == b'"' => scan_json_string(json, i, &mut val_scratch)
                            .map(|(v, av)| {
                                let s = v.unwrap_or(val_scratch.as_str());
                                cand.source = s.to_string();
                                av
                            }),
                        "provider" | "debridProvider" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                cand.provider = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            })
                        }
                        "hdr" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                if let Some(r) = parse_hdr_rank(v.unwrap_or(val_scratch.as_str())) {
                                    cand.hdr = Some(r);
                                }
                                av
                            })
                        }
                        "codec" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                if let Some(r) = parse_codec_rank(v.unwrap_or(val_scratch.as_str()))
                                {
                                    cand.codec = Some(r);
                                }
                                av
                            })
                        }
                        "audio" if b[i] == b'"' => {
                            scan_json_string(json, i, &mut val_scratch).map(|(v, av)| {
                                if let Some(r) =
                                    parse_audio_codec_rank(v.unwrap_or(val_scratch.as_str()))
                                {
                                    cand.audio = Some(r);
                                }
                                av
                            })
                        }
                        "sizeBytes" => {
                            if let Some((v, av)) = scan_json_number(json, i) {
                                if v > 0.0 {
                                    cand.size_bytes = Some(v);
                                }
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "sizeLabel" if b[i] == b'"' => scan_json_string(json, i, &mut val_scratch)
                            .map(|(v, av)| {
                                cand.size_label = v.unwrap_or(val_scratch.as_str()).to_string();
                                av
                            }),
                        "seeders" => {
                            if let Some((v, av)) = scan_json_number(json, i) {
                                if v >= 0.0 {
                                    cand.seeders = Some(v.round().min(u32::MAX as f64) as u32);
                                }
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "probeMs" => {
                            if let Some((v, av)) = scan_json_number(json, i) {
                                cand.probe_ms = Some(v);
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "isDebrid" => {
                            if let Some((v, av)) = scan_json_bool(b, i) {
                                cand.is_debrid = Some(v);
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "isCached" | "cached" => {
                            if let Some((v, av)) = scan_json_bool(b, i) {
                                cand.cached = Some(v);
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "isDolbyVision" => {
                            if let Some((v, av)) = scan_json_bool(b, i) {
                                cand.is_dolby_vision = Some(v);
                                Some(av)
                            } else {
                                skip_json_value(b, i)
                            }
                        }
                        "language" if b[i] == b'"' => scan_json_string(json, i, &mut val_scratch)
                            .map(|(v, av)| {
                                let s = v.unwrap_or(val_scratch.as_str()).trim();
                                if !s.is_empty() {
                                    cand.languages.push(s.to_string());
                                }
                                av
                            }),
                        "languages" if b[i] == b'[' => {
                            scan_json_string_array(json, i, &mut val_scratch, &mut cand.languages)
                        }
                        "meta" if b[i] == b'{' => {
                            cand.has_explicit_meta = true;
                            parse_candidate_meta_obj(
                                json,
                                i,
                                &mut key_scratch,
                                &mut val_scratch,
                                &mut cand,
                            )
                        }
                        _ => skip_json_value(b, i),
                    };
                let Some(after_v) = next_pos else { break };
                i = skip_json_ws(b, after_v);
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
            ranked.push(score_single_candidate(idx, &cand, &profile));
            idx += 1;
        } else {
            match skip_json_value(b, i) {
                Some(after_v) => {
                    ranked.push(RankedStream {
                        index: idx,
                        score: -10_000.0,
                        disqualified: true,
                        reasons: vec!["invalid_candidate"],
                    });
                    idx += 1;
                    i = after_v;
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

    ranked.sort_by(|a, b| {
        let ord = b.score.total_cmp(&a.score);
        ord.then_with(|| a.index.cmp(&b.index))
    });

    let mut out = String::with_capacity(ranked.len().saturating_mul(96).saturating_add(4));
    out.push('[');
    for (pos_i, item) in ranked.iter().enumerate() {
        if pos_i > 0 {
            out.push(',');
        }
        out.push_str("{\"index\":");
        push_json_f64(&mut out, item.index as f64);
        out.push_str(",\"score\":");
        push_json_f64(&mut out, item.score);
        out.push_str(",\"disqualified\":");
        out.push_str(if item.disqualified { "true" } else { "false" });
        out.push_str(",\"reasons\":[");
        for (ri, &r) in item.reasons.iter().enumerate() {
            if ri > 0 {
                out.push(',');
            }
            push_json_str(&mut out, r);
        }
        out.push_str("]}");
    }
    out.push(']');
    out
}

#[cfg(not(test))]
#[napi(js_name = "scoreRankStreamsNative")]
pub fn score_rank_streams_native(candidates_json: String, profile_json: String) -> String {
    score_rank_streams_core(&candidates_json, &profile_json)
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
}
