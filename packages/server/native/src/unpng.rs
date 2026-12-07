//! High-speed Rust implementation of `unpackPngTs` (PNG iTXt & filtered pixel scanlines -> MPEG-TS).

use flate2::read::ZlibDecoder;
use std::borrow::Cow;
use std::io::Read;

#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;

const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TS_PKT: usize = 188;
const TS_SYNC: u8 = 0x47;
const UNPNG_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Cumulative inflated output cap across all compressed `iTXt` and `IDAT` chunks (32 MB).
const UNPNG_MAX_INFLATED_BYTES: usize = 32 * 1024 * 1024;
/// Maximum number of compressed `iTXt` chunks accepted per PNG (blocks multi-iTXt decompression bombs).
const UNPNG_MAX_COMPRESSED_ITXT: usize = 64;

#[inline]
fn find_ts_sync(buf: &[u8]) -> Option<usize> {
    let len = buf.len();
    if len > TS_PKT * 2 {
        let limit = len - TS_PKT * 2;
        let mut i = 0;
        while i < limit {
            if let Some(rel) = buf[i..limit].iter().position(|&b| b == TS_SYNC) {
                let idx = i + rel;
                if buf[idx + TS_PKT] == TS_SYNC && buf[idx + TS_PKT * 2] == TS_SYNC {
                    return Some(idx);
                }
                i = idx + 1;
            } else {
                break;
            }
        }
    }
    if len > TS_PKT {
        let limit = len - TS_PKT;
        let mut i = 0;
        while i < limit {
            if let Some(rel) = buf[i..limit].iter().position(|&b| b == TS_SYNC) {
                let idx = i + rel;
                if buf[idx + TS_PKT] == TS_SYNC {
                    return Some(idx);
                }
                i = idx + 1;
            } else {
                break;
            }
        }
    }
    None
}

#[inline]
fn trim_ts_range(buf: &[u8]) -> Option<(usize, usize)> {
    let start = find_ts_sync(buf)?;
    let mut end = buf.len() - ((buf.len() - start) % TS_PKT);
    while end >= start + TS_PKT && buf[end - TS_PKT] != TS_SYNC {
        end -= TS_PKT;
    }
    if end > start {
        Some((start, end))
    } else {
        None
    }
}

#[inline(always)]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let ai = a as i32;
    let bi = b as i32;
    let ci = c as i32;
    let p = ai + bi - ci;
    let pa = (p - ai).abs();
    let pb = (p - bi).abs();
    let pc = (p - ci).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

