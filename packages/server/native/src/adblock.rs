//! Native Rust 174k+ domain adblock matcher stored outside the V8 heap.
//!
//! Uses a single contiguous UTF-8 `String` arena + inline FxHash open-addressed
//! table (zero per-domain heap allocations, zero external crates, zero V8 GC
//! pressure) while matching exact hosts and parent domains in ~60 ns.

use std::sync::{OnceLock, RwLock};

#[cfg(not(test))]
use napi_derive::napi;

const MAX_ARENA_BYTES: usize = (u32::MAX as usize) - 65_536;
const MAX_SLOTS: usize = 1 << 24;
const FX_SEED: u64 = 0x517cc1b727220a95;

#[inline(always)]
fn fx_hash_bytes(mut bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0;
    while bytes.len() >= 8 {
        let word = u64::from_ne_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]);
        hash = (hash.rotate_left(5) ^ word).wrapping_mul(FX_SEED);
        bytes = &bytes[8..];
    }
    if bytes.len() >= 4 {
        let word = u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
        hash = (hash.rotate_left(5) ^ word).wrapping_mul(FX_SEED);
        bytes = &bytes[4..];
    }
    if bytes.len() >= 2 {
        let word = u16::from_ne_bytes([bytes[0], bytes[1]]) as u64;
        hash = (hash.rotate_left(5) ^ word).wrapping_mul(FX_SEED);
        bytes = &bytes[2..];
    }
    if !bytes.is_empty() {
        hash = (hash.rotate_left(5) ^ (bytes[0] as u64)).wrapping_mul(FX_SEED);
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(0xff51afd7ed558ccd);
    hash ^= hash >> 33;
    hash
}

/// Single contiguous arena + power-of-two open-addressed FxHash table.
/// Each non-zero slot encodes `((offset_u32 as u64) << 32) | (len_u32 as u64)`.
/// Since empty domains are never inserted, `len >= 1`, so `slot == 0` uniquely marks empty.
struct DomainArenaSet {
    arena: String,
    slots: Vec<u64>,
    count: usize,
}

impl DomainArenaSet {
    fn new() -> Self {
        Self {
            arena: String::new(),
            slots: Vec::new(),
            count: 0,
        }
    }

    fn with_capacity(approx_domains: usize, approx_bytes: usize) -> Self {
        if approx_domains == 0 {
            return Self::new();
        }
        let target_slots = (approx_domains.saturating_mul(10) / 6)
            .clamp(64, MAX_SLOTS)
            .next_power_of_two()
            .min(MAX_SLOTS);
        Self {
            arena: String::with_capacity(approx_bytes.min(32 * 1024 * 1024)),
            slots: vec![0u64; target_slots],
            count: 0,
        }
    }

    #[inline]
    fn len(&self) -> usize {
        self.count
    }

    fn rehash(&mut self) {
        let new_cap = if self.slots.is_empty() {
            64
        } else {
            self.slots.len().saturating_mul(2).min(MAX_SLOTS)
        };
        if new_cap <= self.slots.len() {
            return;
        }
        let mut new_slots = vec![0u64; new_cap];
        let mask = new_cap - 1;
        let ab = self.arena.as_bytes();
        for &slot in &self.slots {
            if slot == 0 {
                continue;
            }
            let off = (slot >> 32) as usize;
            let len = (slot & 0xFFFF_FFFF) as usize;
            let mut idx = (fx_hash_bytes(&ab[off..off + len]) as usize) & mask;
            while new_slots[idx] != 0 {
                idx = (idx + 1) & mask;
            }
            new_slots[idx] = slot;
        }
        self.slots = new_slots;
    }

