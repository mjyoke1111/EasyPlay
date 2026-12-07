//! Zero-regex single-pass SRT & ASS/SSA -> WebVTT converters and WebVTT cue parser.
//!
//! - `srtToVttNative` / `assToVttNative`: exact parity with `packages/core/src/parsers.ts`.
//! - `parseVttNative`: zero-regex WebVTT cue timestamp parser (`HH:MM:SS.mmm` and `MM:SS.mmm`).

use crate::subsync::Cue;

#[cfg(not(test))]
use napi_derive::napi;

#[inline(always)]
fn is_js_trim_char(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

#[inline(always)]
fn is_bare_digits_line(b: &[u8]) -> bool {
    let mut i = 0usize;
    let len = b.len();
    while i < len && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    let digits_start = i;
    while i < len && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return false;
    }
    while i < len && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    i == len
}

/// Check if line starts with `[ \t]*\d{2}:\d{2}:\d{2}[,.]\d{3}[ \t]*-->`.
#[inline(always)]
fn is_srt_timing_line(b: &[u8]) -> bool {
    let mut i = 0usize;
    let len = b.len();
    while i < len && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    if i + 15 > len {
        return false;
    }
    if !(b[i].is_ascii_digit()
        && b[i + 1].is_ascii_digit()
        && b[i + 2] == b':'
        && b[i + 3].is_ascii_digit()
        && b[i + 4].is_ascii_digit()
        && b[i + 5] == b':'
        && b[i + 6].is_ascii_digit()
        && b[i + 7].is_ascii_digit()
        && (b[i + 8] == b',' || b[i + 8] == b'.')
        && b[i + 9].is_ascii_digit()
        && b[i + 10].is_ascii_digit()
        && b[i + 11].is_ascii_digit())
    {
        return false;
    }
    i += 12;
    while i < len && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    i + 3 <= len && &b[i..i + 3] == b"-->"
}

/// Find next line span `(line_start, line_end, next_pos)` splitting on `\r\n`, `\n`, or `\r`.
#[inline(always)]
fn next_line_span(bytes: &[u8], pos: usize) -> Option<(usize, usize, usize)> {
    let len = bytes.len();
    if pos > len {
        return None;
    }
    let mut i = pos;
    while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
        i += 1;
    }
    let next = if i >= len {
        len + 1 // sentinel: no more lines
    } else if bytes[i] == b'\r' && i + 1 < len && bytes[i + 1] == b'\n' {
        i + 2
    } else {
        i + 1
    };
    Some((pos, i, next))
}

/// Push `line` replacing every `DD:DD:DD,DDD` with `DD:DD:DD.DDD`.
fn push_srt_line_convert_ts(out: &mut String, line: &str) {
    let b = line.as_bytes();
    let len = b.len();
    if len < 12 || !b.contains(&b',') {
        out.push_str(line);
        return;
    }
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i + 12 <= len {
        if b[i + 8] == b','
            && b[i + 2] == b':'
            && b[i + 5] == b':'
            && b[i].is_ascii_digit()
            && b[i + 1].is_ascii_digit()
            && b[i + 3].is_ascii_digit()
            && b[i + 4].is_ascii_digit()
            && b[i + 6].is_ascii_digit()
            && b[i + 7].is_ascii_digit()
            && b[i + 9].is_ascii_digit()
            && b[i + 10].is_ascii_digit()
            && b[i + 11].is_ascii_digit()
        {
            out.push_str(&line[copy_from..i + 8]);
            out.push('.');
            out.push_str(&line[i + 9..i + 12]);
            i += 12;
            copy_from = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&line[copy_from..]);
}

pub fn srt_to_vtt_core(srt: &str) -> String {
    let body = srt.strip_prefix('\u{feff}').unwrap_or(srt);
    let bytes = body.as_bytes();
    let mut raw_out = String::with_capacity(body.len() + 16);

    let mut pos = 0usize;
    let mut emitted_any = false;
    let mut pending_newlines = 0usize;

    while let Some((ls, le, next_pos)) = next_line_span(bytes, pos) {
        let line = &body[ls..le];
        let lb = line.as_bytes();

        // Omit bare cue-number line directly above a timing line.
        if next_pos <= bytes.len() && is_bare_digits_line(lb) {
            if let Some((nls, nle, _)) = next_line_span(bytes, next_pos) {
                if is_srt_timing_line(&bytes[nls..nle]) {
                    pos = next_pos;
                    continue;
                }
            }
        }

        if lb.is_empty() {
            if emitted_any {
                pending_newlines += 1;
            }
        } else {
            if emitted_any {
                let nls = pending_newlines.clamp(1, 2);
                for _ in 0..nls {
                    raw_out.push('\n');
                }
            }
            push_srt_line_convert_ts(&mut raw_out, line);
            emitted_any = true;
            pending_newlines = 1;
        }

        pos = next_pos;
    }

    let trimmed = raw_out.trim_matches(is_js_trim_char);
    let mut out = String::with_capacity(trimmed.len() + 8);
    out.push_str("WEBVTT\n\n");
    out.push_str(trimmed);
    out
}

#[inline]
fn starts_with_keyword_colon(s: &str, kw: &[u8]) -> Option<usize> {
    let b = s.as_bytes();
    let klen = kw.len();
    if b.len() <= klen || !b[..klen].eq_ignore_ascii_case(kw) {
        return None;
    }
    let mut i = klen;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | 0x0b | 0x0c) {
        i += 1;
    }
    if i < b.len() && b[i] == b':' {
        Some(i)
    } else {
        None
    }
}

