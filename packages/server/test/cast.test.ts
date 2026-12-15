import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteLoopbackCastUrl } from '../src/cast.js';

test('rewriteLoopbackCastUrl replaces loopback proxy hosts with the LAN IP and keeps the port/query', () => {
  const out = rewriteLoopbackCastUrl('http://127.0.0.1:8099/api/proxy?url=https%3A%2F%2Fcdn.example%2Fa.m3u8&pin=1234', '192.168.1.50');
  assert.equal(out, 'http://192.168.1.50:8099/api/proxy?url=https%3A%2F%2Fcdn.example%2Fa.m3u8&pin=1234');
  assert.equal(
    rewriteLoopbackCastUrl('http://localhost:8099/api/proxy?url=x', '10.0.0.7'),
    'http://10.0.0.7:8099/api/proxy?url=x'
  );
  // Public URLs are untouched; no LAN IP leaves the loopback URL as-is.
  assert.equal(rewriteLoopbackCastUrl('https://cdn.example/a.m3u8', '192.168.1.50'), 'https://cdn.example/a.m3u8');
  assert.equal(rewriteLoopbackCastUrl('http://127.0.0.1:8099/api/proxy?url=x', ''), 'http://127.0.0.1:8099/api/proxy?url=x');
});
