import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as dns from 'node:dns';
import pino from 'pino';
import { MockAgent } from 'undici';
import { APP_VERSION } from '@easyplay/core';
import { UpdateService } from '../src/update.js';

function getHeader(headers: unknown, name: string): string | undefined {
  const target = name.toLowerCase();
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === target) {
        return String(headers[i + 1]);
      }
    }
    return undefined;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === target) {
        return Array.isArray(v) ? String(v[0]) : v !== undefined ? String(v) : undefined;
      }
    }
  }
  return undefined;
}

async function withMockedUpdateEnv(
  fn: (ctx: { agent: MockAgent; svc: UpdateService; advance: (ms: number) => void }) => Promise<void>
): Promise<void> {
  const origLookup = dns.promises.lookup;
  const origNow = Date.now;
  let fakeNow = 10_000_000;
  Date.now = () => fakeNow;
  (dns.promises as { lookup: unknown }).lookup = async () => [{ address: '140.82.121.4', family: 4 }];

  const agent = new MockAgent();
  agent.disableNetConnect();
  const svc = new UpdateService(agent, pino({ level: 'silent' }));

  try {
    await fn({
      agent,
      svc,
      advance: (ms: number) => {
        fakeNow += ms;
      }
    });
  } finally {
    Date.now = origNow;
    (dns.promises as { lookup: unknown }).lookup = origLookup;
    await agent.close();
  }
}

test('UpdateService sends If-None-Match and honors HTTP 304 while refreshing checkedAt', async () => {
  await withMockedUpdateEnv(async ({ agent, svc, advance }) => {
    const apiPool = agent.get('https://api.github.com');
    const seenIfNoneMatch: Array<string | undefined> = [];

    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply((opts) => {
        seenIfNoneMatch.push(getHeader(opts.headers, 'if-none-match'));
        return {
          statusCode: 200,
          data: JSON.stringify({
            tag_name: 'v9.9.9',
            html_url: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9'
          }),
          responseOptions: {
            headers: {
              etag: '"etag-1"',
              'content-type': 'application/json'
            }
          }
        };
      });

    const first = await svc.check();
    assert.equal(seenIfNoneMatch[0], undefined);
    assert.equal(first.current, APP_VERSION);
    assert.equal(first.available, true);
    assert.equal(first.latest, '9.9.9');
    assert.equal(first.url, 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9');
    assert.equal(typeof first.checkedAt, 'string');

    // Ensure wall-clock checkedAt ISO timestamp advances and TTL passes CACHE_OK_MS (30m)
    await new Promise((resolve) => setTimeout(resolve, 15));
    advance(31 * 60_000);

    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply((opts) => {
        seenIfNoneMatch.push(getHeader(opts.headers, 'if-none-match'));
        return {
          statusCode: 304,
          data: '',
          responseOptions: {
            headers: {
              etag: '"etag-2"'
            }
          }
        };
      });

    const second = await svc.check();
    assert.equal(seenIfNoneMatch[1], '"etag-1"');
    assert.equal(second.available, true);
    assert.equal(second.latest, '9.9.9');
    assert.equal(second.url, first.url);
    assert.equal(second.error, undefined);
    assert.notEqual(second.checkedAt, first.checkedAt);
    assert.ok(Date.parse(second.checkedAt!) > Date.parse(first.checkedAt!));

    // Subsequent forced check sends updated ETag from the 304 response
    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply((opts) => {
        seenIfNoneMatch.push(getHeader(opts.headers, 'if-none-match'));
        return { statusCode: 304, data: '' };
      });

    const third = await svc.check(true);
    assert.equal(seenIfNoneMatch[2], '"etag-2"');
    assert.equal(third.latest, '9.9.9');
    assert.equal(third.error, undefined);
  });
});

test('UpdateService recovers after CACHE_ERR_MS (60s) instead of locking out for 1 hour', async () => {
  await withMockedUpdateEnv(async ({ agent, svc, advance }) => {
    const apiPool = agent.get('https://api.github.com');
    const webPool = agent.get('https://github.com');
    let apiCalls = 0;
    let pageCalls = 0;

    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(() => {
        apiCalls += 1;
        return { statusCode: 503, data: 'unavailable' };
      });
    webPool
      .intercept({ path: '/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(() => {
        pageCalls += 1;
        return { statusCode: 503, data: 'unavailable' };
      });

    const first = await svc.check();
    assert.equal(apiCalls, 1);
    assert.equal(pageCalls, 1);
    assert.equal(first.available, false);
    assert.match(first.error ?? '', /Can't reach GitHub/i);

    // Within CACHE_ERR_MS (60s): cached error is returned without hitting network
    advance(30_000);
    const cachedErr = await svc.check();
    assert.equal(apiCalls, 1);
    assert.equal(pageCalls, 1);
    assert.equal(cachedErr.available, false);
    assert.equal(cachedErr.error, first.error);

    // Past CACHE_ERR_MS (61s total, well under 1 hour): retries and recovers cleanly
    advance(31_000);
    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(() => {
        apiCalls += 1;
        return {
          statusCode: 200,
          data: JSON.stringify({
            tag_name: 'v9.9.8',
            html_url: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.8'
          }),
          responseOptions: { headers: { 'content-type': 'application/json' } }
        };
      });

    const recovered = await svc.check();
    assert.equal(apiCalls, 2);
    assert.equal(recovered.available, true);
    assert.equal(recovered.latest, '9.9.8');
    assert.equal(recovered.error, undefined);

    // Recovered OK result uses CACHE_OK_MS (30m)
    advance(120_000);
    const cachedOk = await svc.check();
    assert.equal(apiCalls, 2);
    assert.equal(cachedOk.latest, '9.9.8');
  });
});

test('UpdateService falls back to GitHub releases redirect and HTML when api.github.com returns HTTP 403 rate limit', async () => {
  // Sub-case A: releases/latest redirects to /releases/tag/v9.9.9
  await withMockedUpdateEnv(async ({ agent, svc }) => {
    const apiPool = agent.get('https://api.github.com');
    const webPool = agent.get('https://github.com');

    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(403, 'API rate limit exceeded');
    webPool
      .intercept({ path: '/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(302, '', {
        headers: { location: 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9' }
      });
    webPool
      .intercept({ path: '/mjyoke1111/EasyPlay/releases/tag/v9.9.9', method: 'GET' })
      .reply(200, '');

    const res = await svc.check();
    assert.equal(res.current, APP_VERSION);
    assert.equal(res.available, true);
    assert.equal(res.latest, '9.9.9');
    assert.equal(res.url, 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.9.9');
    assert.equal(res.error, undefined);
  });

  // Sub-case B: releases/latest returns 200 HTML containing /releases/tag/v9.8.7
  await withMockedUpdateEnv(async ({ agent, svc }) => {
    const apiPool = agent.get('https://api.github.com');
    const webPool = agent.get('https://github.com');

    apiPool
      .intercept({ path: '/repos/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(403, 'API rate limit exceeded');
    webPool
      .intercept({ path: '/mjyoke1111/EasyPlay/releases/latest', method: 'GET' })
      .reply(200, '<html><body><a href="/mjyoke1111/EasyPlay/releases/tag/v9.8.7">Release</a></body></html>');

    const res = await svc.check();
    assert.equal(res.current, APP_VERSION);
    assert.equal(res.available, true);
    assert.equal(res.latest, '9.8.7');
    assert.equal(res.url, 'https://github.com/mjyoke1111/EasyPlay/releases/tag/v9.8.7');
    assert.equal(res.error, undefined);
  });
});
