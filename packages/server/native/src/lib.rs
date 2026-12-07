//! Optional native N-API accelerators for `@easyplay/server`.
//!
//! Exports:
//! - `unpackPngTs(buf: Buffer): Buffer | null`
//! - `estimateOffset(pcm: Buffer, cues: Cue[], maxShiftSec?: number): SyncResult`
//! - `rewriteM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk): string`
//! - `loadBlocklistNative(text, seedHosts): number`
//! - `isHostBlockedNative(host): boolean`
//! - `blocklistSizeNative(): number`

mod adblock;
mod hls;
mod subsync;
mod unpng;

#[cfg(not(test))]
pub use adblock::{blocklist_size_native, is_host_blocked_native, load_blocklist_native};
#[cfg(not(test))]
pub use hls::rewrite_m3u8_native;
#[cfg(not(test))]
pub use subsync::{estimate_offset, Cue, SyncResult};
#[cfg(not(test))]
pub use unpng::unpack_png_ts;
