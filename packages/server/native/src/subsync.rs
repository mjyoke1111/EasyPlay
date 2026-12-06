//! High-speed Rust implementation of `estimateOffset` (audio RMS envelope cross-correlation).

#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;

const FRAME_MS: f64 = 20.0;
const MAX_SHIFT: f64 = 90.0;

#[cfg(not(test))]
#[napi(object)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
}

#[cfg(not(test))]
#[napi(object)]
pub struct SyncResult {
    pub offset: f64,
    pub score: f64,
    #[napi(js_name = "audioSeconds")]
    pub audio_seconds: f64,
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

fn envelope(pcm: &[u8]) -> Vec<f32> {
    const SAMPLES_PER_FRAME: usize = 160; // (8000 * 20) / 1000
    const BYTES_PER_FRAME: usize = SAMPLES_PER_FRAME * 2;
    let frames = pcm.len() / BYTES_PER_FRAME;
    let mut out = Vec::with_capacity(frames);
    let inv_denom = 1.0_f64 / (32768.0_f64 * 32768.0_f64 * SAMPLES_PER_FRAME as f64);

    for chunk in pcm.chunks_exact(BYTES_PER_FRAME) {
        let mut sum_sq: u64 = 0;
        for sample_bytes in chunk.chunks_exact(2) {
            let s = i16::from_le_bytes([sample_bytes[0], sample_bytes[1]]) as i64;
            sum_sq += (s * s) as u64;
        }
        out.push(((sum_sq as f64) * inv_denom).sqrt() as f32);
    }
    out
}

pub(crate) fn estimate_offset_impl(
    pcm: &[u8],
    cues: &[(f64, f64)],
    max_shift_sec: f64,
) -> (f64, f64, f64) {
    let speech = envelope(pcm);
    let n_frames = speech.len();
    let audio_seconds = (n_frames as f64 * FRAME_MS) / 1000.0;

    let mut wanted = vec![0u8; n_frames];
    for &(start, end) in cues {
        let raw_from = ((start * 1000.0) / FRAME_MS).floor();
        let raw_to = ((end * 1000.0) / FRAME_MS).ceil();
        if raw_from.is_nan() || raw_to.is_nan() {
            continue;
        }
        let from = raw_from.clamp(0.0, n_frames as f64) as usize;
        let to = raw_to.clamp(0.0, n_frames as f64) as usize;
        if from < to {
            wanted[from..to].fill(1);
        }
    }

    let speech_sum = speech.iter().fold(0.0_f64, |acc, &x| acc + x as f64);
    let mut active: Vec<usize> = Vec::with_capacity(n_frames / 2);
    for (i, &w) in wanted.iter().enumerate() {
        if w != 0 {
            active.push(i);
        }
    }

    if speech_sum == 0.0 || active.is_empty() || max_shift_sec.is_nan() {
        return (0.0, 0.0, audio_seconds);
    }

    let fps = 1000.0 / FRAME_MS;
    let max_shift = max_shift_sec.min((audio_seconds / 2.0).floor()) * fps;
    let step = fps / 2.0;

    let mut best_shift = 0.0_f64;
    let mut best_score = f64::NEG_INFINITY;
    let mut total = 0.0_f64;
    let mut count: usize = 0;
    let active_len = active.len() as f64;
    let n_frames_isize = n_frames as isize;

    let mut shift = -max_shift;
    while shift <= max_shift {
        let mut sum = 0.0_f64;
        if shift.fract() == 0.0 {
            let s_i = shift as isize;
            let start_idx = if s_i < 0 {
                let min_a = (-s_i) as usize;
                active.partition_point(|&a| a < min_a)
            } else {
                0
            };
            let end_idx = if s_i > 0 {
                let max_a = (n_frames_isize - s_i).max(0) as usize;
                active.partition_point(|&a| a < max_a)
            } else {
                active.len()
            };
            if start_idx < end_idx {
                for &a in &active[start_idx..end_idx] {
                    let at = (a as isize + s_i) as usize;
                    sum += speech[at] as f64;
                }
            }
        } else {
            for &a in &active {
                let at_r = ((a as f64) + shift + 0.5).floor() as isize;
                if at_r >= 0 && at_r < n_frames_isize {
                    sum += speech[at_r as usize] as f64;
                }
            }
        }

        let score = sum / active_len;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pcm(bursts: &[(f64, f64)], total_seconds: usize) -> Vec<u8> {
        let rate = 8000usize;
        let samples = total_seconds * rate;
        let mut pcm = vec![0u8; samples * 2];
        for i in 0..samples {
            let t = i as f64 / rate as f64;
            let talking = bursts.iter().any(|&(from, to)| t >= from && t <= to);
            let val = if talking {
                ((t * 2.0 * std::f64::consts::PI * 220.0).sin() * 0.4 * 32767.0) as i16
            } else {
                0
            };
            let bytes = val.to_le_bytes();
            pcm[i * 2] = bytes[0];
            pcm[i * 2 + 1] = bytes[1];
        }
        pcm
    }

    #[test]
    fn finds_positive_shift() {
        let pcm = make_pcm(&[(42.0, 52.0), (82.0, 96.0)], 120);
        let (offset, score, audio_seconds) =
            estimate_offset_impl(&pcm, &[(30.0, 40.0), (70.0, 84.0)], MAX_SHIFT);
        assert!((offset - 12.0).abs() <= 1.0, "got offset {offset}");
        assert!(score > 0.1, "got score {score}");
        assert_eq!(audio_seconds, 120.0);
    }

    #[test]
    fn handles_silence_and_nan() {
        let pcm = vec![0u8; 8000 * 2 * 10];
        let (offset, score, _) = estimate_offset_impl(&pcm, &[(1.0, 3.0)], MAX_SHIFT);
        assert_eq!((offset, score), (0.0, 0.0));

        let loud = make_pcm(&[(2.0, 4.0)], 10);
        let (o2, s2, _) = estimate_offset_impl(&loud, &[(2.0, 4.0)], f64::NAN);
        assert_eq!((o2, s2), (0.0, 0.0));
    }
}
