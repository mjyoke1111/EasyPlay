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
    let approx = seed_hosts
        .len()
        .saturating_add(text.len() / 22)
        .min(2_000_000);
    let mut set: HashSet<Box<str>> = HashSet::with_capacity(approx);
    for s in seed_hosts {
        let trimmed = s.trim().trim_end_matches('.');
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
        let stripped = if let Some(rest) = line.strip_prefix("0.0.0.0") {
            if rest.starts_with(|c: char| c == ' ' || c == '\t') {
                rest.trim_start()
            } else {
                line
            }
        } else if let Some(rest) = line.strip_prefix("127.0.0.1") {
            if rest.starts_with(|c: char| c == ' ' || c == '\t') {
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
        if !host.is_empty() {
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
    use std::sync::Mutex;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn matches_exact_and_subdomains_case_insensitively() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

    #[test]
    fn handles_hosts_prefix_inline_comments_and_preserves_ip_like_subdomains() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let n = load_blocklist_into(
            "127.0.0.1\tmetrics.bad.test # inline comment\n0.0.0.0.sub.example.com\n0.0.0.0 # empty\n",
            &[],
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
        let n = load_blocklist_into("bücher.bad.test\n", &[]);
        assert_eq!(n, 1);
        assert!(!is_host_blocked_core(""));
        assert!(!is_host_blocked_core("   "));
        assert!(!is_host_blocked_core("..."));
        assert!(!is_host_blocked_core("localhost"));
        assert!(is_host_blocked_core("sub.bücher.bad.test"));
    }

    #[test]
    fn empty_reload_clears_previous_blocklist() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_blocklist_into("temp.blocked.test\n", &[]);
        assert_eq!(blocklist_size_core(), 1);
        assert_eq!(load_blocklist_into("", &[]), 0);
        assert_eq!(blocklist_size_core(), 0);
        assert!(!is_host_blocked_core("temp.blocked.test"));
    }
}
