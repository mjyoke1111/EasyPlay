//! Optional native N-API accelerators for `@easyplay/server`.
//!
//! Exports (34 ops — v2.9.0 + v3.0.0 + v3.1.0 + v3.2.0 + v3.3.0 + v3.9.0 FastAnything Hyper-Engine):
//! - `unpackPngTs(buf: Buffer): Buffer | null`
//! - `estimateOffset(pcm: Buffer, cues: Cue[], maxShiftSec?: number): SyncResult`
//! - `estimateOffsetAdvanced(pcm: Buffer, cues: Cue[], maxShiftSec?: number): AdvancedSyncResult`
//! - `estimateOffsetFromVttNative(pcm: Buffer, vttText: string, maxShiftSec?: number): AdvancedSyncResult`
//! - `rewriteM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk): string`
//! - `rewriteAndExtractM3u8Native(text, baseUrl, baseHost, tailNoCk, tailWithCk, maxSegs?): RewriteExtractM3u8Result`
//! - `rewriteMpdNative(text, baseUrl, baseHost, tailNoCk, tailWithCk): string`
//! - `loadBlocklistNative(text, seedHosts?, minDomains?): number`
//! - `isHostBlockedNative(host): boolean`
//! - `blocklistSizeNative(): number`
//! - `parseM3uNative(text): NativeM3uEntry[]`
//! - `loadEpgXmltvNative(playlistId, xmlText): { count, channels }`
//! - `clearEpgPlaylistNative(playlistId): void`
//! - `epgNowNextNative(playlistId, channelId, nowMs): { now?, next? }`
//! - `epgWindowNative(playlistId, channelIds, startMs, endMs): Record<string, NativeEpgProgram[]>`
//! - `epgSearchNative(playlistId, query, limit?): NativeEpgProgram[]`
//! - `epgTotalCountNative(): number`
//! - `epgChannelIdsNative(playlistId, limit?): string[]`
//! - `loadIptvChannelsNative(playlistId, channelsJson): number`
//! - `clearIptvChannelsNative(playlistId): void`
//! - `queryIptvChannelsNative(playlistId, query, group, language, country, offset, limit, healthMask?, healthMode?): { total, indices }`
//! - `srtToVttNative(text): string`
//! - `assToVttNative(text): string`
//! - `parseVttNative(text): Cue[]`
//! - `probeManifestNative(text, baseUrl): NativeManifestProbe`
//! - `parseStreamMetaNative(name, title, url?): NativeStreamMeta`
//! - `extractMediaUrlsNative(html, baseUrl): string[]`
//! - `parseStremioStreamsBatchNative(streamsJson, addonHost, limit?): string`
//! - `scoreRankStreamsNative(candidatesJson, profileJson): string`
//! - `matchDebridCloudBatchNative(itemsJson, title, season?, episode?): number[]`
//! - `fuzzyScoreBatchNative(query, candidates, limit?): FuzzyMatch[]`
//! - `loadSearchCorpusNative(corpusId, itemsJson): number`
//! - `querySearchCorpusNative(corpusId, query, limit?): FuzzyMatch[]`
//! - `clearSearchCorpusNative(corpusId): boolean`

mod adblock;
mod hls;
mod iptv;
mod json;
mod mpd;
mod search;
mod streams;
mod subsync;
mod subtitles;
mod unpng;
mod url_util;
mod util;

#[cfg(not(test))]
pub use adblock::{blocklist_size_native, is_host_blocked_native, load_blocklist_native};
#[cfg(not(test))]
pub use hls::{
    probe_manifest_native, rewrite_and_extract_m3u8_native, rewrite_m3u8_native,
    NativeManifestProbe, RewriteExtractM3u8Result,
};
#[cfg(not(test))]
pub use iptv::{
    clear_epg_playlist_native, clear_iptv_channels_native, epg_channel_ids_native,
    epg_now_next_native, epg_search_native, epg_total_count_native, epg_window_native,
    load_epg_xmltv_native, load_iptv_channels_native, parse_m3u_native, query_iptv_channels_native,
    ChannelQueryResult, LoadEpgResult, NativeEpgProgram, NowNextResult,
};
#[cfg(not(test))]
pub use mpd::rewrite_mpd_native;
#[cfg(not(test))]
pub use search::{
    clear_search_corpus_native, fuzzy_score_batch_native, load_search_corpus_native,
    query_search_corpus_native, FuzzyMatch,
};
#[cfg(not(test))]
pub use streams::{
    extract_media_urls_native, match_debrid_cloud_batch_native, parse_stream_meta_native,
    parse_stremio_streams_batch_native, score_rank_streams_native, NativeStreamMeta,
};
#[cfg(not(test))]
pub use subsync::{
    estimate_offset, estimate_offset_advanced, estimate_offset_from_vtt_native, AdvancedSyncResult,
    Cue, SyncResult,
};
#[cfg(not(test))]
pub use subtitles::{ass_to_vtt_native, parse_vtt_native, srt_to_vtt_native};
#[cfg(not(test))]
pub use unpng::unpack_png_ts;
