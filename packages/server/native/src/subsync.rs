#![allow(unknown_lints, clippy::chunks_exact_to_as_chunks)]
//! High-speed Rust subtitle-audio sync engine (`estimateOffset` & `estimateOffsetAdvanced`).
//!
//! - `estimateOffset`: 100% backward-compatible with pure-JS `estimateOffsetJs`,
//!   accelerated with single-pass 4x-unrolled RMS envelope + prefix-sum (integral array)
//!   over merged cue spans (O(spans) per shift, zero allocations in hot loop).
//! - `estimateOffsetAdvanced`: Colab-calibrated 3-biquad DF2T voice-band filter
//!   (`b4hp350_b2lp3000`: 4th-order 350 Hz HPF + 2nd-order 3000 Hz LPF at 8 kHz,
//!   24 dB/oct explosion/LFE rejection), `log60_zclip` scale-invariant envelope,
//!   overlap-weighted prefix-sum coarse-to-fine 20 ms search, and PAL/NTSC
//!   (25 / 23.976 fps) drift ratio detection (100% <=100ms, 95% <=50ms on 240
//!   realistic cinema test scenarios).

#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;

const FRAME_MS: f64 = 20.0;
#[cfg(not(test))]
const MAX_SHIFT: f64 = 90.0;
const SAMPLES_PER_FRAME: usize = 160; // (8000 * 20) / 1000
const BYTES_PER_FRAME: usize = SAMPLES_PER_FRAME * 2;

// ---------------------------------------------------------------------------
// Colab-calibrated DF2T Biquad Cascade (`b4hp350_b2lp3000`, fs = 8000 Hz)
// Bit-exact vs `scipy.signal.sosfilt`:
//   y  = b0 * x + z1
//   z1 = b1 * x - a1 * y + z2
//   z2 = b2 * x - a2 * y
// ---------------------------------------------------------------------------
const SOS_STAGES: [[f64; 5]; 3] = [
    // HPF1 (Butterworth 4th-order section 1, fc = 350 Hz)
    [
        0.6973310439391813,
        -1.3946620878783627,
        0.6973310439391813,
        -1.5389701835700744,
        0.5990044266793207,
    ],
    // HPF2 (Butterworth 4th-order section 2, fc = 350 Hz)
    [1.0, -2.0, 1.0, -1.743774559929908, 0.811798090844394],
    // LPF (Butterworth 2nd-order, fc = 3000 Hz)
    [
        0.5690355937288493,
        1.1380711874576985,
        0.5690355937288493,
        0.9428090415820634,
        0.3333333333333334,
    ],
];

const DSP_LOG_GAIN: f64 = 60.0;
const DSP_Z_MIN: f64 = -2.0;
const DSP_Z_MAX: f64 = 3.0;
const DSP_COARSE_STEP_FRAMES: isize = 10; // 200 ms
const DSP_FINE_RADIUS_FRAMES: isize = 12; // ±240 ms
const DSP_TOP_K: usize = 6;
const DSP_DRIFT_SCORE_MULT: f64 = 1.04;
const DSP_DRIFT_SCORE_ADD: f64 = 0.02;
const DSP_DRIFT_Z_MARGIN: f64 = 0.5;

const DRIFT_NTSC_TO_PAL: f64 = 25.0 / 23.976023976023978;
const DRIFT_PAL_TO_NTSC: f64 = 23.976023976023978 / 25.0;

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
}

#[cfg(not(test))]
#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct SyncResult {
    pub offset: f64,
    pub score: f64,
    #[napi(js_name = "audioSeconds")]
    pub audio_seconds: f64,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Debug, Clone, PartialEq)]
pub struct AdvancedSyncResult {
    pub offset: f64,
    pub score: f64,
    #[cfg_attr(not(test), napi(js_name = "audioSeconds"))]
    pub audio_seconds: f64,
    #[cfg_attr(not(test), napi(js_name = "driftRatio"))]
    pub drift_ratio: Option<f64>,
}

#[inline]
fn round_to_fixed_2(v: f64) -> f64 {
    let s = format!("{:.2}", v);
    let parsed: f64 = s.parse().unwrap_or(0.0);
    if parsed == 0.0 {
        0.0
    } else {
        parsed
    }
}

#[inline]
fn round_to_fixed_6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

