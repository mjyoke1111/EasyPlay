import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warpOff } from '../src/util.js';

/**
 * A per-site rule lets one site skip WARP. The proxy asks this for every host, so a
 * wrong answer either leaks traffic that should be proxied or breaks a site that
 * blocks the proxy's addresses.
 */
test('warp: a host with no rule keeps WARP', () => {
  assert.equal(warpOff('example.com', {}), false);
  assert.equal(warpOff('example.com', undefined), false);
});

test('warp: only an explicit false turns it off for that host', () => {
  assert.equal(warpOff('example.com', { 'example.com': { warp: false } }), true);
  assert.equal(warpOff('example.com', { 'example.com': { adblock: false } }), false);
  assert.equal(warpOff('example.com', { 'example.com': { warp: true } }), false);
});

test('warp: the host is matched case-insensitively and without spaces', () => {
  assert.equal(warpOff('EXAMPLE.com', { 'example.com': { warp: false } }), true);
  assert.equal(warpOff('  example.com  ', { 'example.com': { warp: false } }), true);
  assert.equal(warpOff('', { 'example.com': { warp: false } }), false);
});
