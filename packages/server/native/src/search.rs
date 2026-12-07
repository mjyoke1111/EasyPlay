//! Fast ASCII-case-insensitive (with Unicode fallback) multi-token fuzzy batch scorer
//! and Off-V8-Heap Search Corpus Arena.
//!
//! - `fuzzyScoreBatchNative`: ranks prefix > word-boundary substring > substring >
//!   subsequence across candidate lists with zero per-candidate heap allocations and
//!   O(N + K log K) top-K selection.
//! - Off-V8-Heap Search Corpus Arena (`loadSearchCorpusNative`,
//!   `querySearchCorpusNative`, `clearSearchCorpusNative`): stores up to 500,000
//!   pre-lowercased + original UTF-8 items in contiguous arenas with 2-byte ASCII
//!   bigram posting lists and `u64` character presence bitmasks for sub-millisecond
//!   repeated queries with 100% exact parity against `fuzzyScoreBatchNative`.

use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

#[cfg(not(test))]
use napi_derive::napi;

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct FuzzyMatch {
    pub index: u32,
    pub score: f64,
}

#[inline(always)]
fn is_word_sep(b: u8) -> bool {
    b <= 0x20
        || matches!(
            b,
            b'-' | b'_'
                | b'.'
                | b'/'
                | b':'
                | b'('
                | b')'
                | b'['
                | b']'
                | b'|'
                | b','
                | b'&'
                | b'+'
                | b'\''
                | b'"'
        )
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

#[inline]
fn find_word_boundary_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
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
            if (at == 0 || is_word_sep(hay[at - 1])) && &hay[at..at + nlen] == needle {
                return Some(at);
            }
            i = at + 1;
        }
    }
    None
}

#[inline]
fn score_subsequence_ascii(hay: &[u8], tok: &[u8]) -> Option<(f64, usize)> {
    if tok.is_empty() || tok.len() > hay.len() {
        return None;
    }
    let mut scan = 0usize;
    let mut first_pos = 0usize;
    let mut prev_pos: Option<usize> = None;
    let mut consecutive = 0usize;
    let mut boundary_hits = 0usize;
    let mut gaps = 0usize;

    for (ti, &ch) in tok.iter().enumerate() {
        let rel = hay[scan..].iter().position(|&b| b == ch)?;
        let at = scan + rel;
        if ti == 0 {
            first_pos = at;
        } else if let Some(prev) = prev_pos {
            if at == prev + 1 {
                consecutive += 1;
            } else {
                gaps += at - prev - 1;
            }
        }
        if at == 0 || is_word_sep(hay[at - 1]) {
            boundary_hits += 1;
        }
        prev_pos = Some(at);
        scan = at + 1;
    }

    let raw = 20.0 + (consecutive as f64) * 8.0 + (boundary_hits as f64) * 10.0
        - (gaps as f64).min(40.0) * 0.5;
    Some((raw.clamp(5.0, 55.0), first_pos))
}

#[inline]
fn score_token_ascii(cb: &[u8], tok: &[u8]) -> Option<(f64, usize)> {
    let tlen = tok.len();
    if tlen == 0 {
        return Some((0.0, 0));
    }
    if cb.len() < tlen {
        return None;
    }
    if cb.starts_with(tok) {
        let whole = cb.len() == tlen || is_word_sep(cb[tlen]);
        return Some((if whole { 150.0 } else { 120.0 }, 0));
    }
    if let Some(pos) = find_word_boundary_bytes(cb, tok) {
        let whole = pos + tlen == cb.len() || is_word_sep(cb[pos + tlen]);
        let base = if whole { 120.0 } else { 100.0 };
        return Some((base - (pos as f64).min(60.0) * 0.25, pos));
    }
    if let Some(pos) = find_bytes(cb, tok) {
        return Some((70.0 - (pos as f64).min(60.0) * 0.25, pos));
    }
    score_subsequence_ascii(cb, tok)
}

#[inline]
fn score_candidate_ascii(cb: &[u8], full_q: &[u8], tokens: &[&[u8]]) -> Option<f64> {
    if cb.is_empty() {
        return None;
    }
    let mut token_sum = 0.0_f64;
    let mut prev_pos: Option<usize> = None;
    let mut in_order = true;

    for &tok in tokens {
        let (ts, pos) = score_token_ascii(cb, tok)?;
        token_sum += ts;
        if let Some(prev) = prev_pos {
            if pos < prev {
                in_order = false;
            }
        }
        prev_pos = Some(pos);
    }

    let full_bonus = if cb == full_q {
        1000.0
    } else if cb.starts_with(full_q) {
        500.0
    } else if let Some(pos) = find_word_boundary_bytes(cb, full_q) {
        350.0 - (pos as f64).min(80.0) * 0.5
    } else if let Some(pos) = find_bytes(cb, full_q) {
        250.0 - (pos as f64).min(80.0) * 0.5
    } else {
        0.0
    };

    let order_bonus = if tokens.len() > 1 && in_order {
        15.0
    } else {
        0.0
    };
    let concise_bonus = 20.0 / (1.0 + (cb.len().saturating_sub(full_q.len()) as f64) * 0.05);

    Some(full_bonus + token_sum + order_bonus + concise_bonus)
}

#[inline]
fn is_unicode_boundary_before(s: &str, byte_pos: usize) -> bool {
    if byte_pos == 0 {
        return true;
    }
    match s[..byte_pos].chars().next_back() {
        Some(c) => !c.is_alphanumeric(),
        None => true,
    }
}

#[inline]
fn is_unicode_boundary_after(s: &str, byte_end: usize) -> bool {
    if byte_end >= s.len() {
        return true;
    }
    match s[byte_end..].chars().next() {
        Some(c) => !c.is_alphanumeric(),
        None => true,
    }
}

