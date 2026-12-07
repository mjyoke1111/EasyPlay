//! Native Rust 174k+ domain adblock matcher stored outside the V8 heap.
//!
//! Avoids ~25 MB V8 `Set<string>` GC pressure while matching exact hosts and
//! parent domains in ~100 ns with zero JS heap allocations.

use std::collections::HashSet;
use std::sync::{OnceLock, RwLock};

#[cfg(not(test))]
use napi_derive::napi;

static BLOCKLIST: OnceLock<RwLock<HashSet<Box<str>>>> = OnceLock::new();

fn store() -> &'static RwLock<HashSet<Box<str>>> {
    BLOCKLIST.get_or_init(|| RwLock::new(HashSet::new()))
}

pub fn load_blocklist_into(text: &str, seed_hosts: &[String]) -> u32 {
    let approx = seed_hosts.len() + (text.len() / 22);
    let mut set: HashSet<Box<str>> = HashSet::with_capacity(approx);
    for s in seed_hosts {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            set.insert(trimmed.to_ascii_lowercase().into_boxed_str());
        }
    }
    for raw in text.split('\n') {
        let line = raw.trim();
        if line.is_empty() || line.as_bytes()[0] == b'#' {
            continue;
        }
        // Handle both plain wildcard domain lists and hosts-format "0.0.0.0 domain"
        let host = if let Some(rest) = line.strip_prefix("0.0.0.0") {
            rest.trim()
        } else if let Some(rest) = line.strip_prefix("127.0.0.1") {
            rest.trim()
        } else {
            line
        };
        if !host.is_empty() && !host.starts_with('#') {
            set.insert(host.to_ascii_lowercase().into_boxed_str());
        }
    }
    let count = set.len() as u32;
    if let Ok(mut guard) = store().write() {
        *guard = set;
    }
    count
}

pub fn is_host_blocked_core(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return false;
    }
    let lower = if trimmed.bytes().all(|b| !b.is_ascii_uppercase()) {
        std::borrow::Cow::Borrowed(trimmed)
    } else {
        std::borrow::Cow::Owned(trimmed.to_ascii_lowercase())
    };
    let guard = match store().read() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if guard.contains(lower.as_ref()) {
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
            if guard.contains(&lower[dot + 1..]) {
                return true;
            }
            i = dot + 1;
        } else {
            break;
        }
    }
    false
}

pub fn blocklist_size_core() -> u32 {
    store().read().map(|g| g.len() as u32).unwrap_or(0)
}

#[cfg(not(test))]
#[napi]
pub fn load_blocklist_native(text: String, seed_hosts: Vec<String>) -> u32 {
    load_blocklist_into(&text, &seed_hosts)
}

#[cfg(not(test))]
#[napi]
pub fn is_host_blocked_native(host: String) -> bool {
    is_host_blocked_core(&host)
}

#[cfg(not(test))]
#[napi]
pub fn blocklist_size_native() -> u32 {
    blocklist_size_core()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_exact_and_subdomains_case_insensitively() {
        let n = load_blocklist_into(
            "# comment\ndoubleclick.net\n0.0.0.0 Ads.Tracker.Example\n",
            &vec!["popads.net".to_string()],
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
}
