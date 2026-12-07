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
                if matches!(
                    &code,
                    b"RD" | b"TB" | b"AD" | b"PM" | b"ED" | b"DL" | b"OC"
                ) {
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
                    let unit_info: Option<(bool, usize)> =
                        if starts_icase(&b[u_pos..], b"gib") && word_boundary_after(b, u_pos + 3) {
                            Some((true, u_pos + 3))
                        } else if starts_icase(&b[u_pos..], b"mib") && word_boundary_after(b, u_pos + 3) {
                            Some((false, u_pos + 3))
                        } else if starts_icase(&b[u_pos..], b"gb") && word_boundary_after(b, u_pos + 2) {
                            Some((true, u_pos + 2))
                        } else if starts_icase(&b[u_pos..], b"mb") && word_boundary_after(b, u_pos + 2) {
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
                    if ends_word {
                        if eq_icase(tok, b"bluray")
                            || eq_icase(tok, b"bdrip")
                            || eq_icase(tok, b"brrip")
                        {
                            self.set_source(4);
                        } else if eq_icase(tok, b"blu")
                            && next_char == b'-'
                            && starts_icase(&b[tok_end + 1..], b"ray")
                            && word_boundary_after(b, tok_end + 4)
                        {
                            self.set_source(4);
                        }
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
                        } else if k < len
                            && (b[k] | 0x20) == b'x'
                            && word_boundary_after(b, k + 1)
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
                            if after_ac < len
                                && b[after_ac] == b'3'
                                && word_boundary_after(b, after_ac + 1)
                            {
                                self.set_audio(3);
                            } else if after_ac + 1 < len
                                && b[after_ac] == b'-'
                                && b[after_ac + 1] == b'3'
                                && word_boundary_after(b, after_ac + 2)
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
                b'x' => {
                    if ends_word {
                        if eq_icase(tok, b"x265") {
                            self.set_codec(3);
                        } else if eq_icase(tok, b"x264") {
                            self.set_codec(1);
                        }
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
            if (nxt == b'u' || nxt == b'U')
                && i + 5 < len
                && starts_icase(&b[i + 2..], b"002f")
            {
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
fn parse_js_quoted_string<'a>(s: &'a str, pos: usize, max_len: usize) -> Option<(&'a str, usize)> {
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
        let expected_params = [b'p', b'a', b'c', b'k', b'e'];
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
    if starts_icase(rest, b".m3u8") {
        Some(dot + 5)
    } else if starts_icase(rest, b".webm") {
        Some(dot + 5)
    } else if starts_icase(rest, b".mpd") {
        Some(dot + 4)
    } else if starts_icase(rest, b".mp4") {
        Some(dot + 4)
    } else if starts_icase(rest, b".mkv") {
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
    for i in 0..len {
        if b[i] == b'.' {
            if let Some(end) = match_media_ext(b, i, true) {
                if end == len || b[end] == b'?' {
                    return true;
                }
            }
        } else if b[i] == b'/' {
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
    let clean: std::borrow::Cow<'_, str> = if trimmed.contains("\\/") || trimmed.contains("&amp;") || trimmed.contains("&AMP;") {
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
    if starts_icase(cb, b"http://") || starts_icase(cb, b"https://") {
        if !seen.contains(clean.as_ref()) {
            let owned = clean.into_owned();
            seen.insert(owned.clone());
            out.push(owned);
        }
    }
}

fn extract_media_recursive(
    html: &str,
    base_url: &str,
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
                    let scheme_end = if (b[i + 4] | 0x20) == b's' { i + 8 } else { i + 7 };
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
                                                let val = &tag_slice[q_pos + 1..q_pos + 1 + end_rel];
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
            b'a' | b'A' => {
                if atob_count < 16 && i + 22 < len && starts_icase(&b[i..], b"atob(") {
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
                                    if (starts_icase(db, b"http://")
                                        || starts_icase(db, b"https://"))
                                        && db.len() <= 500
                                        && !db.iter().any(|&c| is_url_stop(c))
                                    {
                                        let mut has_ext = false;
                                        for idx in 8..db.len() {
                                            if db[idx] == b'.'
                                                && match_media_ext(db, idx, false).is_some()
                                            {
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
            extract_media_recursive(&doc, base_url, parsed_base, depth + 1, seen, out, scratch);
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

        let m2 = parse_stream_meta_core(
            "⚡ Comet 1080p",
            "WEB-DL HDR10+ AV1 DDP 5.1 2.4GB",
            None,
        );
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
        assert!(urls.contains(&"https://cdn.packed/v/master.m3u8".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://cdn.enc.test/stream/hd.m3u8?tok=abc".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://cdn.b64.test/live/index.m3u8".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://cdn.json.test/hls/play".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://origin.test/rel/live.mpd?k=1".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://cdn.mkv.test/video/movie.mkv".to_string()), "{:?}", urls);
        assert!(urls.contains(&"https://cdn.srcdoc.test/clip.mp4".to_string()), "{:?}", urls);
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
            urls.iter().any(|u| u.starts_with("https://cdn.utf8.test/live/index.m3u8?name=")),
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
        assert!(out.contains("https://cdn.test/日本語/stream.m3u8"), "got {out}");
        assert_eq!(unpack_dean_edwards_core("eval(function(p,a,c,k,e,d){unclosed", 4), "");
    }
}
