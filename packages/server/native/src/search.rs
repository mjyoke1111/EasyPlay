//! Fast ASCII-case-insensitive (with Unicode fallback) multi-token fuzzy batch scorer.
//!
//! Ranks prefix > word-boundary substring > substring > subsequence across large
//! candidate lists with zero per-candidate heap allocations and O(N + K log K) top-K selection.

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
        if let Some(rel) = hay[i..=limit].iter().position(|&b| b == first) {
            let at = i + rel;
            if (at == 0 || is_word_sep(hay[at - 1])) && &hay[at..at + nlen] == needle {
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

    let raw = 20.0
        + (consecutive as f64) * 8.0
        + (boundary_hits as f64) * 10.0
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
    s[..byte_pos]
        .chars()
        .next_back()
        .map(|c| !c.is_alphanumeric())
        .unwrap_or(true)
}

#[inline]
fn is_unicode_boundary_after(s: &str, byte_end: usize) -> bool {
    if byte_end >= s.len() {
        return true;
    }
    s[byte_end..]
        .chars()
        .next()
        .map(|c| !c.is_alphanumeric())
        .unwrap_or(true)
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

    let raw = 20.0
        + (consecutive as f64) * 8.0
        + (boundary_hits as f64) * 10.0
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

#[cfg(not(test))]
#[napi(js_name = "fuzzyScoreBatchNative")]
pub fn fuzzy_score_batch_native(
    query: String,
    candidates: Vec<String>,
    limit: Option<u32>,
) -> Vec<FuzzyMatch> {
    fuzzy_score_batch_core(&query, &candidates, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_ranks_exact_prefix_word_boundary_substring_subsequence_in_order() {
        let candidates = vec![
            "HBO Max",        // 0: no match
            "E S P N",        // 1: subsequence
            "MyESPN",         // 2: mid-word substring
            "Sky ESPN",       // 3: word-boundary substring
            "ESPN HD",        // 4: prefix
            "ESPN",           // 5: exact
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
            "Bad Breaking",             // 0: out-of-order
            "Breaking Bad",             // 1: exact
            "Breaking Bad (2008)",      // 2: prefix
            "The Breaking Bad Movie",   // 3: word-boundary full
            "Breaking Really Bad",      // 4: in-order separate tokens
            "Breaking Only",            // 5: missing second token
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
        assert_eq!(res_fr.iter().map(|m| m.index).collect::<Vec<_>>(), vec![2, 1]);

        let res_jp = fuzzy_score_batch_core("映画", &candidates, Some(10));
        assert_eq!(res_jp.iter().map(|m| m.index).collect::<Vec<_>>(), vec![4, 3]);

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
}