fn find_word_boundary_str(hay: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let mut start = 0usize;
    while start <= hay.len() {
        let rel = hay[start..].find(needle)?;
        let at = start + rel;
        if is_unicode_boundary_before(hay, at) {
            return Some(at);
        }
        // Step forward by one UTF-8 character from `at`
        let step = hay[at..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        start = at + step;
    }
    None
}

fn score_subsequence_unicode(hay: &str, tok: &str) -> Option<(f64, usize)> {
    let mut hay_chars = hay.char_indices().enumerate();
    let mut first_pos = 0usize;
    let mut prev_ci: Option<usize> = None;
    let mut consecutive = 0usize;
    let mut boundary_hits = 0usize;
    let mut gaps = 0usize;

    for (ti, tc) in tok.chars().enumerate() {
        let mut found = None;
        for (ci, (byte_pos, hc)) in hay_chars.by_ref() {
            if hc == tc {
                found = Some((ci, byte_pos));
                break;
            }
        }
        let (ci, byte_pos) = found?;
        if ti == 0 {
            first_pos = byte_pos;
        } else if let Some(prev) = prev_ci {
            if ci == prev + 1 {
                consecutive += 1;
            } else {
                gaps += ci - prev - 1;
            }
        }
        if is_unicode_boundary_before(hay, byte_pos) {
            boundary_hits += 1;
        }
        prev_ci = Some(ci);
    }

    let raw = 20.0 + (consecutive as f64) * 8.0 + (boundary_hits as f64) * 10.0
        - (gaps as f64).min(40.0) * 0.5;
    Some((raw.clamp(5.0, 55.0), first_pos))
}

fn score_token_unicode(cand: &str, tok: &str) -> Option<(f64, usize)> {
    if tok.is_empty() {
        return Some((0.0, 0));
    }
    if cand.starts_with(tok) {
        let whole = is_unicode_boundary_after(cand, tok.len());
        return Some((if whole { 150.0 } else { 120.0 }, 0));
    }
    if let Some(pos) = find_word_boundary_str(cand, tok) {
        let whole = is_unicode_boundary_after(cand, pos + tok.len());
        let base = if whole { 120.0 } else { 100.0 };
        return Some((base - (pos as f64).min(60.0) * 0.25, pos));
    }
    if let Some(pos) = cand.find(tok) {
        return Some((70.0 - (pos as f64).min(60.0) * 0.25, pos));
    }
    score_subsequence_unicode(cand, tok)
}

fn score_candidate_unicode(cand: &str, full_q: &str, tokens: &[&str]) -> Option<f64> {
    if cand.is_empty() {
        return None;
    }
    let mut token_sum = 0.0_f64;
    let mut prev_pos: Option<usize> = None;
    let mut in_order = true;

    for &tok in tokens {
        let (ts, pos) = score_token_unicode(cand, tok)?;
        token_sum += ts;
        if let Some(prev) = prev_pos {
            if pos < prev {
                in_order = false;
            }
        }
        prev_pos = Some(pos);
    }

    let full_bonus = if cand == full_q {
        1000.0
    } else if cand.starts_with(full_q) {
        500.0
    } else if let Some(pos) = find_word_boundary_str(cand, full_q) {
        350.0 - (pos as f64).min(80.0) * 0.5
    } else if let Some(pos) = cand.find(full_q) {
        250.0 - (pos as f64).min(80.0) * 0.5
    } else {
        0.0
    };

    let order_bonus = if tokens.len() > 1 && in_order {
        15.0
    } else {
        0.0
    };
    let concise_bonus = 20.0 / (1.0 + (cand.len().saturating_sub(full_q.len()) as f64) * 0.05);

    Some(full_bonus + token_sum + order_bonus + concise_bonus)
}

/// Fast multi-token prefix/substring/subsequence fuzzy batch scorer.
/// Returns top `limit` (default 50) matches sorted by `score` descending, then `index` ascending.
pub fn fuzzy_score_batch_core<S: AsRef<str>>(
    query: &str,
    candidates: &[S],
    limit: Option<u32>,
) -> Vec<FuzzyMatch> {
    let cap = match limit {
        Some(0) => return Vec::new(),
        Some(n) => (n as usize).min(candidates.len()),
        None => 50usize.min(candidates.len()),
    };
    if cap == 0 {
        return Vec::new();
    }
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let mut matches: Vec<FuzzyMatch> = Vec::with_capacity(cap.min(256));

    if trimmed.is_ascii() {
        // Normalize query to lowercase with single-space separators
        let mut full_q = Vec::with_capacity(trimmed.len());
        let mut tok_ranges: Vec<(usize, usize)> = Vec::with_capacity(8);
        let mut in_tok = false;
        let mut tstart = 0usize;
        for &b in trimmed.as_bytes() {
            if b.is_ascii_whitespace() {
                if in_tok {
                    tok_ranges.push((tstart, full_q.len()));
                    in_tok = false;
                }
            } else {
                if !in_tok {
                    if !full_q.is_empty() {
                        full_q.push(b' ');
                    }
                    tstart = full_q.len();
                    in_tok = true;
                }
                full_q.push(b.to_ascii_lowercase());
            }
        }
        if in_tok {
            tok_ranges.push((tstart, full_q.len()));
        }
        if tok_ranges.is_empty() {
            return Vec::new();
        }
        let tokens: Vec<&[u8]> = tok_ranges.iter().map(|&(a, b)| &full_q[a..b]).collect();

        let mut cand_buf: Vec<u8> = Vec::with_capacity(128);
        for (idx, cand) in candidates.iter().enumerate() {
            let s = cand.as_ref().trim();
            if s.is_empty() {
                continue;
            }
            cand_buf.clear();
            cand_buf.extend(s.bytes().map(|b| b.to_ascii_lowercase()));
            if let Some(score) = score_candidate_ascii(&cand_buf, &full_q, &tokens) {
                matches.push(FuzzyMatch {
                    index: idx as u32,
                    score,
                });
            }
        }
    } else {
        let q_lower = trimmed.to_lowercase();
        let raw_tokens: Vec<&str> = q_lower.split_whitespace().collect();
        if raw_tokens.is_empty() {
            return Vec::new();
        }
        let full_q = raw_tokens.join(" ");
        let tokens: Vec<&str> = full_q.split(' ').collect();

        let mut cand_str = String::with_capacity(128);
        for (idx, cand) in candidates.iter().enumerate() {
            let s = cand.as_ref().trim();
            if s.is_empty() {
                continue;
            }
            cand_str.clear();
            if s.is_ascii() {
                for &b in s.as_bytes() {
                    cand_str.push(b.to_ascii_lowercase() as char);
                }
            } else {
                for c in s.chars() {
                    for lc in c.to_lowercase() {
                        cand_str.push(lc);
                    }
                }
            }
            if let Some(score) = score_candidate_unicode(&cand_str, &full_q, &tokens) {
                matches.push(FuzzyMatch {
                    index: idx as u32,
                    score,
                });
            }
        }
    }

    let cmp = |a: &FuzzyMatch, b: &FuzzyMatch| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.index.cmp(&b.index))
    };
    if matches.len() > cap {
        matches.select_nth_unstable_by(cap, cmp);
        matches.truncate(cap);
    }
    matches.sort_unstable_by(cmp);
    matches
}