fn unfilter_scanlines(raw: &[u8], width: usize, height: usize, bpp: usize) -> Option<Vec<u8>> {
    let stride = width.checked_mul(bpp)?;
    let row_size = stride.checked_add(1)?;
    let total_raw = height.checked_mul(row_size)?;
    if raw.len() < total_raw {
        return None;
    }
    let total_pix = height.checked_mul(stride)?;
    let mut pix = vec![0u8; total_pix];

    for y in 0..height {
        let src_base = y * row_size;
        let filter = raw[src_base];
        let src = &raw[src_base + 1..src_base + row_size];
        let dst_start = y * stride;

        match filter {
            0 => {
                pix[dst_start..dst_start + stride].copy_from_slice(src);
            }
            1 => {
                let dst = &mut pix[dst_start..dst_start + stride];
                let first = bpp.min(stride);
                dst[..first].copy_from_slice(&src[..first]);
                for x in first..stride {
                    dst[x] = src[x].wrapping_add(dst[x - bpp]);
                }
            }
            2 => {
                if y == 0 {
                    pix[dst_start..dst_start + stride].copy_from_slice(src);
                } else {
                    let (prev_all, curr_all) = pix.split_at_mut(dst_start);
                    let prev = &prev_all[dst_start - stride..dst_start];
                    let dst = &mut curr_all[..stride];
                    for ((d, &s), &p) in dst.iter_mut().zip(src.iter()).zip(prev.iter()) {
                        *d = s.wrapping_add(p);
                    }
                }
            }
            3 => {
                if y == 0 {
                    let dst = &mut pix[dst_start..dst_start + stride];
                    let first = bpp.min(stride);
                    dst[..first].copy_from_slice(&src[..first]);
                    for x in first..stride {
                        dst[x] = src[x].wrapping_add(dst[x - bpp] >> 1);
                    }
                } else {
                    let (prev_all, curr_all) = pix.split_at_mut(dst_start);
                    let prev = &prev_all[dst_start - stride..dst_start];
                    let dst = &mut curr_all[..stride];
                    let first = bpp.min(stride);
                    for ((d, &s), &p) in dst[..first]
                        .iter_mut()
                        .zip(&src[..first])
                        .zip(&prev[..first])
                    {
                        *d = s.wrapping_add(p >> 1);
                    }
                    for x in first..stride {
                        let avg = ((dst[x - bpp] as u16 + prev[x] as u16) >> 1) as u8;
                        dst[x] = src[x].wrapping_add(avg);
                    }
                }
            }
            4 => {
                if y == 0 {
                    let dst = &mut pix[dst_start..dst_start + stride];
                    let first = bpp.min(stride);
                    dst[..first].copy_from_slice(&src[..first]);
                    for x in first..stride {
                        dst[x] = src[x].wrapping_add(dst[x - bpp]);
                    }
                } else {
                    let (prev_all, curr_all) = pix.split_at_mut(dst_start);
                    let prev = &prev_all[dst_start - stride..dst_start];
                    let dst = &mut curr_all[..stride];
                    let first = bpp.min(stride);
                    for ((d, &s), &p) in dst[..first]
                        .iter_mut()
                        .zip(&src[..first])
                        .zip(&prev[..first])
                    {
                        *d = s.wrapping_add(p);
                    }
                    for x in first..stride {
                        let p = paeth(dst[x - bpp], prev[x], prev[x - bpp]);
                        dst[x] = src[x].wrapping_add(p);
                    }
                }
            }
            _ => return None,
        }
    }
    Some(pix)
}

enum InflateErr {
    Corrupt,
    CapExceeded,
}

/// Zero-copy chained slice reader for multi-IDAT zlib decompression without concatenating chunks.
struct MultiSliceReader<'a> {
    slices: &'a [&'a [u8]],
    idx: usize,
    off: usize,
}

impl<'a> MultiSliceReader<'a> {
    #[inline]
    fn new(slices: &'a [&'a [u8]]) -> Self {
        Self {
            slices,
            idx: 0,
            off: 0,
        }
    }
}

impl Read for MultiSliceReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.idx < self.slices.len() {
            let cur = self.slices[self.idx];
            if self.off < cur.len() {
                let avail = &cur[self.off..];
                let n = avail.len().min(buf.len());
                buf[..n].copy_from_slice(&avail[..n]);
                self.off += n;
                if self.off == cur.len() {
                    self.idx += 1;
                    self.off = 0;
                }
                return Ok(n);
            }
            self.idx += 1;
            self.off = 0;
        }
        Ok(0)
    }
}

fn inflate_capped_reader<R: Read>(
    reader: R,
    cap: usize,
    hint: usize,
) -> std::result::Result<Vec<u8>, InflateErr> {
    let mut decoder = ZlibDecoder::new(reader).take((cap as u64).saturating_add(1));
    let mut out = Vec::with_capacity(hint.min(cap).min(4 * 1024 * 1024));
    if decoder.read_to_end(&mut out).is_err() {
        return Err(InflateErr::Corrupt);
    }
    if out.len() > cap {
        return Err(InflateErr::CapExceeded);
    }
    Ok(out)
}

enum ItxtErr {
    Invalid,
    CapExceeded,
}

