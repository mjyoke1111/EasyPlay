//! Zero-regex single-pass SRT & ASS/SSA -> WebVTT converters.
//!
//! Exact parity with `srtToVtt` and `assToVtt` in `packages/core/src/parsers.ts`.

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
        if lb[0] == b'[' && lb[lb.len() - 1] == b']' && lb.len() >= 3 && !lb[1..lb.len() - 1].contains(&b']') {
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
}
