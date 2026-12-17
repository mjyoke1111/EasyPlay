package app.easyplay.mobile;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.regex.Pattern;
import java.util.zip.Inflater;

/**
 * Unpacks MPEG-TS payloads disguised inside PNG iTXt chunks or 8-bit filtered RGB pixel scanlines,
 * and locates MPEG-TS sync boundaries when junk/JPEG prefixes precede video packets.
 */
final class PngTsUnpacker {
  static final int TS_SYNC_SCAN_BYTES = 256 * 1024;
  private static final int MAX_COMPRESSED_ITXT_CHUNKS = 64;
  private static final int TS_PKT = 188;
  private static final byte TS_SYNC = 0x47;
  private static final byte[] PNG_SIG = {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
  private static final Pattern WS_RE = Pattern.compile("\\s+");

  private PngTsUnpacker() {}

  static int findTsSyncOffset(byte[] buf, int maxScan) {
    if (buf == null || buf.length < TS_PKT * 2 + 4) return -1;
    int limit = Math.min(buf.length - (TS_PKT * 2 + 3), Math.max(0, maxScan));
    for (int i = 0; i < limit; i++) {
      if (!isValidTsPacketHeader(buf, i)) continue;
      int packets = 1;
      int j = i + TS_PKT;
      while (j + 3 < buf.length && packets < 4 && isValidTsPacketHeader(buf, j)) {
        packets++;
        j += TS_PKT;
      }
      if (packets >= 3) return i;
    }
    return -1;
  }

  private static boolean isValidTsPacketHeader(byte[] buf, int off) {
    return (buf[off] & 0xFF) == 0x47
        && (buf[off + 1] & 0x80) == 0
        && (buf[off + 3] & 0xC0) == 0;
  }

  static boolean isImageMagic(byte[] buf) {
    if (buf == null || buf.length < 2) return false;
    if (isPngBytes(buf)) return true;
    if (buf.length >= 3 && (buf[0] & 0xFF) == 0xFF && (buf[1] & 0xFF) == 0xD8 && (buf[2] & 0xFF) == 0xFF) {
      return true;
    }
    if (buf.length >= 4 && buf[0] == 'G' && buf[1] == 'I' && buf[2] == 'F' && buf[3] == '8') {
      return true;
    }
    if (buf[0] == 'B' && buf[1] == 'M') {
      return true;
    }
    return buf.length >= 12
        && buf[0] == 'R' && buf[1] == 'I' && buf[2] == 'F' && buf[3] == 'F'
        && buf[8] == 'W' && buf[9] == 'E' && buf[10] == 'B' && buf[11] == 'P';
  }

  /**
   * Shared safe unpacker for unencrypted disguised-image segments (PNG iTXt/IDAT or
   * junk/JPEG/GIF/BMP/WebP-prefixed TS). Never strips encrypted or non-image binary media.
   */
  static byte[] unpackDisguisedImageTs(
      byte[] full, boolean isDisguisedImage, boolean isEncrypted, boolean allowPrefixStrip) {
    if (isEncrypted || full == null || full.length == 0) return null;
    if (isPngBytes(full)) {
      byte[] ts = unpackPngTs(full);
      if (ts != null) return ts;
    }
    if (allowPrefixStrip
        && (isDisguisedImage || isImageMagic(full))
        && (full[0] & 0xFF) != 0x47
        && !LocalProxyServer.isBinaryMediaMagic(full)) {
      int off = findTsSyncOffset(full, TS_SYNC_SCAN_BYTES);
      if (off > 0) {
        return Arrays.copyOfRange(full, off, full.length);
      }
    }
    return null;
  }

  static boolean isPngBytes(byte[] buf) {
    if (buf == null || buf.length < PNG_SIG.length) return false;
    for (int i = 0; i < PNG_SIG.length; i++) if (buf[i] != PNG_SIG[i]) return false;
    return true;
  }

  private static int readU32BE(byte[] b, int off) {
    return ((b[off] & 0xFF) << 24) | ((b[off + 1] & 0xFF) << 16) | ((b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
  }

  private static byte[] inflateZlib(byte[] input, int maxOut) {
    Inflater inf = new Inflater();
    byte[] buf = LocalProxyServer.acquireTransferBuf();
    try {
      inf.setInput(input);
      ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(input.length * 2, LocalProxyServer.STREAM_BUF_SIZE));
      int total = 0;
      while (!inf.finished()) {
        int n = inf.inflate(buf);
        if (n > 0) {
          total += n;
          if (total > maxOut) return null;
          out.write(buf, 0, n);
        } else if (inf.needsInput() || inf.needsDictionary()) break;
      }
      return out.toByteArray();
    } catch (Exception ignored) {
      return null;
    } finally {
      LocalProxyServer.releaseTransferBuf(buf);
      inf.end();
    }
  }

  private static int findTsSync(byte[] buf) {
    for (int i = 0, lim = buf.length - TS_PKT * 2; i < lim; i++) {
      if (buf[i] == TS_SYNC && buf[i + TS_PKT] == TS_SYNC && buf[i + TS_PKT * 2] == TS_SYNC) return i;
    }
    for (int i = 0, lim = buf.length - TS_PKT; i < lim; i++) {
      if (buf[i] == TS_SYNC && buf[i + TS_PKT] == TS_SYNC) return i;
    }
    return -1;
  }

  private static byte[] trimTs(byte[] buf) {
    int start = findTsSync(buf);
    if (start < 0) return null;
    int end = buf.length - ((buf.length - start) % TS_PKT);
    while (end - TS_PKT >= start && buf[end - TS_PKT] != TS_SYNC) end -= TS_PKT;
    if (end <= start) return null;
    byte[] out = new byte[end - start];
    System.arraycopy(buf, start, out, 0, out.length);
    return out;
  }

  private static int paethPredictor(int a, int b, int c) {
    int p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  }

  private static byte[] unfilterScanlines(byte[] raw, int width, int height, int bpp, int maxBytes) {
    long strideL = (long) width * bpp, rowSizeL = strideL + 1L, totalL = (long) height * rowSizeL;
    if (strideL <= 0 || totalL > maxBytes || raw.length < totalL) return null;
    int stride = (int) strideL, rowSize = (int) rowSizeL;
    byte[] pix = new byte[height * stride];
    for (int y = 0; y < height; y++) {
      int srcOff = y * rowSize, dstOff = y * stride, filter = raw[srcOff] & 0xFF;
      for (int x = 0; x < stride; x++) {
        int f = raw[srcOff + 1 + x] & 0xFF;
        int a = x >= bpp ? (pix[dstOff + x - bpp] & 0xFF) : 0;
        int b = y > 0 ? (pix[dstOff - stride + x] & 0xFF) : 0;
        int c = (x >= bpp && y > 0) ? (pix[dstOff - stride + x - bpp] & 0xFF) : 0;
        int val;
        switch (filter) {
          case 0: val = f; break;
          case 1: val = (f + a) & 0xFF; break;
          case 2: val = (f + b) & 0xFF; break;
          case 3: val = (f + ((a + b) >> 1)) & 0xFF; break;
          case 4: val = (f + paethPredictor(a, b, c)) & 0xFF; break;
          default: return null;
        }
        pix[dstOff + x] = (byte) val;
      }
    }
    return pix;
  }

  private static int indexOfZero(byte[] b, int from, int end) {
    for (int i = from; i < end; i++) if (b[i] == 0) return i;
    return -1;
  }

  private static byte[] decodeBase64Strict(String s) {
    int len = s.length();
    if (len == 0) return new byte[0];
    ByteArrayOutputStream out = new ByteArrayOutputStream((len * 3) / 4);
    int val = 0, bits = 0;
    for (int i = 0; i < len; i++) {
      char c = s.charAt(i);
      if (c == '=') break;
      int d;
      if (c >= 'A' && c <= 'Z') d = c - 'A';
      else if (c >= 'a' && c <= 'z') d = c - 'a' + 26;
      else if (c >= '0' && c <= '9') d = c - '0' + 52;
      else if (c == '+' || c == '-') d = 62;
      else if (c == '/' || c == '_') d = 63;
      else throw new IllegalArgumentException("Invalid base64 char");
      val = (val << 6) | d;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.write((val >> bits) & 0xFF);
      }
    }
    return out.toByteArray();
  }

  static byte[] unpackPngTs(byte[] buf) {
    int maxBytes = LocalProxyServer.getUnpngMaxBytes();
    if (!isPngBytes(buf) || buf.length > maxBytes) return null;
    int width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = -1;
    ByteArrayOutputStream idatOut = new ByteArrayOutputStream();
    List<String[]> itxt = new ArrayList<>();
    int compressedItxtChunks = 0;
    int totalItxtBytes = 0;

    for (int pos = PNG_SIG.length; pos + 12 <= buf.length; ) {
      int len = readU32BE(buf, pos);
      if (len < 0 || pos + 12L + len > buf.length) break;
      String type = new String(buf, pos + 4, 4, StandardCharsets.ISO_8859_1);
      int ds = pos + 8, de = ds + len;
      if ("IHDR".equals(type) && len >= 13) {
        width = readU32BE(buf, ds); height = readU32BE(buf, ds + 4);
        bitDepth = buf[ds + 8] & 0xFF; colorType = buf[ds + 9] & 0xFF; interlace = buf[ds + 12] & 0xFF;
      } else if ("IDAT".equals(type)) {
        idatOut.write(buf, ds, len);
      } else if ("iTXt".equals(type)) {
        int kwEnd = indexOfZero(buf, ds, de);
        int langEnd = (kwEnd > ds && kwEnd + 3 <= de) ? indexOfZero(buf, kwEnd + 3, de) : -1;
        int transEnd = langEnd >= 0 ? indexOfZero(buf, langEnd + 1, de) : -1;
        if (transEnd >= 0 && transEnd + 1 <= de) {
          String kw = new String(buf, ds, kwEnd - ds, StandardCharsets.ISO_8859_1);
          int compFlag = buf[kwEnd + 1] & 0xFF;
          if (compFlag == 1 && ++compressedItxtChunks > MAX_COMPRESSED_ITXT_CHUNKS) return null;
          int remainingBudget = maxBytes - totalItxtBytes;
          if (remainingBudget <= 0) return null;
          byte[] tBytes = new byte[de - (transEnd + 1)];
          System.arraycopy(buf, transEnd + 1, tBytes, 0, tBytes.length);
          byte[] decoded;
          if (compFlag == 1) {
            decoded = inflateZlib(tBytes, remainingBudget);
            if (decoded == null) return null;
          } else {
            if (tBytes.length > remainingBudget) return null;
            decoded = tBytes;
          }
          totalItxtBytes += decoded.length;
          if (totalItxtBytes > maxBytes) return null;
          itxt.add(new String[] {kw, new String(decoded, StandardCharsets.UTF_8)});
        }
      } else if ("IEND".equals(type)) break;
      pos = de + 4;
    }

    if (!itxt.isEmpty()) {
      Collections.sort(itxt, (a, b) -> a[0].compareTo(b[0]));
      StringBuilder b64 = new StringBuilder();
      for (String[] entry : itxt) b64.append(entry[1]);
      String cleaned = WS_RE.matcher(b64.toString()).replaceAll("");
      if (cleaned.length() >= 4) {
        try {
          byte[] ts = trimTs(decodeBase64Strict(cleaned));
          if (ts != null) return ts;
        } catch (Exception ignored) {}
      }
    }

    int bpp = colorType == 0 ? 1 : (colorType == 4 ? 2 : (colorType == 2 ? 3 : (colorType == 6 ? 4 : 0)));
    if (width > 0 && height > 0 && bitDepth == 8 && interlace == 0 && bpp > 0 && idatOut.size() > 0) {
      byte[] idatBytes = idatOut.toByteArray(); idatOut = null;
      byte[] inflated = inflateZlib(idatBytes, maxBytes); idatBytes = null;
      if (inflated != null) {
        byte[] pix = unfilterScanlines(inflated, width, height, bpp, maxBytes); inflated = null;
        if (pix != null) return trimTs(pix);
      }
    }
    return null;
  }
}
