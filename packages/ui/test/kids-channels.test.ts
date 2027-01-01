import test from 'node:test';
import assert from 'node:assert/strict';
import { collectKidsChannels, isKidsChannel } from '../src/screens/kids-channels';

const ch = (id: string, name: string, group = '') => ({ id, playlistId: 'pl1', name, url: `http://example.invalid/${id}.m3u8`, group });

test('Kids channels: scans every page without an item cap and finds late matches', async () => {
  // 5 chunks of 3 = 15 channels; only the last two are kid channels. No cap, no keyword query.
  const all = Array.from({ length: 15 }, (_, i) => (i < 13 ? ch(`n${i}`, `News ${i}`, 'News') : ch(`k${i}`, `Nick ${i}`, 'Kids')));
  const calls: Array<{ pid: string; offset: number; limit: number }> = [];
  const progress: number[] = [];
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    chunk: 3,
    isKids: isKidsChannel,
    fetchPage: async (pid, offset, limit) => {
      calls.push({ pid, offset, limit });
      return { channels: all.slice(offset, offset + limit), total: all.length };
    },
    onProgress: (soFar) => progress.push(soFar.length)
  });
  assert.deepEqual(res.channels.map((c) => c.id), ['k13', 'k14']);
  assert.equal(res.partial, false);
  assert.equal(res.failed, false);
  assert.deepEqual(calls.map((c) => c.offset), [0, 3, 6, 9, 12]);
  assert.ok(progress.length >= 1, 'progress is reported as chunks arrive');
});

test('Kids channels: adult-labelled channels are excluded even when their name looks like a kids channel', async () => {
  const all = [
    ch('1', 'Kids XXX', 'Adult'),
    ch('2', 'Disney Junior', 'Kids'),
    ch('3', 'Baby TV', '18+'),
    ch('4', 'Cartoon Network', 'Animation')
  ];
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    isKids: isKidsChannel,
    fetchPage: async (_pid, offset, limit) => ({ channels: all.slice(offset, offset + limit), total: all.length })
  });
  assert.deepEqual(res.channels.map((c) => c.id), ['2', '4']);
});

test('Kids channels: a repeated page (server ignoring offset) ends that playlist instead of looping', async () => {
  const chunk = [ch('1', 'Disney', 'Kids'), ch('2', 'Nick', 'Kids')];
  let calls = 0;
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    chunk: 2,
    isKids: isKidsChannel,
    fetchPage: async () => { calls += 1; return { channels: chunk, total: 100 }; }
  });
  assert.equal(calls, 2, 'first page plus one detection request, then stop');
  assert.deepEqual(res.channels.map((c) => c.id), ['1', '2']);
  assert.equal(res.partial, false);
});

test('Kids channels: a failed request is partial (not a fake end) and previously collected channels survive', async () => {
  let failSecond = true;
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    chunk: 2,
    isKids: isKidsChannel,
    fetchPage: async (_pid, offset) => {
      if (offset === 0) return { channels: [ch('1', 'Disney', 'Kids'), ch('2', 'News', 'News')], total: 4 };
      if (failSecond) { failSecond = false; return null; }
      return { channels: [ch('3', 'Cartoonito', 'Kids')], total: 4 };
    }
  });
  assert.equal(res.partial, true);
  assert.equal(res.failed, false, 'partial data exist, so not a total failure');
  assert.deepEqual(res.channels.map((c) => c.id), ['1']);

  // Retrying from scratch succeeds.
  const retry = await collectKidsChannels({
    playlistIds: ['pl1'],
    chunk: 2,
    isKids: isKidsChannel,
    fetchPage: async (_pid, offset) => {
      const all = [ch('1', 'Disney', 'Kids'), ch('2', 'News', 'News'), ch('3', 'Cartoonito', 'Kids'), ch('4', 'News 2', 'News')];
      return { channels: all.slice(offset, offset + 2), total: all.length };
    }
  });
  assert.deepEqual(retry.channels.map((c) => c.id), ['1', '3']);
  assert.equal(retry.partial, false);
});