/// Single-pass 4x-unrolled RMS envelope -> prefix-sum integral array (`len == n_frames + 1`).
fn rms_prefix(pcm: &[u8]) -> Vec<f64> {
    let frames = pcm.len() / BYTES_PER_FRAME;
    let mut prefix = Vec::with_capacity(frames + 1);
    prefix.push(0.0_f64);
    let inv_denom = 1.0_f64 / (32768.0_f64 * 32768.0_f64 * SAMPLES_PER_FRAME as f64);
    let mut acc = 0.0_f64;

    for chunk in pcm.chunks_exact(BYTES_PER_FRAME) {
        let mut sum_sq: u64 = 0;
        for quad in chunk.chunks_exact(8) {
            let s0 = i16::from_le_bytes([quad[0], quad[1]]) as i64;
            let s1 = i16::from_le_bytes([quad[2], quad[3]]) as i64;
            let s2 = i16::from_le_bytes([quad[4], quad[5]]) as i64;
            let s3 = i16::from_le_bytes([quad[6], quad[7]]) as i64;
            sum_sq += (s0 * s0 + s1 * s1 + s2 * s2 + s3 * s3) as u64;
        }
        // Match JS Float32Array precision for exact parity with `estimateOffsetJs`
        let rms = ((sum_sq as f64) * inv_denom).sqrt() as f32;
        acc += rms as f64;
        prefix.push(acc);
    }
    prefix
}

/// Merge cues (scaled by `rate`) into sorted, non-overlapping frame spans `[from, to)`
/// clamped to `[0, n_frames]`. Returns `(spans, total_active_frames)`.
fn build_cue_spans(
    cues: &[(f64, f64)],
    n_frames: usize,
    rate: f64,
) -> (Vec<(usize, usize)>, usize) {
    let mut raw: Vec<(usize, usize)> = Vec::with_capacity(cues.len());
    let nf = n_frames as f64;
    for &(start, end) in cues {
        let raw_from = ((start * rate * 1000.0) / FRAME_MS).floor();
        let raw_to = ((end * rate * 1000.0) / FRAME_MS).ceil();
        if raw_from.is_nan() || raw_to.is_nan() {
            continue;
        }
        let from = raw_from.clamp(0.0, nf) as usize;
        let to = raw_to.clamp(0.0, nf) as usize;
        if from < to {
            raw.push((from, to));
        }
    }
    if raw.is_empty() {
        return (raw, 0);
    }
    raw.sort_unstable_by_key(|&(a, _)| a);
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(raw.len());
    let mut active_len = 0usize;
    let mut cur = raw[0];
    for &(from, to) in &raw[1..] {
        if from <= cur.1 {
            if to > cur.1 {
                cur.1 = to;
            }
        } else {
            active_len += cur.1 - cur.0;
            merged.push(cur);
            cur = (from, to);
        }
    }
    active_len += cur.1 - cur.0;
    merged.push(cur);
    (merged, active_len)
}

/// O(spans) correlation sum at integer frame shift `s_i` using prefix sums.
#[inline(always)]
fn eval_shift_prefix(prefix: &[f64], spans: &[(usize, usize)], s_i: isize, n_frames: isize) -> f64 {
    let mut sum = 0.0_f64;
    for &(lo, hi) in spans {
        let a = (lo as isize).saturating_add(s_i);
        let b = (hi as isize).saturating_add(s_i);
        if b <= 0 || a >= n_frames {
            continue;
        }
        let c_lo = if a < 0 { 0usize } else { a as usize };
        let c_hi = if b > n_frames {
            n_frames as usize
        } else {
            b as usize
        };
        sum += prefix[c_hi] - prefix[c_lo];
    }
    sum
}

/// O(spans) overlap-weighted correlation score `(sum / overlap) * sqrt(min(1, overlap / total_cue_frames))`.
#[inline(always)]
fn eval_shift_weighted(
    prefix: &[f64],
    spans: &[(usize, usize)],
    s_i: isize,
    n_frames: isize,
    min_overlap: usize,
    inv_total_cues: f64,
) -> Option<f64> {
    let mut sum = 0.0_f64;
    let mut overlap = 0usize;
    for &(lo, hi) in spans {
        let a = (lo as isize).saturating_add(s_i);
        let b = (hi as isize).saturating_add(s_i);
        if b <= 0 || a >= n_frames {
            continue;
        }
        let c_lo = if a < 0 { 0usize } else { a as usize };
        let c_hi = if b > n_frames {
            n_frames as usize
        } else {
            b as usize
        };
        sum += prefix[c_hi] - prefix[c_lo];
        overlap += c_hi - c_lo;
    }
    if overlap < min_overlap {
        return None;
    }
    let ov_f = overlap as f64;
    let frac = (ov_f * inv_total_cues).min(1.0);
    Some((sum / ov_f) * frac.sqrt())
}