/// Format ASS timestamp `H+:M{1,2}:S{1,2}[.:]F{1,3}` into `HH+:MM:SS.FFF`.
fn format_ass_time(raw: &str, out: &mut String) -> bool {
    let s = raw.trim();
    let b = s.as_bytes();
    let len = b.len();
    let mut i = 0usize;

    let h_start = i;
    while i < len && b[i].is_ascii_digit() {
        i += 1;
    }
    let h_end = i;
    if h_end == h_start || i >= len || b[i] != b':' {
        return false;
    }
    i += 1;

    let m_start = i;
    while i < len && b[i].is_ascii_digit() {
        i += 1;
    }
    let m_len = i - m_start;
    if !(1..=2).contains(&m_len) || i >= len || b[i] != b':' {
        return false;
    }
    let m_end = i;
    i += 1;

    let s_start = i;
    while i < len && b[i].is_ascii_digit() {
        i += 1;
    }
    let s_len = i - s_start;
    if !(1..=2).contains(&s_len) || i >= len || (b[i] != b'.' && b[i] != b':') {
        return false;
    }
    let s_end = i;
    i += 1;

    let f_start = i;
    while i < len && b[i].is_ascii_digit() {
        i += 1;
    }
    let f_len = i - f_start;
    if !(1..=3).contains(&f_len) || i != len {
        return false;
    }

    if h_end - h_start == 1 {
        out.push('0');
    }
    out.push_str(&s[h_start..h_end]);
    out.push(':');
    if m_len == 1 {
        out.push('0');
    }
    out.push_str(&s[m_start..m_end]);
    out.push(':');
    if s_len == 1 {
        out.push('0');
    }
    out.push_str(&s[s_start..s_end]);
    out.push('.');
    out.push_str(&s[f_start..len]);
    for _ in f_len..3 {
        out.push('0');
    }
    true
}

fn clean_ass_text(raw: &str, scratch: &mut String) {
    scratch.clear();
    let b = raw.as_bytes();
    let len = b.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < len {
        match b[i] {
            b'\\' if i + 1 < len => {
                let nxt = b[i + 1];
                if nxt == b'N' || nxt == b'n' {
                    if copy_from < i {
                        scratch.push_str(&raw[copy_from..i]);
                    }
                    if !scratch.ends_with('\n') {
                        scratch.push('\n');
                    }
                    i += 2;
                    copy_from = i;
                    continue;
                } else if nxt == b'h' {
                    if copy_from < i {
                        scratch.push_str(&raw[copy_from..i]);
                    }
                    scratch.push(' ');
                    i += 2;
                    copy_from = i;
                    continue;
                }
                i += 1;
            }
            b'{' => {
                if let Some(close_rel) = b[i + 1..].iter().position(|&c| c == b'}') {
                    if copy_from < i {
                        scratch.push_str(&raw[copy_from..i]);
                    }
                    i = i + 1 + close_rel + 1;
                    copy_from = i;
                    continue;
                }
                i += 1;
            }
            b'\n' => {
                if copy_from < i {
                    scratch.push_str(&raw[copy_from..i]);
                }
                if !scratch.ends_with('\n') {
                    scratch.push('\n');
                }
                i += 1;
                copy_from = i;
            }
            _ => {
                i += 1;
            }
        }
    }
    if copy_from < len {
        scratch.push_str(&raw[copy_from..]);
    }
}