    #[inline]
    fn insert(&mut self, domain: &str) -> bool {
        if domain.is_empty() {
            return false;
        }
        if self.slots.is_empty()
            || self.count.saturating_mul(10) >= self.slots.len().saturating_mul(6)
        {
            if self.slots.len() >= MAX_SLOTS
                && self.count.saturating_mul(10) >= self.slots.len().saturating_mul(8)
            {
                return false;
            }
            self.rehash();
        }
        let key = domain.as_bytes();
        let key_len = key.len();
        let mask = self.slots.len() - 1;
        let mut idx = (fx_hash_bytes(key) as usize) & mask;
        {
            let ab = self.arena.as_bytes();
            loop {
                let slot = self.slots[idx];
                if slot == 0 {
                    break;
                }
                let slen = (slot & 0xFFFF_FFFF) as usize;
                if slen == key_len {
                    let soff = (slot >> 32) as usize;
                    if &ab[soff..soff + slen] == key {
                        return false;
                    }
                }
                idx = (idx + 1) & mask;
            }
        }
        let off = self.arena.len();
        if off.saturating_add(key_len) > MAX_ARENA_BYTES {
            return false;
        }
        self.arena.push_str(domain);
        self.slots[idx] = ((off as u64) << 32) | (key_len as u64);
        self.count += 1;
        true
    }

    #[inline]
    fn contains(&self, domain: &str) -> bool {
        if self.count == 0 || self.slots.is_empty() || domain.is_empty() {
            return false;
        }
        let key = domain.as_bytes();
        let key_len = key.len();
        let mask = self.slots.len() - 1;
        let mut idx = (fx_hash_bytes(key) as usize) & mask;
        let ab = self.arena.as_bytes();
        loop {
            let slot = self.slots[idx];
            if slot == 0 {
                return false;
            }
            let slen = (slot & 0xFFFF_FFFF) as usize;
            if slen == key_len {
                let soff = (slot >> 32) as usize;
                if &ab[soff..soff + slen] == key {
                    return true;
                }
            }
            idx = (idx + 1) & mask;
        }
    }
}

static BLOCKLIST: OnceLock<RwLock<DomainArenaSet>> = OnceLock::new();

fn store() -> &'static RwLock<DomainArenaSet> {
    BLOCKLIST.get_or_init(|| RwLock::new(DomainArenaSet::new()))
}

#[inline]
fn insert_lowercased(set: &mut DomainArenaSet, host: &str, scratch: &mut String) {
    if host.is_empty() {
        return;
    }
    if host.is_ascii() {
        if host.bytes().all(|b| !b.is_ascii_uppercase()) {
            set.insert(host);
        } else {
            scratch.clear();
            for b in host.bytes() {
                scratch.push(b.to_ascii_lowercase() as char);
            }
            set.insert(scratch);
        }
    } else {
        let lower = host.to_lowercase();
        set.insert(&lower);
    }
}

pub fn load_blocklist_into(text: &str, seed_hosts: &[String], min_domains: Option<u32>) -> u32 {
    let approx = seed_hosts
        .len()
        .saturating_add(text.len() / 22)
        .min(2_000_000);
    let approx_bytes = text
        .len()
        .saturating_add(seed_hosts.len().saturating_mul(20));
    let mut set = DomainArenaSet::with_capacity(approx, approx_bytes);
    let mut scratch = String::with_capacity(128);

    for s in seed_hosts {
        let trimmed = s.trim().trim_end_matches('.');
        insert_lowercased(&mut set, trimmed, &mut scratch);
    }
    for raw in text.split('\n') {
        let line = raw.trim();
        if line.is_empty() || line.as_bytes()[0] == b'#' {
            continue;
        }
        // Handle both plain wildcard domain lists and hosts-format "0.0.0.0 domain"
        let stripped = if let Some(rest) = line.strip_prefix("0.0.0.0") {
            if rest.is_empty() {
                ""
            } else if rest.starts_with([' ', '\t']) {
                rest.trim_start()
            } else {
                line
            }
        } else if let Some(rest) = line.strip_prefix("127.0.0.1") {
            if rest.is_empty() {
                ""
            } else if rest.starts_with([' ', '\t']) {
                rest.trim_start()
            } else {
                line
            }
        } else {
            line
        };
        let host = match stripped.find('#') {
            Some(pos) => stripped[..pos].trim(),
            None => stripped,
        }
        .trim_end_matches('.');
        insert_lowercased(&mut set, host, &mut scratch);
    }

    let count = set.len() as u32;
    if min_domains.is_some_and(|min| count < min) {
        return 0;
    }

    let old = if let Ok(mut guard) = store().write() {
        let prev = std::mem::replace(&mut *guard, set);
        drop(guard);
        Some(prev)
    } else {
        None
    };
    drop(old);
    count
}