fn parse_itxt<'a>(
    data: &'a [u8],
    max_bytes: usize,
) -> std::result::Result<(&'a [u8], Cow<'a, [u8]>), ItxtErr> {
    let kw_end = data.iter().position(|&b| b == 0).ok_or(ItxtErr::Invalid)?;
    if kw_end == 0 || kw_end + 3 > data.len() {
        return Err(ItxtErr::Invalid);
    }
    let lang_end = kw_end
        + 3
        + data[kw_end + 3..]
            .iter()
            .position(|&b| b == 0)
            .ok_or(ItxtErr::Invalid)?;
    let trans_end = lang_end
        + 1
        + data[lang_end + 1..]
            .iter()
            .position(|&b| b == 0)
            .ok_or(ItxtErr::Invalid)?;
    let text_bytes = &data[trans_end + 1..];
    let payload = if data[kw_end + 1] == 1 {
        let inflated =
            inflate_capped_reader(text_bytes, max_bytes, text_bytes.len().saturating_mul(2))
                .map_err(|e| match e {
                    InflateErr::CapExceeded => ItxtErr::CapExceeded,
                    InflateErr::Corrupt => ItxtErr::Invalid,
                })?;
        Cow::Owned(inflated)
    } else {
        if text_bytes.len() > max_bytes {
            return Err(ItxtErr::CapExceeded);
        }
        Cow::Borrowed(text_bytes)
    };
    Ok((&data[..kw_end], payload))
}

/// Streaming forgiving base64 decoder: consumes `iTXt` byte slices directly without building
/// an intermediate whitespace-stripped `String`.
struct StreamingBase64Decoder {
    out: Vec<u8>,
    acc: u32,
    bits: u32,
    valid_chars: usize,
    done: bool,
}

impl StreamingBase64Decoder {
    fn with_capacity(est_b64_bytes: usize) -> Self {
        Self {
            out: Vec::with_capacity((est_b64_bytes / 4).saturating_mul(3)),
            acc: 0,
            bits: 0,
            valid_chars: 0,
            done: false,
        }
    }

    #[inline]
    fn feed(&mut self, bytes: &[u8]) {
        if self.done {
            return;
        }
        for &b in bytes {
            let val = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' | b'-' => 62,
                b'/' | b'_' => 63,
                b'=' => {
                    self.done = true;
                    break;
                }
                _ => continue,
            };
            self.valid_chars += 1;
            self.acc = (self.acc << 6) | (val as u32);
            self.bits += 6;
            if self.bits >= 8 {
                self.bits -= 8;
                self.out.push(((self.acc >> self.bits) & 0xff) as u8);
            }
        }
    }
}

