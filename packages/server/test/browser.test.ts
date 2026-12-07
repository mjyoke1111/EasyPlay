import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchOptions } from '../src/engine/browser.js';

/**
 * The site browser is launched by the server; these options decide whether it goes
 * through WARP, and a wrong shape here is only visible at runtime — hence the test.
 */
test('browser: no proxy means a direct launch', () => {
  const opts = launchOptions();
  assert.equal(opts.proxy, undefined);
  assert.equal(opts.headless, true);
  assert.ok(Array.isArray(opts.args));
  assert.ok((opts.args as string[]).includes('--no-sandbox'));
});

test('browser: WARP is passed as a SOCKS5 proxy for the whole browser', () => {
  const opts = launchOptions('socks5://127.0.0.1:40000');
  assert.deepEqual(opts.proxy, { server: 'socks5://127.0.0.1:40000' });
  // the proxy must not replace the rest of the launch options
  assert.equal(opts.userAgent && String(opts.userAgent).includes('Mozilla'), true);
});

test('browser: default launch does not cap renderer or JS heap unless EASYPLAY_LOW_PROC=1 and enforces TLS by default', () => {
  const prevLow = process.env.EASYPLAY_LOW_PROC;
  const prevTls = process.env.EASYPLAY_INSECURE_TLS;
  try {
    delete process.env.EASYPLAY_LOW_PROC;
    delete process.env.EASYPLAY_INSECURE_TLS;
    const normalOpts = launchOptions();
    const normalArgs = normalOpts.args as string[];
    assert.equal(normalArgs.includes('--renderer-process-limit=1'), false);
    assert.equal(normalArgs.includes('--js-flags=--max-old-space-size=256'), false);
    assert.equal(normalArgs.includes('--disable-gpu'), false);
    assert.equal(normalOpts.ignoreHTTPSErrors, false);

    process.env.EASYPLAY_LOW_PROC = '1';
    const lowArgs = launchOptions().args as string[];
    assert.equal(lowArgs.includes('--renderer-process-limit=1'), true);

    process.env.EASYPLAY_INSECURE_TLS = '1';
    assert.equal(launchOptions().ignoreHTTPSErrors, true);
  } finally {
    if (prevLow === undefined) delete process.env.EASYPLAY_LOW_PROC; else process.env.EASYPLAY_LOW_PROC = prevLow;
    if (prevTls === undefined) delete process.env.EASYPLAY_INSECURE_TLS; else process.env.EASYPLAY_INSECURE_TLS = prevTls;
  }
});