test('Kids channels: first request failure reports failed=true and empty list', async () => {
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    isKids: isKidsChannel,
    fetchPage: async () => null
  });
  assert.equal(res.failed, true);
  assert.equal(res.partial, true);
  assert.deepEqual(res.channels, []);
});

test('Kids channels: multiple playlists are all scanned and deduped', async () => {
  const res = await collectKidsChannels({
    playlistIds: ['pl1', 'pl2'],
    chunk: 10,
    isKids: isKidsChannel,
    fetchPage: async (pid, offset) => {
      if (offset > 0) return { channels: [], total: 2 };
      return pid === 'pl1'
        ? { channels: [ch('1', 'Disney', 'Kids'), ch('2', 'Nick', 'Kids')], total: 2 }
        : { channels: [ch('2', 'Nick', 'Kids'), ch('3', 'Cartoonito', 'Kids')], total: 2 };
    }
  });
  assert.deepEqual(res.channels.map((c) => c.id), ['1', '2', '3']);
});

test('Kids channels: cancellation stops the scan without reporting partial', async () => {
  let cancelled = false;
  const res = await collectKidsChannels({
    playlistIds: ['pl1', 'pl2'],
    chunk: 1,
    isKids: isKidsChannel,
    isCancelled: () => cancelled,
    fetchPage: async () => { cancelled = true; return { channels: [ch('1', 'Disney', 'Kids')], total: 5 }; }
  });
  assert.equal(res.partial, false);
  assert.equal(res.failed, false);
});

test('Kids channels: a failed playlist does not hide matches in later playlists', async () => {
  const res = await collectKidsChannels({
    playlistIds: ['pl-fail', 'pl-ok'],
    chunk: 10,
    isKids: isKidsChannel,
    fetchPage: async (pid, offset) => {
      if (pid === 'pl-fail') return null;
      if (offset > 0) return { channels: [], total: 1 };
      return { channels: [ch('Disney', 'Disney Junior', 'Kids')], total: 1 };
    }
  });
  assert.equal(res.partial, true, 'the failed playlist marks the result partial');
  assert.equal(res.failed, false, 'later playlists delivered matches');
  assert.deepEqual(res.channels.map((c) => c.id), ['Disney']);
});

test('Kids channels: a rejected page promise is treated as a failed playlist, not a crash', async () => {
  const res = await collectKidsChannels({
    playlistIds: ['pl-throw', 'pl-ok'],
    chunk: 10,
    isKids: isKidsChannel,
    fetchPage: async (pid, offset) => {
      if (pid === 'pl-throw') throw new Error('network down');
      if (offset > 0) return { channels: [], total: 1 };
      return { channels: [ch('Nick', 'Nickelodeon', 'Kids')], total: 1 };
    }
  });
  assert.deepEqual(res.channels.map((c) => c.id), ['Nick']);
  assert.equal(res.partial, true);
});

test('Kids channels: a short chunk with a larger reported total keeps reading', async () => {
  const all = Array.from({ length: 6 }, (_, i) => ch(`c${i}`, i === 5 ? 'Cartoon Network' : `News ${i}`, i === 5 ? 'Kids' : 'News'));
  const offsets: number[] = [];
  const res = await collectKidsChannels({
    playlistIds: ['pl1'],
    chunk: 5,
    isKids: isKidsChannel,
    fetchPage: async (_pid, offset) => {
      offsets.push(offset);
      // First response returns only 2 rows although chunk is 5 and total is 6.
      if (offset === 0) return { channels: all.slice(0, 2), total: 6 };
      return { channels: all.slice(offset, offset + 2), total: 6 };
    }
  });
  assert.ok(offsets.includes(2), 'continues past the short chunk because total is larger');
  assert.deepEqual(res.channels.map((c) => c.id), ['c5']);
});
