//! High-speed Rust implementation of `unpackPngTs` (PNG iTXt & filtered pixel scanlines -> MPEG-TS).

use std::io::Read;
use flate2::read::ZlibDecoder;

#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;

const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TS_PKT: usize = 188;
const TS_SYNC: u8 = 0x47;
const UNPNG_MAX_BYTES: usize = 64 * 1024 * 1024;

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
                    for x in 0..stride {
                        dst[x] = src[x].wrapping_add(prev[x]);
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
                    for x in 0..first {
                        dst[x] = src[x].wrapping_add(prev[x] >> 1);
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
                    for x in 0..first {
                        dst[x] = src[x].wrapping_add(prev[x]);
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

fn inflate_capped(input: &[u8], cap: usize, hint: usize) -> Option<Vec<u8>> {
    let mut decoder = ZlibDecoder::new(input).take((cap as u64) + 1);
    let mut out = Vec::with_capacity(hint.min(cap));
    decoder.read_to_end(&mut out).ok()?;
    if out.len() > cap {
        return None;
    }
    Some(out)
}

fn parse_itxt(data: &[u8], max_bytes: usize) -> Option<(Vec<u8>, String)> {
    let kw_end = data.iter().position(|&b| b == 0)?;
    if kw_end == 0 || kw_end + 3 > data.len() {
        return None;
    }
    let lang_end = kw_end + 3 + data[kw_end + 3..].iter().position(|&b| b == 0)?;
    let trans_end = lang_end + 1 + data[lang_end + 1..].iter().position(|&b| b == 0)?;
    let text_bytes = &data[trans_end + 1..];
    let decoded = if data[kw_end + 1] == 1 {
        inflate_capped(text_bytes, max_bytes, text_bytes.len().saturating_mul(2))?
    } else {
        if text_bytes.len() > max_bytes {
            return None;
        }
        text_bytes.to_vec()
    };
    let text = String::from_utf8_lossy(&decoded).into_owned();
    Some((data[..kw_end].to_vec(), text))
}

fn decode_base64_forgiving(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((s.len() * 3) / 4);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for b in s.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    out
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
    let mut itxt: Vec<(Vec<u8>, String)> = Vec::new();
    let mut itxt_total_bytes: usize = 0;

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
            let remaining = UNPNG_MAX_BYTES.saturating_sub(itxt_total_bytes);
            if remaining > 0 {
                if let Some(entry) = parse_itxt(data, remaining) {
                    itxt_total_bytes = itxt_total_bytes.saturating_add(entry.1.len());
                    itxt.push(entry);
                }
            }
        } else if ctype == b"IEND" {
            break;
        }
        pos = chunk_end;
    }

    if !itxt.is_empty() {
        itxt.sort_by(|a, b| a.0.cmp(&b.0));
        let total_len: usize = itxt.iter().map(|e| e.1.len()).sum();
        let mut b64 = String::with_capacity(total_len);
        for (_, t) in &itxt {
            for ch in t.chars() {
                if !ch.is_whitespace() {
                    b64.push(ch);
                }
            }
        }
        if b64.len() >= 4 {
            let decoded = decode_base64_forgiving(&b64);
            if let Some((s, e)) = trim_ts_range(&decoded) {
                return Some(decoded[s..e].to_vec());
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
        let expected = width
            .checked_mul(bpp)
            .and_then(|s| s.checked_add(1))
            .and_then(|r| r.checked_mul(height))?;
        if expected == 0 || expected > UNPNG_MAX_BYTES {
            return None;
        }
        let inflated = if idats.len() == 1 {
            inflate_capped(idats[0], UNPNG_MAX_BYTES, expected)
        } else {
            let sum_len: usize = idats.iter().map(|s| s.len()).sum();
            let mut combined = Vec::with_capacity(sum_len);
            for s in idats {
                combined.extend_from_slice(s);
            }
            inflate_capped(&combined, UNPNG_MAX_BYTES, expected)
        };
        if let Some(raw) = inflated {
            if let Some(pix) = unfilter_scanlines(&raw, width, height, bpp) {
                if let Some((s, e)) = trim_ts_range(&pix) {
                    return Some(pix[s..e].to_vec());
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
        let height = (ts.len() + stride - 1) / stride;
        let mut pix = vec![0u8; height * stride];
        pix[..ts.len()].copy_from_slice(&ts);

        let mut scanlines = Vec::with_capacity(height * (stride + 1));
        for y in 0..height {
            let filter = (y % 5) as u8;
            scanlines.push(filter);
            for x in 0..stride {
                let cur = pix[y * stride + x];
                let a = if x >= bpp { pix[y * stride + x - bpp] } else { 0 };
                let b = if y > 0 { pix[(y - 1) * stride + x] } else { 0 };
                let c = if x >= bpp && y > 0 { pix[(y - 1) * stride + x - bpp] } else { 0 };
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
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut b64 = String::new();
        for chunk in ts.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            b64.push(TABLE[((n >> 18) & 63) as usize] as char);
            b64.push(TABLE[((n >> 12) & 63) as usize] as char);
            b64.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
            b64.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
        }
        let half = b64.len() / 2;
        let mut c2 = b"b_part\0\x01\0\0\0".to_vec();
        c2.extend_from_slice(&zlib_compress(b64[half..].as_bytes()));
        let mut c1 = b"a_part\0\x00\0\0\0".to_vec();
        c1.extend_from_slice(b64[..half].as_bytes());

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
}