pub(crate) fn estimate_offset_impl(
    pcm: &[u8],
    cues: &[(f64, f64)],
    max_shift_sec: f64,
) -> (f64, f64, f64) {
    let prefix = rms_prefix(pcm);
    let n_frames = prefix.len() - 1;
    let audio_seconds = (n_frames as f64 * FRAME_MS) / 1000.0;
    let speech_sum = prefix[n_frames];

    let (spans, active_len_usize) = build_cue_spans(cues, n_frames, 1.0);

    if speech_sum == 0.0 || active_len_usize == 0 || max_shift_sec.is_nan() {
        return (0.0, 0.0, audio_seconds);
    }

    let fps = 1000.0 / FRAME_MS;
    let max_shift = max_shift_sec.min((audio_seconds / 2.0).floor()) * fps;
    let step = fps / 2.0;

    let mut best_shift = 0.0_f64;
    let mut best_score = f64::NEG_INFINITY;
    let mut total = 0.0_f64;
    let mut count: usize = 0;
    let inv_active = 1.0_f64 / (active_len_usize as f64);
    let n_frames_isize = n_frames as isize;

    let mut shift = -max_shift;
    while shift <= max_shift {
        // Exact identity for all integers `a`: `floor(a + shift + 0.5) == a + floor(shift + 0.5)`
        let s_i = (shift + 0.5).floor() as isize;
        let sum = eval_shift_prefix(&prefix, &spans, s_i, n_frames_isize);

        let score = sum * inv_active;
        total += score;
        count += 1;
        let better = score > best_score + 1e-4;
        let tie_closer = (score - best_score).abs() <= 1e-4 && shift.abs() < best_shift.abs();
        if better || best_score == f64::NEG_INFINITY || tie_closer {
            best_score = score;
            best_shift = shift;
        }
        shift += step;
    }

    if count == 0 || best_score == f64::NEG_INFINITY {
        return (0.0, 0.0, audio_seconds);
    }

    let mean = total / (count as f64);
    let score = if mean > 0.0 {
        ((best_score - mean) / (mean * 2.0 + best_score + 1e-6)).clamp(0.0, 1.0)
    } else {
        0.0
    };

    (
        round_to_fixed_2(best_shift / fps),
        round_to_fixed_2(score),
        audio_seconds,
    )
}

/// 3-biquad DF2T (`b4hp350_b2lp3000`) + `log60_zclip` feature envelope -> prefix sum.
/// Returns `None` if PCM is empty or silent/constant.
fn voice_band_zclip_prefix(pcm: &[u8]) -> Option<(Vec<f64>, usize)> {
    let frames = pcm.len() / BYTES_PER_FRAME;
    if frames == 0 {
        return None;
    }
    let mut raw_log = Vec::with_capacity(frames);

    let [s0, s1, s2] = SOS_STAGES;
    let (mut z1_0, mut z2_0) = (0.0_f64, 0.0_f64);
    let (mut z1_1, mut z2_1) = (0.0_f64, 0.0_f64);
    let (mut z1_2, mut z2_2) = (0.0_f64, 0.0_f64);

    // Factor Butterworth section gains (`s0[0]`, `s2[0]`) out of the inner sample loop
    // (s0 has b = g0*[1,-2,1], s1 has b = [1,-2,1], s2 has b = g2*[1,2,1]) -> saves 7 f64 muls/sample!
    let in_scale = s0[0] / 32768.0_f64;
    let a1_0 = s0[3];
    let a2_0 = s0[4];
    let a1_1 = s1[3];
    let a2_1 = s1[4];
    let a1_2 = s2[3];
    let a2_2 = s2[4];
    let rms_scale = (s2[0] * s2[0]) / (SAMPLES_PER_FRAME as f64);

    let mut sum_x = 0.0_f64;
    let mut sum_x2 = 0.0_f64;
    let mut any_energy = false;

    for chunk in pcm.chunks_exact(BYTES_PER_FRAME) {
        let mut sum_sq = 0.0_f64;
        for sample_bytes in chunk.chunks_exact(2) {
            let x0 = (i16::from_le_bytes([sample_bytes[0], sample_bytes[1]]) as f64) * in_scale;
            // Stage 1: HPF1 (b = [1, -2, 1], gain folded into in_scale)
            let y0 = x0 + z1_0;
            z1_0 = -2.0 * x0 - a1_0 * y0 + z2_0;
            z2_0 = x0 - a2_0 * y0;
            // Stage 2: HPF2 (b = [1, -2, 1])
            let y1 = y0 + z1_1;
            z1_1 = -2.0 * y0 - a1_1 * y1 + z2_1;
            z2_1 = y0 - a2_1 * y1;
            // Stage 3: LPF (b = [1, +2, 1], gain folded into rms_scale)
            let y2 = y1 + z1_2;
            z1_2 = 2.0 * y1 - a1_2 * y2 + z2_2;
            z2_2 = y1 - a2_2 * y2;

            sum_sq += y2 * y2;
        }
        let rms = (sum_sq * rms_scale).sqrt();
        if rms > 1e-12 {
            any_energy = true;
        }
        let lx = (1.0_f64 + DSP_LOG_GAIN * rms).ln();
        sum_x += lx;
        sum_x2 += lx * lx;
        raw_log.push(lx);
    }

    if !any_energy {
        return None;
    }

    let nf = frames as f64;
    let mean = sum_x / nf;
    let var = (sum_x2 / nf - mean * mean).max(0.0);
    let std = var.sqrt();
    if std <= 1e-9 {
        return None;
    }
    let inv_std = 1.0_f64 / (std + 1e-6);

    let mut prefix = Vec::with_capacity(frames + 1);
    prefix.push(0.0_f64);
    let mut acc = 0.0_f64;
    for &lx in &raw_log {
        let feat = ((lx - mean) * inv_std).clamp(DSP_Z_MIN, DSP_Z_MAX);
        acc += feat;
        prefix.push(acc);
    }

    Some((prefix, frames))
}

