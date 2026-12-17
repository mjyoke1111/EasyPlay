//! Shared zero-dependency streaming RFC 8259 JSON scanner & writer.

use std::borrow::Cow;

use crate::util::hex_val;

#[inline]
pub(crate) fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

#[inline]
fn hex4(b: &[u8], pos: usize) -> Option<u16> {
    if pos + 4 > b.len() {
        return None;
    }
    let mut v: u16 = 0;
    for &c in &b[pos..pos + 4] {
        v = (v << 4) | (hex_val(c)? as u16);
    }
    Some(v)
}

#[inline]
pub(crate) fn skip_string_bytes(b: &[u8], pos: usize) -> Option<usize> {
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

/// Iterative, stack-overflow-proof JSON value skipper.
pub(crate) fn skip_value(b: &[u8], pos: usize) -> Option<usize> {
    let len = b.len();
    let i = skip_ws(b, pos);
    if i >= len {
        return None;
    }
    match b[i] {
        b'"' => skip_string_bytes(b, i),
        b'{' | b'[' => {
            let mut depth: usize = 1;
            let mut p = i + 1;
            while p < len && depth > 0 {
                match b[p] {
                    b'"' => {
                        p = skip_string_bytes(b, p)?;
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

/// Parse a JSON string starting at `b[pos] == b'"'`, using zero-copy slicing when unescaped
/// or decoding into `scratch` when escapes appear.
pub(crate) fn scan_str<'a>(
    json: &'a str,
    pos: usize,
    scratch: &'a mut String,
) -> Option<(&'a str, usize)> {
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
            return Some((&json[start..i], i + 1));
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
            return Some((scratch.as_str(), i + 1));
        }
        if c == b'\\' {
            if copy_from < i {
                scratch.push_str(&json[copy_from..i]);
            }
            if i + 1 >= len {
                return None;
            }
            match b[i + 1] {
                esc @ (b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => {
                    let ch = match esc {
                        b'b' => '\u{0008}',
                        b'f' => '\u{000C}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        _ => esc as char,
                    };
                    scratch.push(ch);
                    i += 2;
                }
                b'u' => {
                    if let Some(u1) = hex4(b, i + 2) {
                        if (0xD800..=0xDBFF).contains(&u1)
                            && i + 11 < len
                            && b[i + 6] == b'\\'
                            && b[i + 7] == b'u'
                        {
                            if let Some(u2) = hex4(b, i + 8) {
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

/// Parse a JSON string without copying on unescaped inputs; falls back to owned decode on escapes.
#[inline]
pub(crate) fn scan_str_cow<'a>(
    json: &'a str,
    pos: usize,
    scratch: &mut String,
) -> Option<(Cow<'a, str>, usize)> {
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
            return Some((Cow::Borrowed(&json[start..i]), i + 1));
        }
        if c == b'\\' {
            let (decoded, end) = scan_str(json, pos, scratch)?;
            return Some((Cow::Owned(decoded.to_owned()), end));
        }
        i += 1;
    }
    None
}

#[inline]
pub(crate) fn scan_bool(b: &[u8], pos: usize) -> Option<(bool, usize)> {
    let tail = &b[pos..];
    if tail.starts_with(b"true")
        && (pos + 4 == b.len()
            || matches!(
                b[pos + 4],
                b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
            ))
    {
        Some((true, pos + 4))
    } else if tail.starts_with(b"false")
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
pub(crate) fn scan_number(json: &str, pos: usize) -> Option<(f64, usize)> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || !(b[pos] == b'-' || b[pos].is_ascii_digit()) {
        return None;
    }
    let mut i = pos;
    let mut all_digits = true;
    while i < len && !matches!(b[i], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
        if !b[i].is_ascii_digit() {
            all_digits = false;
        }
        i += 1;
    }
    let nlen = i - pos;
    if all_digits && (1..=15).contains(&nlen) {
        let mut acc = 0u64;
        for &d in &b[pos..i] {
            acc = acc * 10 + (d - b'0') as u64;
        }
        return Some((acc as f64, i));
    }
    let val = json[pos..i].parse::<f64>().ok()?;
    if val.is_finite() {
        Some((val, i))
    } else {
        None
    }
}

pub(crate) fn scan_string_array(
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
    let mut i = skip_ws(b, pos + 1);
    while i < len {
        if b[i] == b']' {
            return Some(i + 1);
        }
        if b[i] == b'"' {
            let (s, after) = scan_str(json, i, scratch)?;
            let val = s.trim();
            if !val.is_empty() && out.len() < 32 {
                out.push(val.to_string());
            }
            i = skip_ws(b, after);
        } else {
            let after = skip_value(b, i)?;
            i = skip_ws(b, after);
        }
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else if i < len && b[i] == b']' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
}

#[inline]
pub(crate) fn take_str(
    json: &str,
    pos: usize,
    scratch: &mut String,
    f: impl FnOnce(&str),
) -> Option<usize> {
    let b = json.as_bytes();
    if pos < b.len() && b[pos] == b'"' {
        let (s, after) = scan_str(json, pos, scratch)?;
        f(s);
        Some(after)
    } else {
        skip_value(b, pos)
    }
}

#[inline]
pub(crate) fn take_str_cow<'a>(
    json: &'a str,
    pos: usize,
    scratch: &mut String,
    f: impl FnOnce(Cow<'a, str>),
) -> Option<usize> {
    let b = json.as_bytes();
    if pos < b.len() && b[pos] == b'"' {
        let (s, after) = scan_str_cow(json, pos, scratch)?;
        f(s);
        Some(after)
    } else {
        skip_value(b, pos)
    }
}

#[inline]
pub(crate) fn take_bool(b: &[u8], pos: usize, f: impl FnOnce(bool)) -> Option<usize> {
    if let Some((v, after)) = scan_bool(b, pos) {
        f(v);
        Some(after)
    } else {
        skip_value(b, pos)
    }
}

#[inline]
pub(crate) fn take_num(json: &str, pos: usize, f: impl FnOnce(f64)) -> Option<usize> {
    if let Some((v, after)) = scan_number(json, pos) {
        f(v);
        Some(after)
    } else {
        skip_value(json.as_bytes(), pos)
    }
}

/// Strictly scan a JSON object starting at `b[pos] == b'{'`.
/// Returns `Some(end_pos)` only when properly terminated by `}`.
#[inline]
pub(crate) fn scan_object<F>(
    json: &str,
    pos: usize,
    key_scratch: &mut String,
    val_scratch: &mut String,
    mut on_field: F,
) -> Option<usize>
where
    F: FnMut(&str, usize, &mut String) -> Option<usize>,
{
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'{' {
        return None;
    }
    let mut i = skip_ws(b, pos + 1);
    while i < len {
        if b[i] == b'}' {
            return Some(i + 1);
        }
        if b[i] != b'"' {
            return None;
        }
        let (key, after_k) = scan_str(json, i, key_scratch)?;
        i = skip_ws(b, after_k);
        if i >= len || b[i] != b':' {
            return None;
        }
        i = skip_ws(b, i + 1);
        if i >= len {
            return None;
        }
        let after_v = on_field(key, i, val_scratch)?;
        i = skip_ws(b, after_v);
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else if i < len && b[i] == b'}' {
            return Some(i + 1);
        } else {
            return None;
        }
    }
    None
}

/// Find `{"target_key":[...]}` in a JSON object and return the position of `'['`.
pub(crate) fn find_array_field(
    json: &str,
    pos: usize,
    target_key: &str,
    key_scratch: &mut String,
) -> Option<usize> {
    let b = json.as_bytes();
    let len = b.len();
    if pos >= len || b[pos] != b'{' {
        return None;
    }
    let mut i = skip_ws(b, pos + 1);
    while i < len {
        if b[i] != b'"' {
            return None;
        }
        let (key, after_k) = scan_str(json, i, key_scratch)?;
        let is_target = key == target_key;
        i = skip_ws(b, after_k);
        if i >= len || b[i] != b':' {
            return None;
        }
        i = skip_ws(b, i + 1);
        if i >= len {
            return None;
        }
        if is_target && b[i] == b'[' {
            return Some(i);
        }
        i = skip_ws(b, skip_value(b, i)?);
        if i < len && b[i] == b',' {
            i = skip_ws(b, i + 1);
        } else {
            return None;
        }
    }
    None
}

pub(crate) fn push_str(out: &mut String, s: &str) {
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
pub(crate) fn push_opt_str(out: &mut String, opt: Option<&str>) {
    match opt {
        Some(s) => push_str(out, s),
        None => out.push_str("null"),
    }
}

#[inline]
pub(crate) fn push_f64(out: &mut String, v: f64) {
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
pub(crate) fn push_opt_f64(out: &mut String, opt: Option<f64>) {
    match opt {
        Some(v) => push_f64(out, v),
        None => out.push_str("null"),
    }
}

#[inline]
pub(crate) fn push_bool(out: &mut String, v: bool) {
    out.push_str(if v { "true" } else { "false" });
}