// ---------------------------------------------------------------------------
// Off-V8-Heap Search Corpus Arena (`loadSearchCorpusNative`,
// `querySearchCorpusNative`, `clearSearchCorpusNative`)
// ---------------------------------------------------------------------------

const MAX_CORPUS_ITEMS: usize = 500_000;
const MAX_ARENA_BYTES: usize = (u32::MAX as usize) - 65_536;
const BIGRAM_BUCKETS: usize = 36 * 36;
const BIGRAM_MIN_CORPUS: usize = 64;

#[derive(Clone, Copy)]
struct CorpusItem {
    orig_off: u32,
    orig_len: u32,
    lower_off: u32,
    lower_len: u32,
    is_ascii: bool,
}

struct SearchCorpus {
    orig_arena: String,
    lower_arena: String,
    items: Vec<CorpusItem>,
    /// 64-bit ASCII character presence bitmask per item for O(1) subsequence pruning.
    char_masks: Vec<u64>,
    /// 2-byte ASCII alphanumeric bigram posting lists (empty when `items.len() < BIGRAM_MIN_CORPUS`).
    bigrams: Vec<Vec<u32>>,
    /// Marks bigrams that exceeded the posting cap and were dropped.
    bigram_overflow: Vec<bool>,
}

static CORPUS_STORE: OnceLock<RwLock<HashMap<String, SearchCorpus>>> = OnceLock::new();

fn corpus_store() -> &'static RwLock<HashMap<String, SearchCorpus>> {
    CORPUS_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[inline(always)]
fn ascii_char_bit(b: u8) -> u64 {
    let shift = match b {
        b'a'..=b'z' => (b - b'a') as u32,
        b'0'..=b'9' => (b - b'0' + 26) as u32,
        _ => 36 + ((b as u32) % 28),
    };
    1u64 << shift
}

#[inline(always)]
fn ascii_alnum_index(b: u8) -> Option<usize> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as usize),
        b'a'..=b'z' => Some((b - b'a' + 10) as usize),
        _ => None,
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

/// Zero-copy RFC 8259 JSON string scanner starting at `b[pos] == b'"'`.
/// Returns `Some((Some(borrowed), next_pos))` when no escapes are present, or
/// `Some((None, next_pos))` when decoded into `scratch`.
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
fn push_corpus_item(
    orig_arena: &mut String,
    lower_arena: &mut String,
    items: &mut Vec<CorpusItem>,
    char_masks: &mut Vec<u64>,
    lower_scratch: &mut String,
    raw: &str,
) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        items.push(CorpusItem {
            orig_off: 0,
            orig_len: 0,
            lower_off: 0,
            lower_len: 0,
            is_ascii: true,
        });
        char_masks.push(0);
        return true;
    }
    if orig_arena.len().saturating_add(trimmed.len()) > MAX_ARENA_BYTES {
        return false;
    }

    let is_ascii = trimmed.is_ascii();
    let orig_off = orig_arena.len() as u32;
    orig_arena.push_str(trimmed);
    let orig_len = trimmed.len() as u32;

    let lower_off = lower_arena.len() as u32;
    if is_ascii {
        if lower_arena.len().saturating_add(trimmed.len()) > MAX_ARENA_BYTES {
            orig_arena.truncate(orig_off as usize);
            return false;
        }
        for &b in trimmed.as_bytes() {
            lower_arena.push(b.to_ascii_lowercase() as char);
        }
    } else {
        lower_scratch.clear();
        for c in trimmed.chars() {
            for lc in c.to_lowercase() {
                lower_scratch.push(lc);
            }
        }
        if lower_arena.len().saturating_add(lower_scratch.len()) > MAX_ARENA_BYTES {
            orig_arena.truncate(orig_off as usize);
            return false;
        }
        lower_arena.push_str(lower_scratch.as_str());
    }
    let lower_len = (lower_arena.len() as u32) - lower_off;

    let mut mask = 0u64;
    if is_ascii {
        let lo = lower_off as usize;
        for &b in &lower_arena.as_bytes()[lo..lo + lower_len as usize] {
            if !b.is_ascii_whitespace() {
                mask |= ascii_char_bit(b);
            }
        }
    } else {
        for &b in trimmed.as_bytes() {
            if !b.is_ascii_whitespace() {
                mask |= ascii_char_bit(b.to_ascii_lowercase());
            }
        }
    }

    items.push(CorpusItem {
        orig_off,
        orig_len,
        lower_off,
        lower_len,
        is_ascii,
    });
    char_masks.push(mask);
    true
}

