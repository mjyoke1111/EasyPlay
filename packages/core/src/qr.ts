/** ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1-5) with GF(256) LUTs & cached templates. */

const VERSIONS: ReadonlyArray<{ version: number; dataBytes: number; ecBytes: number; align: number[] }> = [
  { version: 1, dataBytes: 19, ecBytes: 7, align: [] },
  { version: 2, dataBytes: 34, ecBytes: 10, align: [6, 18] },
  { version: 3, dataBytes: 55, ecBytes: 15, align: [6, 22] },
  { version: 4, dataBytes: 80, ecBytes: 20, align: [6, 26] },
  { version: 5, dataBytes: 108, ecBytes: 26, align: [6, 30] }
];

const TEXT_ENCODER = new TextEncoder();
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];

const FORMAT_BITS = new Uint16Array(8);
for (let m = 0; m < 8; m++) {
  const data = 0b01000 | m;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) if ((rem >> (i + 10)) & 1) rem ^= 0x537 << i;
  FORMAT_BITS[m] = ((data << 10) | rem) ^ 0x5412;
}

const RS_GEN_CACHE: Record<number, Uint8Array> = {};
function rsGeneratorPoly(degree: number): Uint8Array {
  if (RS_GEN_CACHE[degree]) return RS_GEN_CACHE[degree];
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      if (!poly[j]) continue;
      next[j] ^= poly[j];
      next[j + 1] ^= GF_EXP[GF_LOG[poly[j]] + i];
    }
    poly = next;
  }
  return (RS_GEN_CACHE[degree] = poly);
}

interface VersionTemplate { size: number; mod: Uint8Array; dataIdx: Uint16Array; masks: Uint8Array[]; }
const TEMPLATES: Array<VersionTemplate | undefined> = [];
const CW_BUF = new Uint8Array(134), RS_WORK = new Uint8Array(134);
const MOD_BUF = new Uint8Array(1369), CAND_BUF = new Uint8Array(1369), BEST_BUF = new Uint8Array(1369);

const MASK_FNS: ReadonlyArray<(r: number, c: number) => boolean> = [
  (r, c) => ((r + c) & 1) === 0,
  (r) => (r & 1) === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (((r >> 1) + ((c / 3) | 0)) & 1) === 0,
  (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
  (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
  (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0
];

function getTemplate(vi: number): VersionTemplate {
  const cached = TEMPLATES[vi];
  if (cached) return cached;
  const spec = VERSIONS[vi], size = 17 + spec.version * 4, area = size * size;
  const mod = new Uint8Array(area), fn = new Uint8Array(area);
  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r >= 0 && r < size && c >= 0 && c < size) { const idx = r * size + c; mod[idx] = dark ? 1 : 0; fn[idx] = 1; }
  };
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const b = dr === -1 || dr === 7 || dc === -1 || dc === 7;
      setFn(top + dr, left + dc, !b && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)));
    }
  }
  for (const ar of spec.align) for (const ac of spec.align) {
    if (fn[ar * size + ac]) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) setFn(ar + dr, ac + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0));
  }
  for (let i = 8; i < size - 8; i++) { setFn(6, i, (i & 1) === 0); setFn(i, 6, (i & 1) === 0); }
  setFn(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { fn[8 * size + i] = 1; fn[i * size + 8] = 1; }
    if (i < 8) fn[8 * size + (size - 1 - i)] = 1;
    if (i < 7) fn[(size - 1 - i) * size + 8] = 1;
  }
  const idxList: number[] = [];
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const off = (up ? size - 1 - step : step) * size;
      if (!fn[off + right]) idxList.push(off + right);
      if (!fn[off + right - 1]) idxList.push(off + right - 1);
    }
  }
  const masks = MASK_FNS.map((mFn) => {
    const arr = new Uint8Array(area);
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fn[r * size + c] && mFn(r, c)) arr[r * size + c] = 1;
    return arr;
  });
  return (TEMPLATES[vi] = { size, mod, dataIdx: new Uint16Array(idxList), masks });
}

/** ISO/IEC 18004 MSB-first format placement (14..0) on both Copy 1 and Copy 2. */
function writeFormat(grid: Uint8Array, n: number, mask: number): void {
  const bitsVal = FORMAT_BITS[mask], r8 = 8 * n;
  for (let i = 0; i < 15; i++) {
    const v = (bitsVal >> (14 - i)) & 1;
    grid[i < 6 ? r8 + i : i === 6 ? r8 + 7 : i === 7 ? r8 + 8 : i === 8 ? 7 * n + 8 : (14 - i) * n + 8] = v;
    grid[i < 7 ? (n - 1 - i) * n + 8 : r8 + (n - 15 + i)] = v;
  }
}