pub fn ass_to_vtt_core(ass: &str) -> String {
    let body = ass.strip_prefix('\u{feff}').unwrap_or(ass);
    let bytes = body.as_bytes();
    let mut out = String::with_capacity(body.len() / 2 + 32);
    out.push_str("WEBVTT\n\n");

    let mut start_idx: Option<usize> = Some(1);
    let mut end_idx: Option<usize> = Some(2);
    let mut text_idx: Option<usize> = Some(9);

    let mut start_buf = String::with_capacity(16);
    let mut end_buf = String::with_capacity(16);
    let mut text_buf = String::with_capacity(128);
    let mut has_cues = false;
    let mut pos = 0usize;

    while let Some((ls, le, next_pos)) = next_line_span(bytes, pos) {
        pos = next_pos;
        let line = body[ls..le].trim_matches(is_js_trim_char);
        if line.is_empty() {
            continue;
        }
        let lb = line.as_bytes();

        // Section header `^\[[^\]]+\]$` resets Format fields to default
        if lb[0] == b'['
            && lb[lb.len() - 1] == b']'
            && lb.len() >= 3
            && !lb[1..lb.len() - 1].contains(&b']')
        {
            start_idx = Some(1);
            end_idx = Some(2);
            text_idx = Some(9);
            continue;
        }

        if let Some(colon) = starts_with_keyword_colon(line, b"format") {
            let mut s_i = None;
            let mut e_i = None;
            let mut t_i = None;
            for (idx, field) in line[colon + 1..].split(',').enumerate() {
                let f = field.trim();
                if s_i.is_none() && f.eq_ignore_ascii_case("start") {
                    s_i = Some(idx);
                } else if e_i.is_none() && f.eq_ignore_ascii_case("end") {
                    e_i = Some(idx);
                } else if t_i.is_none() && f.eq_ignore_ascii_case("text") {
                    t_i = Some(idx);
                }
            }
            start_idx = s_i;
            end_idx = e_i;
            text_idx = t_i;
            continue;
        }

        let colon = match starts_with_keyword_colon(line, b"dialogue") {
            Some(c) => c,
            None => continue,
        };
        let (s_idx, e_idx, t_idx) = match (start_idx, end_idx, text_idx) {
            (Some(s), Some(e), Some(t)) => (s, e, t),
            _ => continue,
        };

        let max_idx = s_idx.max(e_idx).max(t_idx);
        let mut rest = &line[colon + 1..];
        let mut start_raw = "";
        let mut end_raw = "";
        let mut text_raw = "";
        let mut idx = 0usize;

        while idx < max_idx {
            match rest.as_bytes().iter().position(|&c| c == b',') {
                Some(comma) => {
                    let part = rest[..comma].trim();
                    if idx == s_idx {
                        start_raw = part;
                    }
                    if idx == e_idx {
                        end_raw = part;
                    }
                    if idx == t_idx {
                        text_raw = part;
                    }
                    rest = &rest[comma + 1..];
                    idx += 1;
                }
                None => break,
            }
        }
        // Final part at `idx`
        if idx == s_idx {
            start_raw = rest;
        }
        if idx == e_idx {
            end_raw = rest;
        }
        if idx == t_idx {
            text_raw = rest;
        }

        start_buf.clear();
        if !format_ass_time(start_raw, &mut start_buf) {
            continue;
        }
        end_buf.clear();
        if !format_ass_time(end_raw, &mut end_buf) {
            continue;
        }

        clean_ass_text(text_raw, &mut text_buf);
        let cleaned = text_buf.trim_matches(is_js_trim_char);
        if cleaned.is_empty() {
            continue;
        }

        if has_cues {
            out.push_str("\n\n");
        }
        out.push_str(&start_buf);
        out.push_str(" --> ");
        out.push_str(&end_buf);
        out.push('\n');
        out.push_str(cleaned);
        has_cues = true;
    }

    out
}