/// Zero-dependency RFC 8259 streaming JSON scanner into the Off-V8-Heap Search Corpus Arena.
/// Accepts JSON arrays of strings (`["title 1", ...]`) as well as arrays of objects containing
/// `"text"`, `"title"`, or `"name"` string fields (priority: `"text"` > `"title"` > `"name"`).
/// Returns loaded item count (capped safely at `MAX_CORPUS_ITEMS`).
pub fn load_search_corpus_core(corpus_id: &str, items_json: &str) -> u32 {
    let json = items_json.strip_prefix('\u{feff}').unwrap_or(items_json);
    let b = json.as_bytes();
    let len = b.len();
    let mut i = skip_json_ws(b, 0);

    let est_items = (len / 24).clamp(16, MAX_CORPUS_ITEMS);
    let est_bytes = (len / 2).clamp(256, 32 * 1024 * 1024);
    let mut orig_arena = String::with_capacity(est_bytes);
    let mut lower_arena = String::with_capacity(est_bytes);
    let mut items: Vec<CorpusItem> = Vec::with_capacity(est_items);
    let mut char_masks: Vec<u64> = Vec::with_capacity(est_items);

    let mut key_scratch = String::with_capacity(32);
    let mut val_scratch = String::with_capacity(128);
    let mut obj_val = String::with_capacity(128);
    let mut lower_scratch = String::with_capacity(128);

    if i < len && b[i] == b'[' {
        i = skip_json_ws(b, i + 1);
        while i < len && b[i] != b']' && items.len() < MAX_CORPUS_ITEMS {
            if b[i] == b'"' {
                let (val_opt, after_val) = match scan_json_string(json, i, &mut val_scratch) {
                    Some(v) => v,
                    None => break,
                };
                let raw = val_opt.unwrap_or(val_scratch.as_str());
                if !push_corpus_item(
                    &mut orig_arena,
                    &mut lower_arena,
                    &mut items,
                    &mut char_masks,
                    &mut lower_scratch,
                    raw,
                ) {
                    break;
                }
                i = skip_json_ws(b, after_val);
            } else if b[i] == b'{' {
                i = skip_json_ws(b, i + 1);
                let mut obj_closed = false;
                let mut best_prio: u8 = 0;
                obj_val.clear();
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
                    let field_prio: u8 = match key_opt.unwrap_or(key_scratch.as_str()) {
                        "text" => 3,
                        "title" => 2,
                        "name" => 1,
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
                    if field_prio > 0 && b[i] == b'"' {
                        let (val_opt, after_val) = match scan_json_string(json, i, &mut val_scratch)
                        {
                            Some(v) => v,
                            None => break,
                        };
                        let v = val_opt.unwrap_or(val_scratch.as_str());
                        if field_prio >= best_prio && !v.trim().is_empty() {
                            obj_val.clear();
                            obj_val.push_str(v);
                            best_prio = field_prio;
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
                let raw = if best_prio > 0 { obj_val.as_str() } else { "" };
                if !push_corpus_item(
                    &mut orig_arena,
                    &mut lower_arena,
                    &mut items,
                    &mut char_masks,
                    &mut lower_scratch,
                    raw,
                ) {
                    break;
                }
                i = skip_json_ws(b, i);
            } else {
                match skip_json_value(b, i) {
                    Some(after_val) => {
                        if !push_corpus_item(
                            &mut orig_arena,
                            &mut lower_arena,
                            &mut items,
                            &mut char_masks,
                            &mut lower_scratch,
                            "",
                        ) {
                            break;
                        }
                        i = skip_json_ws(b, after_val);
                    }
                    None => break,
                }
            }
            if i < len && b[i] == b',' {
                i = skip_json_ws(b, i + 1);
            } else {
                break;
            }
        }
    }

    // Build capped 2-byte ASCII alphanumeric bigram posting lists when corpus is large enough
    let (bigrams, bigram_overflow) = if items.len() >= BIGRAM_MIN_CORPUS {
        let max_posting = (items.len() / 2).clamp(512, 65_536);
        let mut bg: Vec<Vec<u32>> = vec![Vec::new(); BIGRAM_BUCKETS];
        let mut ov: Vec<bool> = vec![false; BIGRAM_BUCKETS];
        for (idx, item) in items.iter().enumerate() {
            if item.orig_len < 2 {
                continue;
            }
            let idx_u32 = idx as u32;
            if item.is_ascii {
                let lo = item.lower_off as usize;
                let lb = &lower_arena.as_bytes()[lo..lo + item.lower_len as usize];
                for w in lb.windows(2) {
                    if let (Some(a), Some(b_ch)) =
                        (ascii_alnum_index(w[0]), ascii_alnum_index(w[1]))
                    {
                        let code = a * 36 + b_ch;
                        if ov[code] {
                            continue;
                        }
                        let list = &mut bg[code];
                        if list.last().copied() != Some(idx_u32) {
                            if list.len() >= max_posting {
                                list.clear();
                                list.shrink_to_fit();
                                ov[code] = true;
                            } else {
                                list.push(idx_u32);
                            }
                        }
                    }
                }
            } else {
                let oo = item.orig_off as usize;
                let ob = &orig_arena.as_bytes()[oo..oo + item.orig_len as usize];
                for w in ob.windows(2) {
                    if let (Some(a), Some(b_ch)) = (
                        ascii_alnum_index(w[0].to_ascii_lowercase()),
                        ascii_alnum_index(w[1].to_ascii_lowercase()),
                    ) {
                        let code = a * 36 + b_ch;
                        if ov[code] {
                            continue;
                        }
                        let list = &mut bg[code];
                        if list.last().copied() != Some(idx_u32) {
                            if list.len() >= max_posting {
                                list.clear();
                                list.shrink_to_fit();
                                ov[code] = true;
                            } else {
                                list.push(idx_u32);
                            }
                        }
                    }
                }
            }
        }
        (bg, ov)
    } else {
        (Vec::new(), Vec::new())
    };

    let count = items.len() as u32;
    let corpus = SearchCorpus {
        orig_arena,
        lower_arena,
        items,
        char_masks,
        bigrams,
        bigram_overflow,
    };
    let old = if let Ok(mut guard) = corpus_store().write() {
        let prev = guard.insert(corpus_id.to_string(), corpus);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);
    count
}

#[inline]
fn score_corpus_item_ascii(
    corpus: &SearchCorpus,
    item: &CorpusItem,
    full_q: &[u8],
    tokens: &[&[u8]],
    cand_buf: &mut Vec<u8>,
) -> Option<f64> {
    if item.orig_len == 0 {
        return None;
    }
    if item.is_ascii {
        let lo = item.lower_off as usize;
        let cb = &corpus.lower_arena.as_bytes()[lo..lo + item.lower_len as usize];
        score_candidate_ascii(cb, full_q, tokens)
    } else {
        let oo = item.orig_off as usize;
        let orig = &corpus.orig_arena.as_bytes()[oo..oo + item.orig_len as usize];
        cand_buf.clear();
        cand_buf.extend(orig.iter().map(|&b| b.to_ascii_lowercase()));
        score_candidate_ascii(cand_buf, full_q, tokens)
    }
}

/// Queries the off-V8-heap search corpus using exact `score_candidate_ascii` /
/// `score_candidate_unicode` parity with `fuzzy_score_batch_core`.
pub fn query_search_corpus_core(
    corpus_id: &str,
    query: &str,
    limit: Option<u32>,
) -> Vec<FuzzyMatch> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let guard = match corpus_store().read() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let corpus = match guard.get(corpus_id) {
        Some(c) if !c.items.is_empty() => c,
        _ => return Vec::new(),
    };
    let cap = match limit {
        Some(0) => return Vec::new(),
        Some(n) => (n as usize).min(corpus.items.len()),
        None => 50usize.min(corpus.items.len()),
    };
    if cap == 0 {
        return Vec::new();
    }

    let mut matches: Vec<FuzzyMatch> = Vec::with_capacity(cap.min(256));

    if trimmed.is_ascii() {
        let mut full_q = Vec::with_capacity(trimmed.len());
        let mut tok_ranges: Vec<(usize, usize)> = Vec::with_capacity(8);
        let mut in_tok = false;
        let mut tstart = 0usize;
        for &b in trimmed.as_bytes() {
            if b.is_ascii_whitespace() {
                if in_tok {
                    tok_ranges.push((tstart, full_q.len()));
                    in_tok = false;
                }
            } else {
                if !in_tok {
                    if !full_q.is_empty() {
                        full_q.push(b' ');
                    }
                    tstart = full_q.len();
                    in_tok = true;
                }
                full_q.push(b.to_ascii_lowercase());
            }
        }
        if in_tok {
            tok_ranges.push((tstart, full_q.len()));
        }
        if tok_ranges.is_empty() {
            return Vec::new();
        }
        let tokens: Vec<&[u8]> = tok_ranges.iter().map(|&(a, b)| &full_q[a..b]).collect();

        let mut q_mask: u64 = 0;
        let mut max_tok_len: usize = 0;
        for &tok in &tokens {
            if tok.len() > max_tok_len {
                max_tok_len = tok.len();
            }
            for &b in tok {
                q_mask |= ascii_char_bit(b);
            }
        }

        let mut cand_buf: Vec<u8> = Vec::new();
        let mut scored_tier1: Vec<u32> = Vec::new();
        let mut early_done = false;

        // Tier 1: Bigram inverted index candidate narrowing (for ASCII tokens >= 2 chars)
        if !corpus.bigrams.is_empty() {
            let mut bigram_codes: Vec<usize> = Vec::with_capacity(16);
            let mut impossible_substr = false;
            'collect_bg: for &tok in &tokens {
                if tok.len() >= 2 {
                    for w in tok.windows(2) {
                        if let (Some(a), Some(b_ch)) =
                            (ascii_alnum_index(w[0]), ascii_alnum_index(w[1]))
                        {
                            let code = a * 36 + b_ch;
                            if !corpus.bigram_overflow[code] {
                                if corpus.bigrams[code].is_empty() {
                                    impossible_substr = true;
                                    break 'collect_bg;
                                }
                                if !bigram_codes.contains(&code) {
                                    bigram_codes.push(code);
                                }
                            }
                        }
                    }
                }
            }

            if !impossible_substr && !bigram_codes.is_empty() {
                let mut lists: Vec<&[u32]> = bigram_codes
                    .iter()
                    .map(|&code| corpus.bigrams[code].as_slice())
                    .collect();
                lists.sort_unstable_by_key(|l| l.len());
                let take_n = lists.len().min(3);

                // Provable strict upper bound for ANY candidate missing >=1 indexed bigram:
                // full_bonus == 0, missed token <= 55.0, remaining (k-1) tokens <= 150*(k-1),
                // order_bonus <= 15 (if k > 1), concise_bonus <= 20.
                let miss_upper_bound: f64 = if tokens.len() == 1 {
                    75.0
                } else {
                    55.0 + 150.0 * ((tokens.len() - 1) as f64) + 15.0 + 20.0
                };

                let mut high_count = 0usize;
                {
                    let cand_slice: &[u32] = if take_n == 1 {
                        lists[0]
                    } else {
                        scored_tier1 = intersect_sorted_u32(lists[0], lists[1]);
                        for &next_list in &lists[2..take_n] {
                            if scored_tier1.is_empty() {
                                break;
                            }
                            scored_tier1 = intersect_sorted_u32(&scored_tier1, next_list);
                        }
                        scored_tier1.as_slice()
                    };

                    for &idx in cand_slice {
                        let ui = idx as usize;
                        if (corpus.char_masks[ui] & q_mask) != q_mask {
                            continue;
                        }
                        let item = &corpus.items[ui];
                        if (item.orig_len as usize) < max_tok_len {
                            continue;
                        }
                        if let Some(score) =
                            score_corpus_item_ascii(corpus, item, &full_q, &tokens, &mut cand_buf)
                        {
                            if score > miss_upper_bound {
                                high_count += 1;
                            }
                            matches.push(FuzzyMatch { index: idx, score });
                        }
                    }
                }

                if high_count >= cap {
                    early_done = true;
                } else if take_n == 1 {
                    scored_tier1.extend_from_slice(lists[0]);
                }
            }
        }

        // Tier 2: Bitmask-pruned exact fallback so subsequence recall is 100% identical
        if !early_done {
            let mut bi = 0usize;
            let t1_len = scored_tier1.len();
            for (ui, &mask) in corpus.char_masks.iter().enumerate() {
                if (mask & q_mask) != q_mask {
                    continue;
                }
                let idx = ui as u32;
                while bi < t1_len && scored_tier1[bi] < idx {
                    bi += 1;
                }
                if bi < t1_len && scored_tier1[bi] == idx {
                    bi += 1;
                    continue;
                }
                let item = &corpus.items[ui];
                if (item.orig_len as usize) < max_tok_len {
                    continue;
                }
                if let Some(score) =
                    score_corpus_item_ascii(corpus, item, &full_q, &tokens, &mut cand_buf)
                {
                    matches.push(FuzzyMatch { index: idx, score });
                }
            }
        }
    } else {
        let q_lower = trimmed.to_lowercase();
        let raw_tokens: Vec<&str> = q_lower.split_whitespace().collect();
        if raw_tokens.is_empty() {
            return Vec::new();
        }
        let full_q = raw_tokens.join(" ");
        let tokens: Vec<&str> = full_q.split(' ').collect();
        let max_tok_len = tokens.iter().map(|t| t.len()).max().unwrap_or(0);

        for (ui, item) in corpus.items.iter().enumerate() {
            if item.lower_len == 0 || (item.lower_len as usize) < max_tok_len {
                continue;
            }
            let lo = item.lower_off as usize;
            let cand = &corpus.lower_arena[lo..lo + item.lower_len as usize];
            if let Some(score) = score_candidate_unicode(cand, &full_q, &tokens) {
                matches.push(FuzzyMatch {
                    index: ui as u32,
                    score,
                });
            }
        }
    }

    let cmp = |a: &FuzzyMatch, b: &FuzzyMatch| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.index.cmp(&b.index))
    };
    if matches.len() > cap {
        matches.select_nth_unstable_by(cap, cmp);
        matches.truncate(cap);
    }
    matches.sort_unstable_by(cmp);
    matches
}