pub(crate) fn unpack_png_ts_impl(buf: &[u8]) -> Option<Vec<u8>> {
    if buf.len() < PNG_SIG.len() || buf.len() > UNPNG_MAX_BYTES || buf[..8] != PNG_SIG {
        return None;
    }

    let mut width: usize = 0;
    let mut height: usize = 0;
    let mut bit_depth: u8 = 0;
    let mut color_type: i32 = -1;
    let mut interlace: i32 = -1;
    let mut idats: Vec<&[u8]> = Vec::with_capacity(4);
    let mut itxt: Vec<(&[u8], Cow<'_, [u8]>)> = Vec::new();
    let mut itxt_total_bytes: usize = 0;
    let mut cumulative_inflated: usize = 0;
    let mut compressed_itxt_count: usize = 0;

    let mut pos: usize = PNG_SIG.len();
    while pos + 12 <= buf.len() {
        let len = u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]) as usize;
        let ctype = &buf[pos + 4..pos + 8];
        let Some(data_end) = pos.checked_add(8).and_then(|p| p.checked_add(len)) else {
            break;
        };
        let Some(chunk_end) = data_end.checked_add(4) else {
            break;
        };
        if chunk_end > buf.len() {
            break;
        }
        let data = &buf[pos + 8..data_end];
        if ctype == b"IHDR" && len >= 13 {
            width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
            height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]) as usize;
            bit_depth = data[8];
            color_type = data[9] as i32;
            interlace = data[12] as i32;
        } else if ctype == b"IDAT" {
            idats.push(data);
        } else if ctype == b"iTXt" {
            let is_compressed = match data.iter().position(|&b| b == 0) {
                Some(kw_end) if kw_end > 0 && kw_end + 3 <= data.len() => data[kw_end + 1] == 1,
                _ => false,
            };
            if is_compressed {
                if compressed_itxt_count >= UNPNG_MAX_COMPRESSED_ITXT {
                    return None;
                }
                compressed_itxt_count += 1;
                let inflate_remaining =
                    UNPNG_MAX_INFLATED_BYTES.saturating_sub(cumulative_inflated);
                if inflate_remaining == 0 {
                    return None;
                }
                match parse_itxt(data, inflate_remaining) {
                    Ok(entry) => {
                        cumulative_inflated = cumulative_inflated.saturating_add(entry.1.len());
                        itxt_total_bytes = itxt_total_bytes.saturating_add(entry.1.len());
                        itxt.push(entry);
                    }
                    Err(ItxtErr::CapExceeded) => return None,
                    Err(ItxtErr::Invalid) => {}
                }
            } else {
                let remaining = UNPNG_MAX_BYTES.saturating_sub(itxt_total_bytes);
                if remaining > 0 {
                    if let Ok(entry) = parse_itxt(data, remaining) {
                        itxt_total_bytes = itxt_total_bytes.saturating_add(entry.1.len());
                        itxt.push(entry);
                    }
                }
            }
        } else if ctype == b"IEND" {
            break;
        }
        pos = chunk_end;
    }

    if !itxt.is_empty() {
        itxt.sort_by(|a, b| a.0.cmp(b.0));
        let mut decoder = StreamingBase64Decoder::with_capacity(itxt_total_bytes);
        for (_, chunk) in &itxt {
            decoder.feed(chunk);
        }
        if decoder.valid_chars >= 4 {
            let mut decoded = decoder.out;
            if let Some((s, e)) = trim_ts_range(&decoded) {
                if s > 0 {
                    decoded.copy_within(s..e, 0);
                }
                decoded.truncate(e - s);
                return Some(decoded);
            }
        }
    }

    let bpp: usize = match color_type {
        0 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => 0,
    };
    if width > 0 && height > 0 && bit_depth == 8 && interlace == 0 && bpp > 0 && !idats.is_empty() {
        let inflate_remaining = UNPNG_MAX_INFLATED_BYTES.saturating_sub(cumulative_inflated);
        let expected = width
            .checked_mul(bpp)
            .and_then(|s| s.checked_add(1))
            .and_then(|r| r.checked_mul(height))?;
        if expected == 0 || expected > inflate_remaining {
            return None;
        }
        let inflated = if idats.len() == 1 {
            inflate_capped_reader(idats[0], inflate_remaining, expected).ok()
        } else {
            inflate_capped_reader(MultiSliceReader::new(&idats), inflate_remaining, expected).ok()
        };
        if let Some(raw) = inflated {
            if let Some(mut pix) = unfilter_scanlines(&raw, width, height, bpp) {
                if let Some((s, e)) = trim_ts_range(&pix) {
                    if s > 0 {
                        pix.copy_within(s..e, 0);
                    }
                    pix.truncate(e - s);
                    return Some(pix);
                }
            }
        }
    }

    None
}