// ---------------------------------------------------------------------------
// Zero-regex WebVTT cue timestamp parser (`parseVttNative`)
// ---------------------------------------------------------------------------

#[inline(always)]
fn is_vtt_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | 0x0b | 0x0c)
}

#[inline(always)]
fn trim_vtt_ascii(s: &str) -> &str {
    let b = s.as_bytes();
    let mut a = 0usize;
    let mut e = b.len();
    while a < e && is_vtt_space(b[a]) {
        a += 1;
    }
    while e > a && is_vtt_space(b[e - 1]) {
        e -= 1;
    }
    &s[a..e]
}

#[inline(always)]
fn is_vtt_block_keyword(line: &str) -> bool {
    const KEYWORDS: [&[u8]; 3] = [b"NOTE", b"STYLE", b"REGION"];
    let b = line.as_bytes();
    for &kw in &KEYWORDS {
        if b.len() >= kw.len()
            && b[..kw.len()].eq_ignore_ascii_case(kw)
            && (b.len() == kw.len() || is_vtt_space(b[kw.len()]))
        {
            return true;
        }
    }
    false
}

#[inline]
fn find_arrow(b: &[u8]) -> Option<usize> {
    if b.len() < 3 {
        return None;
    }
    let limit = b.len() - 3;
    let mut i = 0usize;
    while i <= limit {
        if b[i] == b'-' && b[i + 1] == b'-' && b[i + 2] == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Parse a WebVTT/SRT timestamp (`H+:M{1,2}:SS[.,]f{1,3}` or `M+:SS[.,]f{1,3}`) into seconds.
#[inline]
fn parse_vtt_timestamp(raw: &str) -> Option<f64> {
    let b = raw.as_bytes();
    let len = b.len();
    if len < 6 {
        return None;
    }

    let mut i = 0usize;
    let p0_start = i;
    let mut p0: u64 = 0;
    while i < len && b[i].is_ascii_digit() {
        p0 = p0.saturating_mul(10).saturating_add((b[i] - b'0') as u64);
        i += 1;
    }
    let p0_len = i - p0_start;
    if p0_len == 0 || p0_len > 6 || i >= len || b[i] != b':' {
        return None;
    }
    i += 1;

    let p1_start = i;
    let mut p1: u64 = 0;
    while i < len && b[i].is_ascii_digit() {
        p1 = p1.saturating_mul(10).saturating_add((b[i] - b'0') as u64);
        i += 1;
    }
    let p1_len = i - p1_start;
    if p1_len == 0 || p1_len > 2 || i >= len {
        return None;
    }

    let (hours, mins, secs): (u64, u64, u64) = if b[i] == b':' {
        // HH:MM:SS[.,]mmm
        i += 1;
        let s_start = i;
        let mut s_val: u64 = 0;
        while i < len && b[i].is_ascii_digit() {
            s_val = s_val
                .saturating_mul(10)
                .saturating_add((b[i] - b'0') as u64);
            i += 1;
        }
        let s_len = i - s_start;
        if s_len != 2 || i >= len {
            return None;
        }
        (p0, p1, s_val)
    } else {
        // MM:SS[.,]mmm
        if p1_len != 2 {
            return None;
        }
        (0, p0, p1)
    };

    if b[i] != b'.' && b[i] != b',' {
        return None;
    }
    i += 1;

    let f_start = i;
    let mut frac: u64 = 0;
    while i < len && b[i].is_ascii_digit() {
        frac = frac.saturating_mul(10).saturating_add((b[i] - b'0') as u64);
        i += 1;
    }
    let f_len = i - f_start;
    if !(1..=3).contains(&f_len) || i != len {
        return None;
    }
    let ms = match f_len {
        1 => frac * 100,
        2 => frac * 10,
        _ => frac,
    };

    let total_ms = hours
        .saturating_mul(3_600_000)
        .saturating_add(mins.saturating_mul(60_000))
        .saturating_add(secs.saturating_mul(1_000))
        .saturating_add(ms);
    Some((total_ms as f64) / 1000.0)
}

/// Zero-regex WebVTT cue timestamp parser (`HH:MM:SS.mmm` and `MM:SS.mmm`, comma or dot decimals,
/// stripping BOM, `NOTE`/`STYLE`/`REGION` blocks, and cue settings; returns only `end > start`).
pub fn parse_vtt_core(text: &str) -> Vec<Cue> {
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let bytes = body.as_bytes();
    let mut cues = Vec::with_capacity((bytes.len() / 64).min(4096));
    let mut pos = 0usize;
    let mut at_block_start = true;
    let mut skip_block = false;

    while let Some((ls, le, next_pos)) = next_line_span(bytes, pos) {
        pos = next_pos;
        let trimmed = trim_vtt_ascii(&body[ls..le]);
        if trimmed.is_empty() {
            at_block_start = true;
            skip_block = false;
            continue;
        }
        if at_block_start {
            at_block_start = false;
            if is_vtt_block_keyword(trimmed) {
                skip_block = true;
                continue;
            }
        }
        if skip_block {
            continue;
        }

        let tb = trimmed.as_bytes();
        let arrow = match find_arrow(tb) {
            Some(idx) => idx,
            None => continue,
        };
        let start_str = trim_vtt_ascii(&trimmed[..arrow]);
        let right = trim_vtt_ascii(&trimmed[arrow + 3..]);
        let rb = right.as_bytes();
        let end_len = rb.iter().position(|&c| is_vtt_space(c)).unwrap_or(rb.len());
        let end_str = &right[..end_len];

        if let (Some(start), Some(end)) =
            (parse_vtt_timestamp(start_str), parse_vtt_timestamp(end_str))
        {
            if start.is_finite() && end.is_finite() && end > start {
                cues.push(Cue { start, end });
            }
        }
    }

    cues
}

#[cfg(not(test))]
#[napi(js_name = "srtToVttNative")]
pub fn srt_to_vtt_native(text: String) -> String {
    srt_to_vtt_core(&text)
}

#[cfg(not(test))]
#[napi(js_name = "assToVttNative")]
pub fn ass_to_vtt_native(text: String) -> String {
    ass_to_vtt_core(&text)
}

#[cfg(not(test))]
#[napi(js_name = "parseVttNative")]
pub fn parse_vtt_native(text: String) -> Vec<Cue> {
    parse_vtt_core(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srt_converts_timestamps_strips_bom_and_keeps_numeric_dialogue() {
        let srt = "\u{feff}1\r\n00:00:01,000 --> 00:00:02,000\r\n42\r\n\r\n\r\n2\r00:00:03,250 --> 00:00:04,500\r1999\r";
        let vtt = srt_to_vtt_core(srt);
        assert_eq!(
            vtt,
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n42\n\n00:00:03.250 --> 00:00:04.500\n1999"
        );
    }

    #[test]
    fn ass_strips_overrides_handles_custom_format_and_newlines() {
        let ass = "[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.50,0:00:03.25,Default,,0,0,0,,{\\i1}Hello,{\\i0}\\hworld\nDialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,Line1\\N\\N{\\pos(1,2)}\\nLine2\n";
        let vtt = ass_to_vtt_core(ass);
        assert_eq!(
            vtt,
            "WEBVTT\n\n00:00:01.500 --> 00:00:03.250\nHello, world\n\n00:00:04.000 --> 00:00:05.000\nLine1\nLine2"
        );
    }

    #[test]
    fn srt_handles_empty_utf8_and_malformed_lines() {
        assert_eq!(srt_to_vtt_core(""), "WEBVTT\n\n");
        let srt = "1\n00:00:01,000 --> 00:00:02,500\nمرحبا 世界 🎬\n";
        assert_eq!(
            srt_to_vtt_core(srt),
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nمرحبا 世界 🎬"
        );
    }

    #[test]
    fn ass_handles_empty_utf8_unclosed_braces_and_short_dialogue() {
        assert_eq!(ass_to_vtt_core(""), "WEBVTT\n\n");
        let ass = "\u{feff}[Events]\nFormat: Text, End, Start\nDialogue: 日本語 {unclosed,0:00:05.0,0:00:01.25\nDialogue: too_short\nDialogue: 0,0:00:01.00,bad,Default,,0,0,0,,Skip\n";
        assert_eq!(
            ass_to_vtt_core(ass),
            "WEBVTT\n\n00:00:01.250 --> 00:00:05.000\n日本語 {unclosed"
        );
    }

    #[test]
    fn parse_vtt_handles_hhmmss_mmss_commas_bom_and_cue_settings() {
        let vtt = "\u{feff}WEBVTT - Movie Title\r\n\r\n1\r\n00:00:01.000 --> 00:00:02.500 align:start position:10%\r\nHello\r\n\r\n01:02.125 --> 01:05.750 line:85%\r\nShort MM:SS\r\n\r\n01:02:03,250 --> 01:02:04,500\r\nComma decimal\r\n";
        let cues = parse_vtt_core(vtt);
        assert_eq!(
            cues,
            vec![
                Cue {
                    start: 1.0,
                    end: 2.5
                },
                Cue {
                    start: 62.125,
                    end: 65.75
                },
                Cue {
                    start: 3723.25,
                    end: 3724.5
                },
            ]
        );
    }

    #[test]
    fn parse_vtt_skips_note_style_region_blocks_and_invalid_ranges() {
        let vtt = "WEBVTT\n\nNOTE\n00:00:01.000 --> 00:00:02.000\nCommented out cue\n\nSTYLE\n::cue { color: white; }\n\nREGION\nid:r1\n\n00:00:05.000 --> 00:00:05.000\nZero length\n\n00:00:08.000 --> 00:00:07.000\nInverted\n\n00:00:10.000 --> 00:00:12.500\nValid\n";
        let cues = parse_vtt_core(vtt);
        assert_eq!(
            cues,
            vec![Cue {
                start: 10.0,
                end: 12.5
            }]
        );
    }

    #[test]
    fn parse_vtt_skips_case_insensitive_note_style_region_blocks() {
        let vtt = "WEBVTT\n\nnote\n00:00:01.000 --> 00:00:02.000\nLower note\n\nStyle\n00:00:03.000 --> 00:00:04.000\nMixed style\n\nrEgIoN\n00:00:05.000 --> 00:00:06.000\nMixed region\n\n00:00:10.000 --> 00:00:12.000\nKept\n";
        let cues = parse_vtt_core(vtt);
        assert_eq!(
            cues,
            vec![Cue {
                start: 10.0,
                end: 12.0
            }]
        );
    }

    #[test]
    fn parse_vtt_handles_short_fractions_tight_arrows_and_long_hours() {
        let vtt = "WEBVTT\n\n0:01:02.5-->0:01:03.75\nA\n\n100:00:00.1 --> 100:00:01.25\nB\n\n2:05.5 --> 2:06.0\nC\n";
        let cues = parse_vtt_core(vtt);
        assert_eq!(
            cues,
            vec![
                Cue {
                    start: 62.5,
                    end: 63.75
                },
                Cue {
                    start: 360_000.1,
                    end: 360_001.25
                },
                Cue {
                    start: 125.5,
                    end: 126.0
                },
            ]
        );
    }

    #[test]
    fn parse_vtt_handles_empty_malformed_and_utf8_content() {
        assert!(parse_vtt_core("").is_empty());
        assert!(parse_vtt_core("not a vtt file\nfoo --> bar\n日本語 --> 中文\n").is_empty());
        let vtt = "WEBVTT\n\n識別子\n00:01.000 --> 00:03.000 line:日本語\nこんにちは 🎬\n";
        assert_eq!(
            parse_vtt_core(vtt),
            vec![Cue {
                start: 1.0,
                end: 3.0
            }]
        );
    }

    #[test]
    fn parse_vtt_roundtrips_srt_and_ass_conversions() {
        let srt =
            "1\n00:00:01,500 --> 00:00:04,000\nFirst\n\n2\n00:00:05,250 --> 00:00:07,750\nSecond\n";
        let vtt_from_srt = srt_to_vtt_core(srt);
        assert_eq!(
            parse_vtt_core(&vtt_from_srt),
            vec![
                Cue {
                    start: 1.5,
                    end: 4.0
                },
                Cue {
                    start: 5.25,
                    end: 7.75
                },
            ]
        );

        let ass = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:10.00,0:00:12.50,Default,,0,0,0,,Hello\n";
        let vtt_from_ass = ass_to_vtt_core(ass);
        assert_eq!(
            parse_vtt_core(&vtt_from_ass),
            vec![Cue {
                start: 10.0,
                end: 12.5
            }]
        );
    }
}