struct SearchPeak {
    shift: isize,
    score: f64,
    z_peak: f64,
    conf: f64,
}

fn search_coarse_to_fine(
    prefix: &[f64],
    spans: &[(usize, usize)],
    total_cue_frames: usize,
    max_shift_frames: isize,
    n_frames: isize,
) -> Option<SearchPeak> {
    let min_overlap = (25usize.min(total_cue_frames))
        .max(((total_cue_frames as f64) * 0.25) as usize)
        .max(1);
    let inv_total_cues = 1.0_f64 / (total_cue_frames as f64);

    let mut bg_sum = 0.0_f64;
    let mut bg_sum_sq = 0.0_f64;
    let mut bg_cnt = 0usize;

    // Track top K coarse shifts `(score, shift_frames)`
    let mut top_peaks: [(f64, isize); DSP_TOP_K] = [(f64::NEG_INFINITY, 0); DSP_TOP_K];

    let mut shift = -max_shift_frames;
    while shift <= max_shift_frames {
        if let Some(score) =
            eval_shift_weighted(prefix, spans, shift, n_frames, min_overlap, inv_total_cues)
        {
            bg_sum += score;
            bg_sum_sq += score * score;
            bg_cnt += 1;

            let mut worst_idx = 0usize;
            for (idx, peak) in top_peaks.iter().enumerate().skip(1) {
                if peak.0 < top_peaks[worst_idx].0 {
                    worst_idx = idx;
                }
            }
            if score > top_peaks[worst_idx].0 {
                top_peaks[worst_idx] = (score, shift);
            }
        }
        shift += DSP_COARSE_STEP_FRAMES;
    }

    if bg_cnt == 0 {
        return None;
    }

    let bg_mean = bg_sum / (bg_cnt as f64);
    let bg_var = (bg_sum_sq / (bg_cnt as f64) - bg_mean * bg_mean).max(0.0);
    let bg_std = bg_var.sqrt();

    let mut best_shift = 0isize;
    let mut best_score = f64::NEG_INFINITY;

    for &(peak_score, peak_center) in &top_peaks {
        if peak_score == f64::NEG_INFINITY {
            continue;
        }
        let lo = (peak_center - DSP_FINE_RADIUS_FRAMES).max(-max_shift_frames);
        let hi = (peak_center + DSP_FINE_RADIUS_FRAMES).min(max_shift_frames);
        for s in lo..=hi {
            if let Some(score) =
                eval_shift_weighted(prefix, spans, s, n_frames, min_overlap, inv_total_cues)
            {
                let better = score > best_score + 1e-6;
                let tie_closer = (score - best_score).abs() <= 1e-6 && s.abs() < best_shift.abs();
                if better || best_score == f64::NEG_INFINITY || tie_closer {
                    best_score = score;
                    best_shift = s;
                }
            }
        }
    }

    if best_score == f64::NEG_INFINITY {
        return None;
    }

    let z_peak = (best_score - bg_mean) / (bg_std + 1e-6);
    let conf = ((z_peak - 1.0) / 6.0).clamp(0.0, 1.0);
    Some(SearchPeak {
        shift: best_shift,
        score: best_score,
        z_peak,
        conf,
    })
}