#[inline]
fn lookup_with_parents(set: &DomainArenaSet, lower: &str) -> bool {
    if set.contains(lower) {
        return true;
    }
    let bytes = lower.as_bytes();
    let last_dot = match bytes.iter().rposition(|&b| b == b'.') {
        Some(pos) if pos > 0 => pos,
        _ => return false,
    };
    let mut i = 0usize;
    while i < last_dot {
        if let Some(rel) = bytes[i..last_dot].iter().position(|&b| b == b'.') {
            let dot = i + rel;
            if set.contains(&lower[dot + 1..]) {
                return true;
            }
            i = dot + 1;
        } else {
            break;
        }
    }
    false
}

pub fn is_host_blocked_core(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return false;
    }
    let guard = match store().read() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if trimmed.is_ascii() {
        if trimmed.bytes().all(|b| !b.is_ascii_uppercase()) {
            return lookup_with_parents(&guard, trimmed);
        }
        if trimmed.len() <= 256 {
            let mut stack = [0u8; 256];
            for (dst, &src) in stack.iter_mut().zip(trimmed.as_bytes().iter()) {
                *dst = src.to_ascii_lowercase();
            }
            if let Ok(lower) = std::str::from_utf8(&stack[..trimmed.len()]) {
                return lookup_with_parents(&guard, lower);
            }
        }
        let lower = trimmed.to_ascii_lowercase();
        return lookup_with_parents(&guard, &lower);
    }
    let lower = trimmed.to_lowercase();
    lookup_with_parents(&guard, &lower)
}

pub fn blocklist_size_core() -> u32 {
    match store().read() {
        Ok(g) => g.len() as u32,
        Err(_) => 0,
    }
}

#[cfg(not(test))]
#[napi(js_name = "loadBlocklistNative")]
pub fn load_blocklist_native(
    text: String,
    seed_hosts: Option<Vec<String>>,
    min_domains: Option<u32>,
) -> u32 {
    load_blocklist_into(&text, seed_hosts.as_deref().unwrap_or(&[]), min_domains)
}

#[cfg(not(test))]
#[napi(js_name = "isHostBlockedNative")]
pub fn is_host_blocked_native(host: String) -> bool {
    is_host_blocked_core(&host)
}