#[cfg(not(test))]
#[napi(js_name = "unpackPngTs", catch_unwind)]
pub fn unpack_png_ts(buf: &[u8]) -> Result<Option<Buffer>> {
    Ok(unpack_png_ts_impl(buf).map(Buffer::from))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn make_chunk(ctype: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + data.len());
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(ctype);
        out.extend_from_slice(data);
        out.extend_from_slice(&[0, 0, 0, 0]);
        out
    }

    fn zlib_compress(data: &[u8]) -> Vec<u8> {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn rejects_non_png() {
        assert_eq!(unpack_png_ts_impl(b"not a png"), None);
    }

    #[test]
    fn unpacks_filtered_scanlines() {
        let mut ts = vec![0xaa; 3 * TS_PKT];
        for p in 0..3 {
            ts[p * TS_PKT] = TS_SYNC;
            ts[p * TS_PKT + 1] = p as u8;
        }
        let width = 16usize;
        let bpp = 3usize;
        let stride = width * bpp;
        let height = ts.len().div_ceil(stride);
        let mut pix = vec![0u8; height * stride];
        pix[..ts.len()].copy_from_slice(&ts);

        let mut scanlines = Vec::with_capacity(height * (stride + 1));
        for y in 0..height {
            let filter = (y % 5) as u8;
            scanlines.push(filter);
            for x in 0..stride {
                let cur = pix[y * stride + x];
                let a = if x >= bpp {
                    pix[y * stride + x - bpp]
                } else {
                    0
                };
                let b = if y > 0 { pix[(y - 1) * stride + x] } else { 0 };
                let c = if x >= bpp && y > 0 {
                    pix[(y - 1) * stride + x - bpp]
                } else {
                    0
                };
                let pred = match filter {
                    0 => 0,
                    1 => a,
                    2 => b,
                    3 => ((a as u16 + b as u16) >> 1) as u8,
                    4 => paeth(a, b, c),
                    _ => unreachable!(),
                };
                scanlines.push(cur.wrapping_sub(pred));
            }
        }

        let mut ihdr = vec![0u8; 13];
        ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
        ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 2;

        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        png.extend_from_slice(&make_chunk(b"IDAT", &zlib_compress(&scanlines)));
        png.extend_from_slice(&make_chunk(b"IEND", &[]));

        assert_eq!(unpack_png_ts_impl(&png).as_deref(), Some(ts.as_slice()));
    }

    #[test]
    fn unpacks_sorted_compressed_and_plain_itxt_chunks() {
        let mut ts = vec![0x55; 3 * TS_PKT];
        for p in 0..3 {
            ts[p * TS_PKT] = TS_SYNC;
            ts[p * TS_PKT + 1] = (p + 1) as u8;
        }
        // Encode TS as standard base64
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut b64 = String::new();
        for chunk in ts.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            b64.push(TABLE[((n >> 18) & 63) as usize] as char);
            b64.push(TABLE[((n >> 12) & 63) as usize] as char);
            b64.push(if chunk.len() > 1 {
                TABLE[((n >> 6) & 63) as usize] as char
            } else {
                '='
            });
            b64.push(if chunk.len() > 2 {
                TABLE[(n & 63) as usize] as char
            } else {
                '='
            });
        }
        let half = b64.len() / 2;
        let mut c2 = b"b_part\0\x01\0\0\0".to_vec();
        c2.extend_from_slice(&zlib_compress(&b64.as_bytes()[half..]));
        let mut c1 = b"a_part\0\x00\0\0\0".to_vec();
        c1.extend_from_slice(&b64.as_bytes()[..half]);

        let mut ihdr = vec![0u8; 13];
        ihdr[3] = 1;
        ihdr[7] = 1;
        ihdr[8] = 8;
        ihdr[9] = 6;
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        png.extend_from_slice(&make_chunk(b"iTXt", &c2));
        png.extend_from_slice(&make_chunk(b"iTXt", &c1));
        png.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png).as_deref(), Some(ts.as_slice()));
    }

    #[test]
    fn rejects_truncated_corrupt_zlib_and_overflow_chunk_lengths() {
        assert_eq!(unpack_png_ts_impl(&[]), None);
        assert_eq!(unpack_png_ts_impl(&PNG_SIG), None);

        // Chunk with u32::MAX length must not panic
        let mut bad_len = PNG_SIG.to_vec();
        bad_len.extend_from_slice(&u32::MAX.to_be_bytes());
        bad_len.extend_from_slice(b"IDAT");
        bad_len.extend_from_slice(&[0u8; 8]);
        assert_eq!(unpack_png_ts_impl(&bad_len), None);

        // Corrupt zlib in IDAT
        let mut ihdr = vec![0u8; 13];
        ihdr[3] = 4;
        ihdr[7] = 4;
        ihdr[8] = 8;
        ihdr[9] = 2;
        let mut bad_zlib = PNG_SIG.to_vec();
        bad_zlib.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        bad_zlib.extend_from_slice(&make_chunk(b"IDAT", b"not-valid-zlib"));
        bad_zlib.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&bad_zlib), None);
    }

    #[test]
    fn unpacks_multi_idat_with_leading_offset_using_multi_slice_reader() {
        let mut ts = vec![0xbb; 4 * TS_PKT];
        for p in 0..4 {
            ts[p * TS_PKT] = TS_SYNC;
            ts[p * TS_PKT + 1] = p as u8;
        }
        let lead = 17usize;
        let width = 20usize;
        let bpp = 4usize;
        let stride = width * bpp;
        let height = (ts.len() + lead).div_ceil(stride);
        let mut pix = vec![0x11; height * stride];
        pix[lead..lead + ts.len()].copy_from_slice(&ts);

        let mut scanlines = Vec::with_capacity(height * (stride + 1));
        for y in 0..height {
            scanlines.push(0);
            scanlines.extend_from_slice(&pix[y * stride..(y + 1) * stride]);
        }
        let compressed = zlib_compress(&scanlines);

        let mut ihdr = vec![0u8; 13];
        ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
        ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;

        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        // Split compressed zlib stream across multiple IDATs (including an empty IDAT)
        let step = (compressed.len() / 4).max(1);
        png.extend_from_slice(&make_chunk(b"IDAT", &[]));
        let mut off = 0usize;
        while off < compressed.len() {
            let end = (off + step).min(compressed.len());
            png.extend_from_slice(&make_chunk(b"IDAT", &compressed[off..end]));
            off = end;
        }
        png.extend_from_slice(&make_chunk(b"IEND", &[]));

        assert_eq!(unpack_png_ts_impl(&png).as_deref(), Some(ts.as_slice()));
    }

    #[test]
    fn blocks_h5_multi_itxt_chunk_count_and_32mb_cumulative_decompression_bombs() {
        let mut ihdr = vec![0u8; 13];
        ihdr[3] = 1;
        ihdr[7] = 1;
        ihdr[8] = 8;
        ihdr[9] = 6;

        // Bomb 1: 65 compressed iTXt chunks exceeds UNPNG_MAX_COMPRESSED_ITXT (64)
        let small_z = zlib_compress(b"AAAA");
        let mut png_many = Vec::new();
        png_many.extend_from_slice(&PNG_SIG);
        png_many.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        for i in 0..65usize {
            let mut chunk_data = format!("k{i:03}\0\x01\0\0\0").into_bytes();
            chunk_data.extend_from_slice(&small_z);
            png_many.extend_from_slice(&make_chunk(b"iTXt", &chunk_data));
        }
        png_many.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png_many), None);

        // Bomb 2: 34 x 1 MB compressed zeros = 34 MB > 32 MB cumulative cap
        let one_mb = vec![b'A'; 1024 * 1024];
        let one_mb_z = zlib_compress(&one_mb);
        let mut png_big = Vec::new();
        png_big.extend_from_slice(&PNG_SIG);
        png_big.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        for i in 0..34usize {
            let mut chunk_data = format!("b{i:02}\0\x01\0\0\0").into_bytes();
            chunk_data.extend_from_slice(&one_mb_z);
            png_big.extend_from_slice(&make_chunk(b"iTXt", &chunk_data));
        }
        png_big.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png_big), None);
    }

    #[test]
    fn streams_whitespace_padded_itxt_base64_and_trims_leading_bytes_in_place() {
        let mut payload = vec![0x00, 0x01, 0x02, 0x03, 0x04]; // 5 junk bytes before TS sync
        let mut ts = vec![0x77; 3 * TS_PKT];
        for p in 0..3 {
            ts[p * TS_PKT] = TS_SYNC;
            ts[p * TS_PKT + 1] = p as u8;
        }
        payload.extend_from_slice(&ts);

        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut b64 = String::new();
        for (ci, chunk) in payload.chunks(3).enumerate() {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            b64.push(TABLE[((n >> 18) & 63) as usize] as char);
            b64.push(TABLE[((n >> 12) & 63) as usize] as char);
            b64.push(if chunk.len() > 1 {
                TABLE[((n >> 6) & 63) as usize] as char
            } else {
                '='
            });
            b64.push(if chunk.len() > 2 {
                TABLE[(n & 63) as usize] as char
            } else {
                '='
            });
            if ci % 16 == 15 {
                b64.push_str("\r\n \t");
            }
        }
        let mut c1 = b"p1\0\x00\0\0\0".to_vec();
        c1.extend_from_slice(b64.as_bytes());

        let mut ihdr = vec![0u8; 13];
        ihdr[3] = 1;
        ihdr[7] = 1;
        ihdr[8] = 8;
        ihdr[9] = 6;
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        png.extend_from_slice(&make_chunk(b"iTXt", &c1));
        png.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png).as_deref(), Some(ts.as_slice()));
    }

    #[test]
    fn chaos_invalid_utf8_itxt_corrupt_chunks_and_huge_dimensions_never_panic() {
        let mut ihdr = vec![0u8; 13];
        // Huge u32::MAX x u32::MAX dimensions (overflow check!)
        ihdr[0..4].copy_from_slice(&u32::MAX.to_be_bytes());
        ihdr[4..8].copy_from_slice(&u32::MAX.to_be_bytes());
        ihdr[8] = 8;
        ihdr[9] = 6;

        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        // Invalid UTF-8 bytes in uncompressed & compressed iTXt chunks
        let mut bad_utf8_itxt = b"kw\0\x00\0\0\0".to_vec();
        bad_utf8_itxt.extend_from_slice(&[0xff, 0xfe, 0x80, 0xc0, 0xaf]);
        png.extend_from_slice(&make_chunk(b"iTXt", &bad_utf8_itxt));
        // Malformed iTXt missing NUL terminators
        png.extend_from_slice(&make_chunk(b"iTXt", b"no_null_at_all"));
        png.extend_from_slice(&make_chunk(b"iTXt", b"\0\x01\0\0\0bad"));
        // Corrupt compressed iTXt
        png.extend_from_slice(&make_chunk(b"iTXt", b"badz\0\x01\0\0\0\x78\x9c\xff\xff"));
        png.extend_from_slice(&make_chunk(
            b"IDAT",
            &[0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01],
        ));
        png.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png), None);
    }

    #[test]
    fn rejects_invalid_filter_byte_and_interlaced_or_16bit_png() {
        let mut ihdr = vec![0u8; 13];
        ihdr[3] = 4;
        ihdr[7] = 4;
        ihdr[8] = 8;
        ihdr[9] = 2;
        let bad_filter = zlib_compress(&[9u8; 4 * (4 * 3 + 1)]);
        let mut png = Vec::new();
        png.extend_from_slice(&PNG_SIG);
        png.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        png.extend_from_slice(&make_chunk(b"IDAT", &bad_filter));
        png.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png), None);

        // Interlaced = 1 rejected cleanly
        ihdr[12] = 1;
        let mut png_interlaced = Vec::new();
        png_interlaced.extend_from_slice(&PNG_SIG);
        png_interlaced.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        png_interlaced.extend_from_slice(&make_chunk(b"IDAT", &zlib_compress(&[0u8; 64])));
        png_interlaced.extend_from_slice(&make_chunk(b"IEND", &[]));
        assert_eq!(unpack_png_ts_impl(&png_interlaced), None);
    }
}