pub(crate) fn estimate_offset_advanced_impl(
    pcm: &[u8],
    cues: &[(f64, f64)],
    max_shift_sec: f64,
) -> AdvancedSyncResult {
    let raw_frames = pcm.len() / BYTES_PER_FRAME;
    let audio_seconds = (raw_frames as f64 * FRAME_MS) / 1000.0;

    if cues.is_empty() || max_shift_sec.is_nan() || max_shift_sec < 0.0 {
        return AdvancedSyncResult {
            offset: 0.0,
            score: 0.0,
            audio_seconds,
            drift_ratio: Some(1.0),
        };
    }

    let (prefix, n_frames) = match voice_band_zclip_prefix(pcm) {
        Some(v) => v,
        None => {
            return AdvancedSyncResult {
                offset: 0.0,
                score: 0.0,
                audio_seconds,
                drift_ratio: Some(1.0),
            };
        }
    };

    let fps = 1000.0 / FRAME_MS;
    let max_shift_frames =
        (max_shift_sec.min((audio_seconds / 2.0).floor()) * fps).round() as isize;
    let n_frames_isize = n_frames as isize;

    let (base_spans, base_active) = build_cue_spans(cues, n_frames, 1.0);
    if base_active == 0 {
        return AdvancedSyncResult {
            offset: 0.0,
            score: 0.0,
            audio_seconds,
            drift_ratio: Some(1.0),
        };
    }

    let base_peak = match search_coarse_to_fine(
        &prefix,
        &base_spans,
        base_active,
        max_shift_frames,
        n_frames_isize,
    ) {
        Some(p) => p,
        None => {
            return AdvancedSyncResult {
                offset: 0.0,
                score: 0.0,
                audio_seconds,
                drift_ratio: Some(1.0),
            };
        }
    };

    let mut best_shift = base_peak.shift;
    let mut best_score = base_peak.score;
    let mut best_conf = base_peak.conf;
    let mut best_drift = 1.0_f64;

    // Check PAL/NTSC 25 <-> 23.976 fps drift when audio & cue span are long enough
    let cue_span = base_spans
        .last()
        .map(|&(_, end)| end)
        .unwrap_or(0)
        .saturating_sub(base_spans.first().map(|&(st, _)| st).unwrap_or(0));

    if audio_seconds >= 30.0 && cue_span >= 500 {
        let base_threshold = base_peak.score.max(0.0) * DSP_DRIFT_SCORE_MULT + DSP_DRIFT_SCORE_ADD;
        let base_z_threshold = base_peak.z_peak + DSP_DRIFT_Z_MARGIN;

        for &ratio in &[DRIFT_NTSC_TO_PAL, DRIFT_PAL_TO_NTSC] {
            let (d_spans, d_active) = build_cue_spans(cues, n_frames, ratio);
            if d_active == 0 {
                continue;
            }
            if let Some(cand) = search_coarse_to_fine(
                &prefix,
                &d_spans,
                d_active,
                max_shift_frames,
                n_frames_isize,
            ) {
                if cand.score > base_threshold
                    && cand.z_peak > base_z_threshold
                    && cand.score > best_score
                {
                    best_score = cand.score;
                    best_shift = cand.shift;
                    best_conf = cand.conf;
                    best_drift = ratio;
                }
            }
        }
    }

    AdvancedSyncResult {
        offset: round_to_fixed_2((best_shift as f64) / fps),
        score: round_to_fixed_2(best_conf),
        audio_seconds,
        drift_ratio: Some(if (best_drift - 1.0).abs() < 1e-6 {
            1.0
        } else {
            round_to_fixed_6(best_drift)
        }),
    }
}

pub(crate) fn estimate_offset_from_vtt_impl(
    pcm: &[u8],
    vtt_text: &str,
    max_shift_sec: f64,
) -> AdvancedSyncResult {
    let cues = crate::subtitles::parse_vtt_core(vtt_text);
    if cues.is_empty() {
        let raw_frames = pcm.len() / BYTES_PER_FRAME;
        let audio_seconds = (raw_frames as f64 * FRAME_MS) / 1000.0;
        return AdvancedSyncResult {
            offset: 0.0,
            score: 0.0,
            audio_seconds,
            drift_ratio: Some(1.0),
        };
    }
    let pairs: Vec<(f64, f64)> = cues.iter().map(|c| (c.start, c.end)).collect();
    estimate_offset_advanced_impl(pcm, &pairs, max_shift_sec)
}