/// Removes `corpus_id` from the off-V8-heap search corpus store and returns whether it existed.
pub fn clear_search_corpus_core(corpus_id: &str) -> bool {
    let old = if let Ok(mut guard) = corpus_store().write() {
        let prev = guard.remove(corpus_id);
        drop(guard);
        prev
    } else {
        None
    };
    let existed = old.is_some();
    drop(old);
    existed
}

#[cfg(not(test))]
#[napi(js_name = "fuzzyScoreBatchNative")]
pub fn fuzzy_score_batch_native(
    query: String,
    candidates: Vec<String>,
    limit: Option<u32>,
) -> Vec<FuzzyMatch> {
    fuzzy_score_batch_core(&query, &candidates, limit)
}

#[cfg(not(test))]
#[napi(js_name = "loadSearchCorpusNative")]
pub fn load_search_corpus_native(corpus_id: String, items_json: String) -> u32 {
    load_search_corpus_core(&corpus_id, &items_json)
}

#[cfg(not(test))]
#[napi(js_name = "querySearchCorpusNative")]
pub fn query_search_corpus_native(
    corpus_id: String,
    query: String,
    limit: Option<u32>,
) -> Vec<FuzzyMatch> {
    query_search_corpus_core(&corpus_id, &query, limit)
}

#[cfg(not(test))]
#[napi(js_name = "clearSearchCorpusNative")]
pub fn clear_search_corpus_native(corpus_id: String) -> bool {
    clear_search_corpus_core(&corpus_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_ranks_exact_prefix_word_boundary_substring_subsequence_in_order() {
        let candidates = vec![
            "HBO Max",  // 0: no match
            "E S P N",  // 1: subsequence
            "MyESPN",   // 2: mid-word substring
            "Sky ESPN", // 3: word-boundary substring
            "ESPN HD",  // 4: prefix
            "ESPN",     // 5: exact
        ];
        let res = fuzzy_score_batch_core("espn", &candidates, Some(10));
        let indices: Vec<u32> = res.iter().map(|m| m.index).collect();
        assert_eq!(indices, vec![5, 4, 3, 2, 1], "got {:?}", res);
        for w in res.windows(2) {
            assert!(w[0].score > w[1].score, "strictly descending: {:?}", res);
        }
    }

    #[test]
    fn fuzzy_multi_token_matching_and_token_order_preference() {
        let candidates = vec![
            "Bad Breaking",           // 0: out-of-order
            "Breaking Bad",           // 1: exact
            "Breaking Bad (2008)",    // 2: prefix
            "The Breaking Bad Movie", // 3: word-boundary full
            "Breaking Really Bad",    // 4: in-order separate tokens
            "Breaking Only",          // 5: missing second token
        ];
        let res = fuzzy_score_batch_core("  Breaking   Bad ", &candidates, Some(10));
        let indices: Vec<u32> = res.iter().map(|m| m.index).collect();
        assert_eq!(indices, vec![1, 2, 3, 4, 0], "got {:?}", res);
    }

    #[test]
    fn fuzzy_is_ascii_case_insensitive_and_tiebreaks_by_index_asc() {
        let candidates = vec!["Alpha", "ALPHA", "alpha", "Beta"];
        let res = fuzzy_score_batch_core("aLpHa", &candidates, Some(10));
        let indices: Vec<u32> = res.iter().map(|m| m.index).collect();
        assert_eq!(indices, vec![0, 1, 2]);
        assert_eq!(res[0].score, res[1].score);
        assert_eq!(res[1].score, res[2].score);
    }

    #[test]
    fn fuzzy_respects_limit_default_and_zero() {
        let candidates: Vec<String> = (0..120).map(|i| format!("Channel {i}")).collect();
        let def = fuzzy_score_batch_core("channel", &candidates, None);
        assert_eq!(def.len(), 50);

        let top5 = fuzzy_score_batch_core("channel", &candidates, Some(5));
        assert_eq!(top5.len(), 5);

        let zero = fuzzy_score_batch_core("channel", &candidates, Some(0));
        assert!(zero.is_empty());
    }

    #[test]
    fn fuzzy_handles_empty_query_empty_candidates_and_no_matches() {
        let candidates = vec!["", "   ", "BBC One"];
        assert!(fuzzy_score_batch_core("", &candidates, Some(10)).is_empty());
        assert!(fuzzy_score_batch_core("   ", &candidates, Some(10)).is_empty());
        let empty: Vec<String> = Vec::new();
        assert!(fuzzy_score_batch_core("bbc", &empty, Some(10)).is_empty());
        assert!(fuzzy_score_batch_core("zzzz", &candidates, Some(10)).is_empty());
    }

    #[test]
    fn fuzzy_handles_multibyte_utf8_queries_and_candidates() {
        let candidates = vec![
            "Новости дня",
            "Café Parisien",
            "CAFÉ",
            "日本の映画",
            "映画館 東京",
        ];
        let res_fr = fuzzy_score_batch_core("café", &candidates, Some(10));
        assert_eq!(
            res_fr.iter().map(|m| m.index).collect::<Vec<_>>(),
            vec![2, 1]
        );

        let res_jp = fuzzy_score_batch_core("映画", &candidates, Some(10));
        assert_eq!(
            res_jp.iter().map(|m| m.index).collect::<Vec<_>>(),
            vec![4, 3]
        );

        let res_ru = fuzzy_score_batch_core("НОВОСТИ", &candidates, Some(10));
        assert_eq!(res_ru.iter().map(|m| m.index).collect::<Vec<_>>(), vec![0]);
    }

    #[test]
    fn fuzzy_handles_large_50k_candidate_batch_fast_and_accurately() {
        let mut candidates: Vec<String> = (0..50_000)
            .map(|i| format!("US | Channel Group {} Live HD", i))
            .collect();
        candidates[12_345] = "Sky Sports Premier League".to_string();
        candidates[42_000] = "Sky Sports".to_string();
        candidates[3_333] = "My Sky Sports News".to_string();

        let res = fuzzy_score_batch_core("sky sports", &candidates, Some(5));
        assert_eq!(res.len(), 3);
        assert_eq!(res[0].index, 42_000);
        assert_eq!(res[1].index, 12_345);
        assert_eq!(res[2].index, 3_333);
    }

    fn encode_json_string_array<S: AsRef<str>>(items: &[S]) -> String {
        let mut out = String::with_capacity(items.len() * 24 + 2);
        out.push('[');
        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            for ch in item.as_ref().chars() {
                match ch {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    c => out.push(c),
                }
            }
            out.push('"');
        }
        out.push(']');
        out
    }

    #[test]
    fn corpus_loads_string_array_and_matches_fuzzy_batch_exact_parity() {
        let cid = "unit-test-corpus-basic";
        let candidates = vec![
            "HBO Max",
            "E S P N",
            "MyESPN",
            "Sky ESPN",
            "ESPN HD",
            "ESPN",
            "Breaking Bad",
            "Bad Breaking",
            "Breaking Really Bad",
            "",
            "   ",
        ];
        let json = encode_json_string_array(&candidates);
        assert_eq!(load_search_corpus_core(cid, &json), candidates.len() as u32);

        for (q, lim) in [
            ("espn", Some(10)),
            ("espn", Some(3)),
            ("  Breaking   Bad ", Some(10)),
            ("hbo", Some(10)),
            ("e", Some(10)),
            ("nomatch", Some(10)),
            ("", Some(10)),
            ("   ", Some(10)),
            ("espn", Some(0)),
            ("espn", None),
        ] {
            let got = query_search_corpus_core(cid, q, lim);
            let want = fuzzy_score_batch_core(q, &candidates, lim);
            assert_eq!(got, want, "parity mismatch for q={q:?} lim={lim:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_loads_object_array_text_title_name_priority_and_nested_skips() {
        let cid = "unit-test-corpus-objects";
        let json = "\u{feff}[\n  {\"id\":1,\"meta\":{\"nested\":[1,true,null,\"}\"]},\"name\":\"FallbackName\",\"title\":\"MiddleTitle\",\"text\":\"Primary Text\"},\n  {\"title\":\"Movie Title\",\"name\":\"Alt Name\",\"extra\":42},\n  {\"name\":\"Channel Name Only\"},\n  {\"text\":\"\",\"title\":\"NonEmpty Title\"},\n  \"Plain String Item\",\n  null,\n  {\"unrelated\":true},\n  {\"name\":\"Final Item\"}\n]";
        assert_eq!(load_search_corpus_core(cid, json), 8);

        let expected_texts = vec![
            "Primary Text",
            "Movie Title",
            "Channel Name Only",
            "NonEmpty Title",
            "Plain String Item",
            "",
            "",
            "Final Item",
        ];

        for q in [
            "primary text",
            "fallbackname",
            "movie title",
            "channel name",
            "nonempty",
            "plain string",
            "final",
            "item",
        ] {
            let got = query_search_corpus_core(cid, q, Some(20));
            let want = fuzzy_score_batch_core(q, &expected_texts, Some(20));
            assert_eq!(got, want, "object corpus parity mismatch for q={q:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_handles_json_escapes_surrogate_pairs_and_utf8_parity() {
        let cid = "unit-test-corpus-utf8";
        let json = r#"[
            "BBC \"World\" \u00c9dition \uD83C\uDFAC",
            "Café Parisien",
            "CAFÉ",
            "Новости дня",
            "日本の映画",
            "映画館 東京",
            "ESPN\/HD\\Live",
            "Lone \uD800 surrogate"
        ]"#;
        assert_eq!(load_search_corpus_core(cid, json), 8);

        let expected = vec![
            "BBC \"World\" Édition 🎬",
            "Café Parisien",
            "CAFÉ",
            "Новости дня",
            "日本の映画",
            "映画館 東京",
            "ESPN/HD\\Live",
            "Lone \u{FFFD} surrogate",
        ];

        for q in [
            "\"world\" édition 🎬",
            "café",
            "CAF",
            "новости",
            "НОВОСТИ",
            "映画",
            "espn/hd\\live",
            "surrogate",
        ] {
            let got = query_search_corpus_core(cid, q, Some(10));
            let want = fuzzy_score_batch_core(q, &expected, Some(10));
            assert_eq!(got, want, "utf8 parity mismatch for q={q:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_bigram_index_and_subsequence_fallback_exact_parity_1k() {
        let cid = "unit-test-corpus-1k-parity";
        let mut items: Vec<String> = (0..1_000)
            .map(|i| {
                if i % 200 == 0 {
                    format!("Sky Sports Premier League {i}")
                } else if i % 250 == 1 {
                    format!("S k y   S p o r t s {i}")
                } else if i == 333 {
                    "Zebra Zoo Documentary".to_string()
                } else if i == 444 {
                    "E S P N Live Feed".to_string()
                } else if i == 555 {
                    "ESPN 4K".to_string()
                } else if i % 50 == 0 {
                    format!("Café Cinéma Français {i}")
                } else if i % 10 == 0 {
                    format!("News HD Channel {i}")
                } else {
                    format!("Entertainment Stream {i}")
                }
            })
            .collect();
        items[777] = "Sky Sports".to_string();

        let json = encode_json_string_array(&items);
        assert_eq!(load_search_corpus_core(cid, &json), 1_000);

        let cases: &[(&str, Option<u32>)] = &[
            ("sky sports", Some(50)), // substring + subsequence fallback
            ("sky sports", Some(3)),  // tier-1 early exit possible
            ("zz", Some(20)),         // empty bigram list -> subsequence "Zebra Zoo"
            ("espn", Some(10)),       // 1 substring + 1 subsequence ("E S P N")
            ("news hd", Some(50)),    // >50 substring matches -> tier-1 early exit!
            ("news hd", Some(10)),
            ("channel", Some(50)),
            ("stream", Some(50)),   // overflowed common bigrams
            ("s", Some(25)),        // 1-char query
            ("s 7", Some(25)),      // two 1-char tokens
            ("a sports", Some(25)), // mixed 1-char + multi-char token
            ("caf", Some(30)),      // ASCII query matching non-ASCII items
            ("café", Some(30)),     // Unicode query
            ("premier 200", Some(10)),
            ("qqqzzz", Some(10)), // zero matches
            ("hd", None),
            ("hd", Some(0)),
        ];

        for &(q, lim) in cases {
            let got = query_search_corpus_core(cid, q, lim);
            let want = fuzzy_score_batch_core(q, &items, lim);
            assert_eq!(got, want, "1k parity mismatch for q={q:?} lim={lim:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_handles_empty_malformed_and_truncated_json_without_panic() {
        let cid = "unit-test-corpus-malformed";
        assert_eq!(load_search_corpus_core(cid, ""), 0);
        assert_eq!(load_search_corpus_core(cid, "   "), 0);
        assert_eq!(load_search_corpus_core(cid, "[]"), 0);
        assert_eq!(load_search_corpus_core(cid, "{}"), 0);
        assert_eq!(load_search_corpus_core(cid, "not json"), 0);
        assert!(query_search_corpus_core(cid, "anything", Some(10)).is_empty());

        // Truncated string array preserves already-parsed valid strings
        assert_eq!(
            load_search_corpus_core(cid, r#"["Alpha","Beta","Truncated"#),
            2
        );
        assert_eq!(
            query_search_corpus_core(cid, "beta", Some(10))
                .iter()
                .map(|m| m.index)
                .collect::<Vec<_>>(),
            vec![1]
        );

        // Truncated object array preserves valid preceding objects
        assert_eq!(
            load_search_corpus_core(cid, r#"[{"title":"First"},{"title":"Cut"#),
            1
        );
        assert_eq!(
            query_search_corpus_core(cid, "first", Some(10))
                .iter()
                .map(|m| m.index)
                .collect::<Vec<_>>(),
            vec![0]
        );

        // Non-string primitives preserve 0-based index alignment; non-ASCII escape doesn't panic
        assert_eq!(
            load_search_corpus_core(cid, "[null, 42, true, [1,2], \"\\é Valid\"]"),
            5
        );
        assert_eq!(
            query_search_corpus_core(cid, "valid", Some(10))
                .iter()
                .map(|m| m.index)
                .collect::<Vec<_>>(),
            vec![4]
        );

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_reload_clear_and_isolation_semantics() {
        let cid_a = "unit-test-corpus-iso-a";
        let cid_b = "unit-test-corpus-iso-b";

        assert!(!clear_search_corpus_core("unit-test-corpus-never-existed"));

        assert_eq!(
            load_search_corpus_core(cid_a, r#"["Old Alpha","Old Beta"]"#),
            2
        );
        assert_eq!(load_search_corpus_core(cid_b, r#"["Keep Gamma"]"#), 1);
        assert_eq!(query_search_corpus_core(cid_a, "old", Some(10)).len(), 2);

        // Reload cid_a replaces old corpus without touching cid_b
        assert_eq!(load_search_corpus_core(cid_a, r#"["Fresh Delta"]"#), 1);
        assert!(query_search_corpus_core(cid_a, "old", Some(10)).is_empty());
        assert_eq!(query_search_corpus_core(cid_a, "fresh", Some(10)).len(), 1);
        assert_eq!(query_search_corpus_core(cid_b, "gamma", Some(10)).len(), 1);

        assert!(clear_search_corpus_core(cid_a));
        assert!(!clear_search_corpus_core(cid_a));
        assert!(query_search_corpus_core(cid_a, "fresh", Some(10)).is_empty());
        assert_eq!(query_search_corpus_core(cid_b, "gamma", Some(10)).len(), 1);

        assert!(clear_search_corpus_core(cid_b));
    }

    #[test]
    fn corpus_respects_limit_default_zero_and_unknown_corpus() {
        let cid = "unit-test-corpus-limits";
        let items: Vec<String> = (0..120).map(|i| format!("Channel {i}")).collect();
        let json = encode_json_string_array(&items);
        assert_eq!(load_search_corpus_core(cid, &json), 120);

        assert_eq!(query_search_corpus_core(cid, "channel", None).len(), 50);
        assert_eq!(query_search_corpus_core(cid, "channel", Some(5)).len(), 5);
        assert!(query_search_corpus_core(cid, "channel", Some(0)).is_empty());
        assert_eq!(
            query_search_corpus_core(cid, "channel", Some(500)).len(),
            120
        );
        assert!(query_search_corpus_core("unknown-corpus-id", "channel", Some(10)).is_empty());

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_non_ascii_items_with_ascii_and_unicode_queries_exact_parity() {
        let cid = "unit-test-corpus-nonascii";
        let mut items: Vec<String> = (0..80).map(|i| format!("General Channel {i}")).collect();
        items.push("CAFÉ".to_string());
        items.push("Émission Spéciale".to_string());
        items.push("İstanbul Live".to_string());
        items.push("Straße TV".to_string());
        items.push("日本のESPN".to_string());
        items.push("ΠΌΛΙΣ".to_string());

        let json = encode_json_string_array(&items);
        assert_eq!(load_search_corpus_core(cid, &json), items.len() as u32);

        for q in [
            "caf",
            "espn",
            "live",
            "i",
            "café",
            "émission",
            "日本",
            "πόλι",
            "πόλις",
        ] {
            let got = query_search_corpus_core(cid, q, Some(20));
            let want = fuzzy_score_batch_core(q, &items, Some(20));
            assert_eq!(got, want, "non-ascii parity mismatch for q={q:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_50k_scale_exact_parity_with_fuzzy_batch() {
        let cid = "unit-test-corpus-50k";
        let mut candidates: Vec<String> = (0..50_000)
            .map(|i| format!("US | Channel Group {i} Live HD"))
            .collect();
        candidates[12_345] = "Sky Sports Premier League".to_string();
        candidates[42_000] = "Sky Sports".to_string();
        candidates[3_333] = "My Sky Sports News".to_string();
        candidates[49_999] = "S k y   S p o r t s".to_string();

        let json = encode_json_string_array(&candidates);
        assert_eq!(load_search_corpus_core(cid, &json), 50_000);

        for (q, lim) in [
            ("sky sports", Some(10)),
            ("sky sports", Some(2)),
            ("premier league", Some(5)),
            ("group 4200", Some(20)),
            ("live hd", Some(50)),
            ("zzzznomatch", Some(10)),
        ] {
            let got = query_search_corpus_core(cid, q, lim);
            let want = fuzzy_score_batch_core(q, &candidates, lim);
            assert_eq!(got, want, "50k parity mismatch for q={q:?} lim={lim:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }

    #[test]
    fn corpus_40_repeated_queries_over_10k_items_parity() {
        let cid = "unit-test-corpus-10k-40q";
        let prefixes = [
            "Breaking Bad",
            "Dune 4K",
            "BBC News",
            "Sky Sports",
            "ESPN HD",
            "National Geographic",
            "Arte Français",
            "NHK 東京",
            "CNN International",
            "Discovery Science",
        ];
        let items: Vec<String> = (0..10_000)
            .map(|i| {
                format!(
                    "{} S{:02}E{:02} #{}",
                    prefixes[i % prefixes.len()],
                    i % 10,
                    i % 24,
                    i
                )
            })
            .collect();

        let json = encode_json_string_array(&items);
        assert_eq!(load_search_corpus_core(cid, &json), 10_000);

        let queries = [
            "breaking bad",
            "dune 4k",
            "bbc news",
            "sky sports",
            "espn hd",
            "national geographic",
            "arte",
            "français",
            "nhk",
            "東京",
            "cnn",
            "discovery",
            "science",
            "s05e12",
            "s00e00",
            "#9999",
            "#1234",
            "bad breaking",
            "dune #4001",
            "bbc s03",
            "sky #5003",
            "espn #444",
            "geo",
            "intl",
            "inter",
            "disc sci",
            "b b c",
            "d u n e",
            "s09e23",
            "news #202",
            "sports #303",
            "hd #404",
            "4k #501",
            "breaking s01",
            "nat geo",
            "arte #606",
            "cnn #808",
            "nhk #707",
            "zzznomatch",
            "   ",
        ];
        assert_eq!(queries.len(), 40);

        for q in queries {
            let got = query_search_corpus_core(cid, q, Some(20));
            let want = fuzzy_score_batch_core(q, &items, Some(20));
            assert_eq!(got, want, "10k 40-query parity mismatch for q={q:?}");
        }

        assert!(clear_search_corpus_core(cid));
    }
}