function penaltyScore(g: Uint8Array, n: number): number {
  let score = 0, dark = 0;
  for (let r = 0; r < n; r++) {
    const rowOff = r * n;
    let prevR = g[rowOff], prevC = g[r], runR = 1, runC = 1, bitsR = prevR, bitsC = prevC;
    dark += prevR;
    for (let i = 1; i < n; i++) {
      const vr = g[rowOff + i], vc = g[i * n + r];
      dark += vr;
      if (vr === prevR) runR++; else { if (runR >= 5) score += runR - 2; runR = 1; prevR = vr; }
      if (vc === prevC) runC++; else { if (runC >= 5) score += runC - 2; runC = 1; prevC = vc; }
      bitsR = ((bitsR << 1) | vr) & 0x7ff;
      bitsC = ((bitsC << 1) | vc) & 0x7ff;
      if (i >= 10) {
        if (bitsR === 0x5d0 || bitsR === 0x05d) score += 40;
        if (bitsC === 0x5d0 || bitsC === 0x05d) score += 40;
      }
    }
    if (runR >= 5) score += runR - 2;
    if (runC >= 5) score += runC - 2;
  }
  for (let r = 0; r < n - 1; r++) {
    const o1 = r * n, o2 = o1 + n;
    for (let c = 0; c < n - 1; c++) {
      const v = g[o1 + c];
      if (v === g[o1 + c + 1] && v === g[o2 + c] && v === g[o2 + c + 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
}

function qrFlat(text: string): { grid: Uint8Array; size: number } {
  const bytes = TEXT_ENCODER.encode(text);
  let vi = VERSIONS.length - 1;
  for (let i = 0; i < VERSIONS.length; i++) if (VERSIONS[i].dataBytes >= bytes.length + 2) { vi = i; break; }
  const spec = VERSIONS[vi], len = Math.min(bytes.length, spec.dataBytes - 2), totalCw = spec.dataBytes + spec.ecBytes;
  CW_BUF[0] = 0x40 | (len >> 4);
  let prevLow = len & 0x0f;
  for (let i = 0; i < len; i++) { const b = bytes[i]; CW_BUF[i + 1] = (prevLow << 4) | (b >> 4); prevLow = b & 0x0f; }
  CW_BUF[len + 1] = prevLow << 4;
  for (let di = len + 2, p = 0; di < spec.dataBytes; di++, p++) CW_BUF[di] = p & 1 ? 0x11 : 0xec;

  const gen = rsGeneratorPoly(spec.ecBytes);
  RS_WORK.fill(0, 0, totalCw);
  RS_WORK.set(CW_BUF.subarray(0, spec.dataBytes));
  for (let i = 0; i < spec.dataBytes; i++) {
    const coef = RS_WORK[i];
    if (!coef) continue;
    const cLog = GF_LOG[coef];
    for (let j = 0; j <= spec.ecBytes; j++) if (gen[j]) RS_WORK[i + j] ^= GF_EXP[GF_LOG[gen[j]] + cLog];
  }
  CW_BUF.set(RS_WORK.subarray(spec.dataBytes, totalCw), spec.dataBytes);

  const tpl = getTemplate(vi), size = tpl.size, area = size * size, dataIdx = tpl.dataIdx, totalBits = totalCw * 8;
  MOD_BUF.set(tpl.mod);
  for (let b = 0; b < dataIdx.length; b++) MOD_BUF[dataIdx[b]] = b < totalBits ? (CW_BUF[b >> 3] >> (7 - (b & 7))) & 1 : 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const mArr = tpl.masks[mask];
    for (let i = 0; i < area; i++) CAND_BUF[i] = MOD_BUF[i] ^ mArr[i];
    writeFormat(CAND_BUF, size, mask);
    const sc = penaltyScore(CAND_BUF, size);
    if (sc < bestScore) { bestScore = sc; BEST_BUF.set(CAND_BUF.subarray(0, area)); }
  }
  return { grid: BEST_BUF, size };
}

export function qrMatrix(text: string): boolean[][] {
  const { grid, size } = qrFlat(text), out: boolean[][] = new Array(size);
  for (let r = 0; r < size; r++) {
    const row = new Array<boolean>(size), off = r * size;
    for (let c = 0; c < size; c++) row[c] = grid[off + c] === 1;
    out[r] = row;
  }
  return out;
}

export function qrSvg(text: string, size = 180): string {
  const px = Number.isFinite(size) && size > 0 ? Math.round(size) : 180;
  const { grid, size: n } = qrFlat(text), dim = n + 8, parts: string[] = [];
  for (let r = 0; r < n; r++) {
    const off = r * n;
    for (let c = 0; c < n; ) {
      if (!grid[off + c]) { c++; continue; }
      const start = c;
      while (c < n && grid[off + c]) c++;
      const w = c - start;
      parts.push(`M${start + 4},${r + 4}h${w}v1h-${w}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#ffffff"/><path d="${parts.join('')}" fill="#111111"/></svg>`;
}