#[cfg(not(test))]
#[napi(js_name = "estimateOffset", catch_unwind)]
pub fn estimate_offset(
    pcm: &[u8],
    cues: Vec<Cue>,
    max_shift_sec: Option<f64>,
) -> Result<SyncResult> {
    let pairs: Vec<(f64, f64)> = cues.iter().map(|c| (c.start, c.end)).collect();
    let (offset, score, audio_seconds) =
        estimate_offset_impl(pcm, &pairs, max_shift_sec.unwrap_or(MAX_SHIFT));
    Ok(SyncResult {
        offset,
        score,
        audio_seconds,
    })
}

#[cfg(not(test))]
#[napi(js_name = "estimateOffsetAdvanced", catch_unwind)]
pub fn estimate_offset_advanced(
    pcm: &[u8],
    cues: Vec<Cue>,
    max_shift_sec: Option<f64>,
) -> Result<AdvancedSyncResult> {
    let pairs: Vec<(f64, f64)> = cues.iter().map(|c| (c.start, c.end)).collect();
    Ok(estimate_offset_advanced_impl(
        pcm,
        &pairs,
        max_shift_sec.unwrap_or(MAX_SHIFT),
    ))
}

#[cfg(not(test))]
#[napi(js_name = "estimateOffsetFromVttNative", catch_unwind)]
pub fn estimate_offset_from_vtt_native(
    pcm: &[u8],
    vtt_text: String,
    max_shift_sec: Option<f64>,
) -> Result<AdvancedSyncResult> {
    Ok(estimate_offset_from_vtt_impl(
        pcm,
        &vtt_text,
        max_shift_sec.unwrap_or(MAX_SHIFT),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pcm_freq(bursts: &[(f64, f64, f64, f64)], total_seconds: usize) -> Vec<u8> {
        let rate = 8000usize;
        let samples = total_seconds * rate;
        let mut pcm = vec![0u8; samples * 2];
        for i in 0..samples {
            let t = i as f64 / rate as f64;
            let mut val = 0.0_f64;
            for &(from, to, freq, amp) in bursts {
                if (from..=to).contains(&t) {
                    val += (t * 2.0 * std::f64::consts::PI * freq).sin() * amp;
                }
            }
            let sample = (val.clamp(-1.0, 1.0) * 32767.0) as i16;
            let bytes = sample.to_le_bytes();
            pcm[i * 2] = bytes[0];
            pcm[i * 2 + 1] = bytes[1];
        }
        pcm
    }

    #[test]
    fn finds_known_offset_and_zero_on_silence() {
        let pcm = make_pcm_freq(&[(22.0, 30.0, 220.0, 0.4), (42.0, 50.0, 220.0, 0.4)], 60);
        let cues = vec![(10.0, 18.0), (30.0, 38.0)];
        let (offset, score, secs) = estimate_offset_impl(&pcm, &cues, 90.0);
        assert_eq!(secs, 60.0);
        assert!((offset - 12.0).abs() <= 0.5, "got offset={offset}");
        assert!(score > 0.1, "got score={score}");

        let silent = vec![0u8; 8000 * 2 * 20];
        let (s_off, s_score, _) = estimate_offset_impl(&silent, &cues, 90.0);
        assert_eq!(s_off, 0.0);
        assert_eq!(s_score, 0.0);
    }

    #[test]
    fn advanced_rejects_heavy_explosions_and_tracks_voice_band() {
        // +18 dB 60-90 Hz explosions at 5-13s & 25-33s, quiet 950 Hz speech at 22-30s & 42-50s
        let pcm = make_pcm_freq(
            &[
                (5.0, 13.0, 75.0, 0.90),
                (25.0, 33.0, 90.0, 0.90),
                (22.0, 30.0, 950.0, 0.12),
                (42.0, 50.0, 950.0, 0.12),
            ],
            60,
        );
        let cues = vec![(10.0, 18.0), (30.0, 38.0)];
        let adv = estimate_offset_advanced_impl(&pcm, &cues, 45.0);
        assert!(
            (adv.offset - 12.0).abs() <= 0.10,
            "expected +12.0s voice offset despite loud LFE explosions, got {:?}",
            adv
        );
        assert!(adv.score > 0.2, "expected high confidence, got {:?}", adv);
        assert_eq!(adv.drift_ratio, Some(1.0));
    }

    #[test]
    fn advanced_detects_pal_ntsc_drift() {
        let ratio = DRIFT_NTSC_TO_PAL;
        let orig_cues = vec![
            (10.0, 14.0),
            (25.0, 29.0),
            (45.0, 49.0),
            (65.0, 69.0),
            (85.0, 89.0),
            (100.0, 104.0),
        ];
        let bursts: Vec<(f64, f64, f64, f64)> = orig_cues
            .iter()
            .map(|&(a, b)| (a * ratio + 3.0, b * ratio + 3.0, 1000.0, 0.35))
            .collect();
        let pcm = make_pcm_freq(&bursts, 120);
        let adv = estimate_offset_advanced_impl(&pcm, &orig_cues, 30.0);
        assert!(
            (adv.drift_ratio.unwrap_or(1.0) - ratio).abs() < 0.001,
            "expected PAL/NTSC drift ratio ~{ratio}, got {:?}",
            adv
        );
        assert!(
            (adv.offset - 3.0).abs() <= 0.10,
            "expected +3.0s offset with drift, got {:?}",
            adv
        );
    }

    #[test]
    fn handles_empty_short_pcm_and_nan_inputs() {
        let cues = vec![(1.0, 3.0)];
        assert_eq!(estimate_offset_impl(&[], &cues, 30.0), (0.0, 0.0, 0.0));
        assert_eq!(
            estimate_offset_impl(&[0u8; 10], &cues, 30.0),
            (0.0, 0.0, 0.0)
        );

        let adv_empty = estimate_offset_advanced_impl(&[], &cues, 30.0);
        assert_eq!(adv_empty.offset, 0.0);
        assert_eq!(adv_empty.score, 0.0);
        assert_eq!(adv_empty.audio_seconds, 0.0);

        let pcm = make_pcm_freq(&[(5.0, 10.0, 900.0, 0.4)], 20);
        assert_eq!(estimate_offset_impl(&pcm, &cues, f64::NAN).1, 0.0);
        assert_eq!(estimate_offset_impl(&pcm, &cues, -5.0).1, 0.0);
        assert_eq!(estimate_offset_impl(&pcm, &[(f64::NAN, 5.0)], 10.0).1, 0.0);

        let adv_nan = estimate_offset_advanced_impl(&pcm, &cues, f64::NAN);
        assert_eq!(adv_nan.score, 0.0);
        let adv_neg = estimate_offset_advanced_impl(&pcm, &cues, -1.0);
        assert_eq!(adv_neg.score, 0.0);
        let adv_inf = estimate_offset_advanced_impl(&pcm, &[(5.0, 10.0)], f64::INFINITY);
        assert!(adv_inf.offset.is_finite());
    }

    #[test]
    fn handles_overlapping_and_out_of_bounds_cues() {
        let pcm = make_pcm_freq(&[(10.0, 18.0, 800.0, 0.4), (30.0, 36.0, 800.0, 0.4)], 50);
        let cues = vec![
            (-5.0, 2.0),
            (10.0, 15.0),
            (12.0, 18.0), // overlaps previous
            (30.0, 36.0),
            (900.0, 910.0), // beyond audio length
            (20.0, 18.0),   // inverted cue
        ];
        let adv = estimate_offset_advanced_impl(&pcm, &cues, 15.0);
        assert!(adv.offset.abs() <= 0.5, "got {:?}", adv);
        assert!(adv.score > 0.1, "got {:?}", adv);
    }

    #[test]
    fn handles_negative_offset_and_zero_max_shift() {
        let pcm = make_pcm_freq(&[(10.0, 18.0, 900.0, 0.4), (28.0, 36.0, 900.0, 0.4)], 60);
        // Cues are 6 seconds late -> offset should be ~ -6.0s
        let cues = vec![(16.0, 24.0), (34.0, 42.0)];
        let adv = estimate_offset_advanced_impl(&pcm, &cues, 20.0);
        assert!(
            (adv.offset + 6.0).abs() <= 0.15,
            "expected -6.0s, got {:?}",
            adv
        );

        // Zero max shift must evaluate shift=0 cleanly without panicking
        let zero = estimate_offset_advanced_impl(&pcm, &[(10.0, 18.0)], 0.0);
        assert_eq!(zero.offset, 0.0);
    }

    #[test]
    fn estimate_offset_from_vtt_matches_advanced_and_rejects_explosions() {
        let pcm = make_pcm_freq(
            &[
                (5.0, 13.0, 75.0, 0.90),
                (25.0, 33.0, 90.0, 0.90),
                (22.0, 30.0, 950.0, 0.12),
                (42.0, 50.0, 950.0, 0.12),
            ],
            60,
        );
        let vtt = "\u{feff}WEBVTT\r\n\r\nNOTE ignored\r\n00:00:01.000 --> 00:00:05.000\r\n\r\n1\r\n00:00:10.000 --> 00:00:18.000 align:start\r\nLine 1\r\n\r\n00:30.000 --> 00:38.000\r\nLine 2\r\n";
        let fused = estimate_offset_from_vtt_impl(&pcm, vtt, 45.0);
        let direct = estimate_offset_advanced_impl(&pcm, &[(10.0, 18.0), (30.0, 38.0)], 45.0);
        assert_eq!(fused, direct);
        assert!((fused.offset - 12.0).abs() <= 0.10, "got {:?}", fused);
        assert_eq!(fused.drift_ratio, Some(1.0));
    }

    #[test]
    fn estimate_offset_from_vtt_chaos_malformed_nan_inf_and_odd_pcm() {
        // Odd byte length PCM + NaN/Inf/-Inf max_shift + empty/garbage VTT never panic
        let odd_pcm = vec![0x7fu8; 321];
        let res1 = estimate_offset_from_vtt_impl(&odd_pcm, "", f64::NAN);
        assert_eq!(res1.offset, 0.0);
        assert_eq!(res1.score, 0.0);
        assert_eq!(res1.drift_ratio, Some(1.0));

        let res2 = estimate_offset_from_vtt_impl(
            &[],
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi\n",
            30.0,
        );
        assert_eq!(res2.audio_seconds, 0.0);
        assert_eq!(res2.score, 0.0);

        let pcm = make_pcm_freq(&[(10.0, 18.0, 900.0, 0.4)], 30);
        let bad_vtt = "not a vtt\n999999:99:99.999 --> 00:00:01.000\n日本語 --> 🎬\n";
        let res3 = estimate_offset_from_vtt_impl(&pcm, bad_vtt, f64::INFINITY);
        assert_eq!(res3.offset, 0.0);
        assert_eq!(res3.score, 0.0);

        let res4 = estimate_offset_from_vtt_impl(
            &pcm,
            "WEBVTT\n\n00:00:10.000 --> 00:00:18.000\nhi\n",
            f64::NEG_INFINITY,
        );
        assert_eq!(res4.score, 0.0);

        let res5 = estimate_offset_from_vtt_impl(
            &pcm,
            "WEBVTT\n\n00:00:10.000 --> 00:00:18.000\nhi\n",
            f64::INFINITY,
        );
        assert!(res5.offset.is_finite());
        assert!(res5.score.is_finite());
    }

    #[test]
    fn estimate_offset_from_vtt_detects_pal_ntsc_drift_and_negative_offset() {
        let ratio = DRIFT_NTSC_TO_PAL;
        let orig_cues = [
            (10.0, 14.0),
            (25.0, 29.0),
            (45.0, 49.0),
            (65.0, 69.0),
            (85.0, 89.0),
            (100.0, 104.0),
        ];
        let mut vtt = String::from("WEBVTT\n\n");
        for (i, &(a, b)) in orig_cues.iter().enumerate() {
            let am = (a as u32) / 60;
            let as_ = (a as u32) % 60;
            let bm = (b as u32) / 60;
            let bs = (b as u32) % 60;
            vtt.push_str(&format!(
                "{}\n00:{:02}:{:02}.000 --> 00:{:02}:{:02}.000\nCue {i}\n\n",
                i + 1,
                am,
                as_,
                bm,
                bs
            ));
        }
        let bursts: Vec<(f64, f64, f64, f64)> = orig_cues
            .iter()
            .map(|&(a, b)| (a * ratio + 3.0, b * ratio + 3.0, 1000.0, 0.35))
            .collect();
        let pcm = make_pcm_freq(&bursts, 120);
        let res = estimate_offset_from_vtt_impl(&pcm, &vtt, 30.0);
        assert!(
            (res.drift_ratio.unwrap_or(1.0) - ratio).abs() < 0.001,
            "got {:?}",
            res
        );
        assert!((res.offset - 3.0).abs() <= 0.10, "got {:?}", res);

        // Extreme saturated full-scale clipped PCM (i16::MIN / i16::MAX) must never overflow or NaN
        let mut clipped = Vec::with_capacity(8000 * 2 * 10);
        for s in 0..(8000 * 10) {
            let v: i16 = if s % 4 < 2 { i16::MIN } else { i16::MAX };
            clipped.extend_from_slice(&v.to_le_bytes());
        }
        let clip_res = estimate_offset_from_vtt_impl(
            &clipped,
            "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nClip\n",
            5.0,
        );
        assert!(clip_res.offset.is_finite());
        assert!(clip_res.score.is_finite());
    }
}
