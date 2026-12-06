//! Optional native N-API accelerators for `@easyplay/server`.
//!
//! Exports:
//! - `unpackPngTs(buf: Buffer): Buffer | null`
//! - `estimateOffset(pcm: Buffer, cues: Cue[], maxShiftSec?: number): SyncResult`

mod subsync;
mod unpng;

#[cfg(not(test))]
pub use subsync::{estimate_offset, Cue, SyncResult};
#[cfg(not(test))]
pub use unpng::unpack_png_ts;
