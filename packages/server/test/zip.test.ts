import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { unzip, firstSubtitleText } from '../src/zip.js';

/** Build a tiny ZIP in memory (stored and deflated entries) — no fixture files. */
function makeZip(files: Array<{ name: string; text: string; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const raw = Buffer.from(file.text, 'utf8');
    const data = file.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = file.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('zip: a stored subtitle is read back', () => {
  const zip = makeZip([{ name: 'movie.srt', text: '1\n00:00:01,000 --> 00:00:02,000\nHello\n' }]);
  const entries = unzip(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'movie.srt');
  assert.match(firstSubtitleText(zip) ?? '', /Hello/);
});

test('zip: a deflated subtitle is inflated', () => {
  const text = '1\n00:00:01,000 --> 00:00:02,000\nCompressed line\n';
  const zip = makeZip([{ name: 'sub.srt', text, deflate: true }]);
  assert.equal(firstSubtitleText(zip), text);
});

test('zip: .vtt wins over .srt, and other files are ignored', () => {
  const zip = makeZip([
    { name: 'readme.txt', text: 'not a subtitle' },
    { name: 'a.srt', text: 'SRT BODY' },
    { name: 'b.vtt', text: 'WEBVTT\n\nVTT BODY' }
  ]);
  assert.match(firstSubtitleText(zip) ?? '', /VTT BODY/);
});

test('zip: junk is rejected instead of crashing', () => {
  assert.throws(() => unzip(Buffer.from('this is not a zip at all, sorry')));
  assert.equal(firstSubtitleText(Buffer.from('plain text, no zip')), null);
});
