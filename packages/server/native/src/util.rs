//! Shared zero-cost byte, lowercase, XML entity, bigram index, and lock helpers
//! used across the native N-API crate.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::RwLock;

pub(crate) const MAX_ARENA_BYTES: usize = (u32::MAX as usize) - 65_536;
pub(crate) const BIGRAM_BUCKETS: usize = 36 * 36;

#[inline(always)]
pub(crate) fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline(always)]
pub(crate) fn starts_icase(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay[..needle.len()].eq_ignore_ascii_case(needle)
}

#[inline(always)]
pub(crate) fn eq_icase(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.eq_ignore_ascii_case(b)
}

#[inline]
pub(crate) fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[inline]
pub(crate) fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

#[inline]
pub(crate) fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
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
        let rel = hay[i..=limit].iter().position(|&b| b == first)?;
        let at = i + rel;
        if hay[at + last_off] == last && hay[at + 1..at + last_off] == needle[1..last_off] {
            return Some(at);
        }
        i = at + 1;
    }
    None
}

#[inline]
pub(crate) fn push_lower_str(out: &mut String, s: &str) {
    if s.is_ascii() {
        let start = out.len();
        out.push_str(s);
        out[start..].make_ascii_lowercase();
    } else {
        for c in s.chars() {
            for lc in c.to_lowercase() {
                out.push(lc);
            }
        }
    }
}

#[inline]
pub(crate) fn trim_to_lower(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(trimmed.len());
    push_lower_str(&mut out, trimmed);
    out
}

const XML_ENTITIES: [(&[u8], char); 6] = [
    (b"amp;", '&'),
    (b"lt;", '<'),
    (b"gt;", '>'),
    (b"quot;", '"'),
    (b"#39;", '\''),
    (b"apos;", '\''),
];

pub(crate) fn push_xml_decoded<const ICASE: bool>(out: &mut String, s: &str) {
    let b = s.as_bytes();
    if !b.contains(&b'&') {
        out.push_str(s);
        return;
    }
    let len = b.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < len {
        if b[i] == b'&' {
            let rest = &b[i + 1..];
            let mut matched: Option<(char, usize)> = None;
            for &(pat, ch) in &XML_ENTITIES {
                let hit = if ICASE {
                    starts_icase(rest, pat)
                } else {
                    rest.starts_with(pat)
                };
                if hit {
                    matched = Some((ch, pat.len() + 1));
                    break;
                }
            }
            if let Some((c, skip)) = matched {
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
}

#[inline(always)]
pub(crate) fn ascii_alnum_index(b: u8) -> Option<usize> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as usize),
        b'a'..=b'z' => Some((b - b'a' + 10) as usize),
        _ => None,
    }
}

pub(crate) fn intersect_sorted_u32(a: &[u32], b: &[u32]) -> Vec<u32> {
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

pub(crate) struct AsciiBigramIndex {
    pub buckets: Vec<Vec<u32>>,
    pub overflow: Vec<bool>,
}

impl AsciiBigramIndex {
    pub fn empty() -> Self {
        Self {
            buckets: Vec::new(),
            overflow: Vec::new(),
        }
    }

    pub fn new_for_len(n: usize, min_len: usize) -> Option<(Self, usize)> {
        if n < min_len {
            return None;
        }
        let max_posting = (n / 2).clamp(512, 65_536);
        Some((
            Self {
                buckets: vec![Vec::new(); BIGRAM_BUCKETS],
                overflow: vec![false; BIGRAM_BUCKETS],
            },
            max_posting,
        ))
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.buckets.is_empty()
    }

    #[inline]
    pub fn add_bytes<const LOWER: bool>(&mut self, bytes: &[u8], idx: u32, max_posting: usize) {
        if bytes.len() < 2 {
            return;
        }
        for w in bytes.windows(2) {
            let b0 = if LOWER {
                w[0].to_ascii_lowercase()
            } else {
                w[0]
            };
            let b1 = if LOWER {
                w[1].to_ascii_lowercase()
            } else {
                w[1]
            };
            if let (Some(a), Some(b_ch)) = (ascii_alnum_index(b0), ascii_alnum_index(b1)) {
                let code = a * 36 + b_ch;
                if self.overflow[code] {
                    continue;
                }
                let list = &mut self.buckets[code];
                if list.last().copied() != Some(idx) {
                    if list.len() >= max_posting {
                        list.clear();
                        list.shrink_to_fit();
                        self.overflow[code] = true;
                    } else {
                        list.push(idx);
                    }
                }
            }
        }
    }

    /// Returns `None` if an active bigram has zero postings (impossible match),
    /// otherwise returns sorted-by-length posting lists.
    pub fn collect_query_lists(&self, tokens: &[&[u8]]) -> Option<Vec<&[u32]>> {
        let mut codes: Vec<usize> = Vec::with_capacity(16);
        for &tok in tokens {
            if tok.len() >= 2 {
                for w in tok.windows(2) {
                    if let (Some(a), Some(b_ch)) =
                        (ascii_alnum_index(w[0]), ascii_alnum_index(w[1]))
                    {
                        let code = a * 36 + b_ch;
                        if !self.overflow[code] {
                            if self.buckets[code].is_empty() {
                                return None;
                            }
                            if !codes.contains(&code) {
                                codes.push(code);
                            }
                        }
                    }
                }
            }
        }
        let mut lists: Vec<&[u32]> = codes
            .into_iter()
            .map(|code| self.buckets[code].as_slice())
            .collect();
        lists.sort_unstable_by_key(|l| l.len());
        Some(lists)
    }
}

#[inline]
pub(crate) fn rwlock_replace<T>(lock: &RwLock<T>, val: T) {
    let old = if let Ok(mut guard) = lock.write() {
        let prev = std::mem::replace(&mut *guard, val);
        drop(guard);
        Some(prev)
    } else {
        None
    };
    drop(old);
}

#[inline]
pub(crate) fn rwlock_map_insert<K: Eq + Hash, V>(lock: &RwLock<HashMap<K, V>>, key: K, val: V) {
    let old = if let Ok(mut guard) = lock.write() {
        let prev = guard.insert(key, val);
        drop(guard);
        prev
    } else {
        None
    };
    drop(old);
}

#[inline]
pub(crate) fn rwlock_map_remove<K, Q, V>(lock: &RwLock<HashMap<K, V>>, key: &Q) -> bool
where
    K: Eq + Hash + Borrow<Q>,
    Q: Eq + Hash + ?Sized,
{
    let old = if let Ok(mut guard) = lock.write() {
        let prev = guard.remove(key);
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
pub(crate) fn napi_panic_err(payload: Box<dyn std::any::Any + Send>) -> napi::Error {
    let msg = if let Some(s) = payload.downcast_ref::<&str>() {
        *s
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.as_str()
    } else {
        "unknown panic"
    };
    napi::Error::from_reason(format!("native panic: {msg}"))
}

#[cfg(not(test))]
#[inline]
pub(crate) fn napi_catch<T>(f: impl FnOnce() -> T) -> napi::Result<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).map_err(napi_panic_err)
}

#[cfg(not(test))]
#[inline]
pub(crate) fn napi_catch_result<T>(f: impl FnOnce() -> napi::Result<T>) -> napi::Result<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(res) => res,
        Err(payload) => Err(napi_panic_err(payload)),
    }
}