#[cfg(not(test))]
#[napi(js_name = "blocklistSizeNative")]
pub fn blocklist_size_native() -> u32 {
    blocklist_size_core()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn matches_exact_and_subdomains_case_insensitively() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let n = load_blocklist_into(
            "# comment\ndoubleclick.net\n0.0.0.0 Ads.Tracker.Example\n",
            &["popads.net".to_string()],
            None,
        );
        assert_eq!(n, 3);
        assert_eq!(blocklist_size_core(), 3);
        assert!(is_host_blocked_core("doubleclick.net"));
        assert!(is_host_blocked_core("sub.a.DOUBLECLICK.NET"));
        assert!(is_host_blocked_core("sub.a.DOUBLECLICK.NET."));
        assert!(is_host_blocked_core("pixel.ads.tracker.example"));
        assert!(is_host_blocked_core("cdn.popads.net"));
        assert!(!is_host_blocked_core("notdoubleclick.net"));
        assert!(!is_host_blocked_core("example.com"));
    }

    #[test]
    fn handles_hosts_prefix_inline_comments_and_preserves_ip_like_subdomains() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let n = load_blocklist_into(
            "127.0.0.1\tmetrics.bad.test # inline comment\n0.0.0.0.sub.example.com\n0.0.0.0 # empty\n",
            &[],
            None,
        );
        assert_eq!(n, 2);
        assert!(is_host_blocked_core("metrics.bad.test"));
        assert!(is_host_blocked_core("a.metrics.bad.test"));
        assert!(is_host_blocked_core("0.0.0.0.sub.example.com"));
        assert!(!is_host_blocked_core("sub.example.com"));
    }

    #[test]
    fn handles_empty_unicode_and_malformed_hosts() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let n = load_blocklist_into("bücher.bad.test\n", &[], None);
        assert_eq!(n, 1);
        assert!(!is_host_blocked_core(""));
        assert!(!is_host_blocked_core("   "));
        assert!(!is_host_blocked_core("..."));
        assert!(!is_host_blocked_core("localhost"));
        assert!(is_host_blocked_core("sub.bücher.bad.test"));
        assert!(is_host_blocked_core("SUB.BÜCHER.BAD.TEST"));
    }

    #[test]
    fn empty_reload_clears_previous_blocklist() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_blocklist_into("temp.blocked.test\n", &[], None);
        assert_eq!(blocklist_size_core(), 1);
        assert_eq!(load_blocklist_into("", &[], None), 0);
        assert_eq!(blocklist_size_core(), 0);
        assert!(!is_host_blocked_core("temp.blocked.test"));
    }

    #[test]
    fn min_domains_guard_preserves_live_blocklist_on_short_reload() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let n = load_blocklist_into(
            "keep1.bad.test\nkeep2.bad.test\nkeep3.bad.test\n",
            &[],
            None,
        );
        assert_eq!(n, 3);
        assert!(is_host_blocked_core("keep1.bad.test"));

        // Attempt to replace with only 2 unique domains when min_domains = 5 -> returns 0 and keeps old set!
        let rejected =
            load_blocklist_into("new.bad.test\nnew.bad.test\nother.bad.test\n", &[], Some(5));
        assert_eq!(rejected, 0);
        assert_eq!(blocklist_size_core(), 3);
        assert!(is_host_blocked_core("keep1.bad.test"));
        assert!(!is_host_blocked_core("new.bad.test"));

        // Meeting min_domains replaces live set cleanly
        let accepted = load_blocklist_into(
            "a.bad.test\nb.bad.test\nc.bad.test\nd.bad.test\ne.bad.test\n",
            &[],
            Some(5),
        );
        assert_eq!(accepted, 5);
        assert_eq!(blocklist_size_core(), 5);
        assert!(!is_host_blocked_core("keep1.bad.test"));
        assert!(is_host_blocked_core("sub.e.bad.test"));
    }

    #[test]
    fn arena_fxhash_handles_rehash_dedup_and_25k_domains() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut text = String::with_capacity(25_000 * 24);
        for i in 0..25_000usize {
            text.push_str("ad");
            text.push_str(&i.to_string());
            text.push_str(".tracker.invalid\n");
            if i % 100 == 0 {
                // Duplicate uppercase entry should deduplicate cleanly
                text.push_str("AD");
                text.push_str(&i.to_string());
                text.push_str(".TRACKER.INVALID\n");
            }
        }
        let loaded = load_blocklist_into(&text, &[], Some(20_000));
        assert_eq!(loaded, 25_000);
        assert_eq!(blocklist_size_core(), 25_000);
        assert!(is_host_blocked_core("ad0.tracker.invalid"));
        assert!(is_host_blocked_core("pixel.ad12345.tracker.invalid"));
        assert!(is_host_blocked_core("CDN.AD24999.TRACKER.INVALID."));
        assert!(!is_host_blocked_core("ad25000.tracker.invalid"));
        assert!(!is_host_blocked_core("tracker.invalid"));
    }

    #[test]
    fn arena_set_handles_long_hostnames_without_panic() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let long_label = "A".repeat(300);
        let domain = format!("{long_label}.long.test");
        assert_eq!(load_blocklist_into(&domain, &[], None), 1);
        assert!(is_host_blocked_core(&domain));
        assert!(is_host_blocked_core(&format!("sub.{domain}")));
        assert!(!is_host_blocked_core("long.test"));
    }

    #[test]
    fn arena_chaos_fuzz_control_chars_crlf_comments_and_repeated_reloads() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let chaos = "# header\r\n   \r\n0.0.0.0\t\tBAD.ONE.TEST. # cmt\r\n127.0.0.1   bad.two.test..\r\n0.0.0.0\r\n....\r\n###\r\nvalid.three.test\r\n";
        for _ in 0..5 {
            let n = load_blocklist_into(
                chaos,
                &["seed.bad.test.".to_string(), "".to_string()],
                Some(3),
            );
            assert_eq!(n, 4);
            assert!(is_host_blocked_core("bad.one.test"));
            assert!(is_host_blocked_core("a.b.c.bad.two.test."));
            assert!(is_host_blocked_core("valid.three.test"));
            assert!(is_host_blocked_core("x.seed.bad.test"));
            assert!(!is_host_blocked_core("0.0.0.0"));
            assert!(!is_host_blocked_core("127.0.0.1"));
        }
        // Reset cleanly
        assert_eq!(load_blocklist_into("", &[], None), 0);
    }
}
