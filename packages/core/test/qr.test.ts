import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qrMatrix, qrSvg } from '../src/qr.js';

test('qrMatrix produces valid ISO/IEC 18004 sizes, finder patterns, timing strips, and dark module', () => {
  // V1 (21x21, capacity 17 bytes)
  const v1 = qrMatrix('http://10.0.0.2:8');
  assert.equal(v1.length, 21);
  // Top-left 7x7 finder outer ring + 3x3 inner box
  assert.equal(v1[0][0], true);
  assert.equal(v1[6][6], true);
  assert.equal(v1[1][1], false);
  assert.equal(v1[3][3], true);
  // Separator white border around top-left finder
  assert.equal(v1[7][0], false);
  assert.equal(v1[0][7], false);
  // Dark module at (4*1 + 9, 8) = (13, 8)
  assert.equal(v1[13][8], true);

  // V2+ for longer pairing URL with PIN
  const v2 = qrMatrix('http://192.168.100.123:8085/?pin=4829');
  assert.ok(v2.length >= 25 && v2.length <= 37);
  // Timing pattern at row 6 alternating col 8..size-9
  assert.equal(v2[6][8], true);
  assert.equal(v2[6][9], false);
  assert.equal(v2[6][10], true);
});

test('qrSvg emits crisp crispEdges SVG with viewBox and dark path', () => {
  const svg = qrSvg('http://192.168.1.10:8085', 164);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('width="164"'));
  assert.ok(svg.includes('viewBox="0 0 33 33"'));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.endsWith('</svg>'));
});

test('qrMatrix writes MSB-first ISO/IEC 18004 Table C.1 format words on both copies', () => {
  // ISO/IEC 18004 Table C.1 format information words for EC Level L (01), masks 0..7
  const ISO_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
  const samples = [
    'http://10.0.0.2:8',
    'http://192.168.1.10:8085',
    'http://192.168.100.123:8085/?pin=4829',
    'https://easyplay.local:8085/pair?token=abcdef0123456789'
  ];
  for (const text of samples) {
    const m = qrMatrix(text);
    const n = m.length;
    const copy1Coords: Array<[number, number]> = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ];
    const copy2Coords: Array<[number, number]> = [
      [n - 1, 8], [n - 2, 8], [n - 3, 8], [n - 4, 8], [n - 5, 8], [n - 6, 8], [n - 7, 8],
      [8, n - 8], [8, n - 7], [8, n - 6], [8, n - 5], [8, n - 4], [8, n - 3], [8, n - 2], [8, n - 1]
    ];
    let c1 = 0;
    let c2 = 0;
    for (const [r, c] of copy1Coords) c1 = (c1 << 1) | (m[r][c] ? 1 : 0);
    for (const [r, c] of copy2Coords) c2 = (c2 << 1) | (m[r][c] ? 1 : 0);
    assert.equal(c1, c2, `Copy 1 and Copy 2 format bits disagree for "${text}"`);
    assert.ok(
      ISO_L.includes(c1),
      `Format word 0x${c1.toString(16)} for "${text}" is not a valid ISO/IEC 18004 Level-L format word`
    );
  }
});

test('qrSvg sanitizes non-finite or non-positive sizes to default 180', () => {
  for (const bad of [0, -20, Number.NaN, Number.POSITIVE_INFINITY]) {
    const svg = qrSvg('http://10.0.0.2:8', bad);
    assert.ok(svg.includes('width="180" height="180"'), `expected fallback size 180 for ${bad}`);
  }
});
