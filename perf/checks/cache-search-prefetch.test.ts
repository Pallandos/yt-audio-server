import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { attachNextTrackPrefetch } from '../../src/player/prefetch.js';
import { SessionStore } from '../../src/player/session.js';
import type { Track } from '../../src/player/types.js';
import { BoundedTtlCache } from '../../src/util/bounded-cache.js';
import {
  clearSearchContinuations,
  getTrackInfo,
  searchTracksPage,
} from '../../src/youtube/search.js';
import { testConfig } from '../../tests/test-config.js';
import { createStreamFixture, startUpstream, waitFor } from './helpers.js';

function track(id: string, title = id): Track {
  return {
    videoId: id,
    title,
    artists: ['Artist'],
    album: null,
    duration: 120,
    thumbnail: null,
  };
}

test('bounded cache enforces entry cap, recency and ttl', async () => {
  let now = 1_000;
  const cache = new BoundedTtlCache<string, number>({
    maxEntries: 2,
    ttlMs: 100,
    now: () => now,
  });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // refreshes recency so b is oldest
  cache.set('c', 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  now += 101;
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.size, 1); // only 'c' remains; expired 'a' was pruned on read
  cache.prune();
  assert.equal(cache.size, 0);
});

test('resolved stream cache is bounded and reuses recent entries', async () => {
  const fixture = createStreamFixture({
    sourceUrl: (_call, videoId) => `https://example.test/${videoId}`,
    format: { content_length: 100 },
    config: { streamCacheMaxEntries: 2, streamCacheTtlMs: 5000 },
  });
  try {
    for (let index = 0; index < 5; index += 1) {
      await fixture.stream.resolve(`video0000${index}`);
    }
    assert.equal(fixture.stream.stats().cacheEntries, 2);
    assert.equal(fixture.stream.stats().cacheMaxEntries, 2);
    const hitsBefore = fixture.stream.stats().resolveCacheHits;
    await fixture.stream.resolve('video00004');
    assert.equal(fixture.stream.stats().resolveCacheHits, hitsBefore + 1);
  } finally {
    fixture.close();
    rmSync(fixture.config.dataDir, { recursive: true, force: true });
  }
});

test('repeated searches share in-flight work, cache briefly and reuse metadata', async () => {
  clearSearchContinuations();
  let searchCalls = 0;
  let getInfoCalls = 0;
  const yt = {
    music: {
      async search(_query: string, opts: { type: string }) {
        searchCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (opts.type !== 'song') return { songs: { contents: [] } };
        return {
          songs: {
            contents: [
              {
                id: 'ccccccccccc',
                title: 'Cached Song',
                artists: [{ name: 'Artist' }],
                duration: { seconds: 90 },
              },
            ],
          },
          has_continuation: false,
        };
      },
      async getInfo() {
        getInfoCalls += 1;
        return {
          basic_info: {
            title: 'Fresh Title',
            author: 'Author',
            duration: 1,
          },
        };
      },
    },
  };

  const [first, second] = await Promise.all([
    searchTracksPage(yt as never, 'cached query', { cacheTtlMs: 30 }),
    searchTracksPage(yt as never, 'cached query', { cacheTtlMs: 30 }),
  ]);
  assert.equal(searchCalls, 1);
  assert.equal(first.results[0]?.title, 'Cached Song');
  assert.deepEqual(second.results, first.results);

  const immediate = await searchTracksPage(yt as never, 'cached query', {
    cacheTtlMs: 30,
  });
  assert.equal(searchCalls, 1);
  assert.equal(immediate.results[0]?.title, 'Cached Song');

  const metadata = await getTrackInfo(yt as never, 'ccccccccccc');
  assert.equal(metadata.title, 'Cached Song');
  assert.equal(getInfoCalls, 0, 'search metadata should be reused on queue insert');

  await new Promise((resolve) => setTimeout(resolve, 45));
  await searchTracksPage(yt as never, 'cached query', { cacheTtlMs: 30 });
  assert.equal(searchCalls, 2);

  // An aborted search waiter stops promptly without showing an error to others.
  const controller = new AbortController();
  const cancelledYt = {
    music: {
      async search() {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { songs: { contents: [] }, has_continuation: false };
      },
    },
  };
  const pending = searchTracksPage(cancelledYt as never, 'cancel me', {
    signal: controller.signal,
    cacheTtlMs: 0,
  });
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'REQUEST_ABORTED',
  );
  clearSearchContinuations();
});

test('next-track prefetch runs only while playing, once and cancels on change', async () => {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const calls: Array<{ videoId: string; signal?: AbortSignal }> = [];
  const stream = {
    prepare(videoId: string, signal?: AbortSignal) {
      calls.push({ videoId, signal });
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      });
    },
  };
  const handle = attachNextTrackPrefetch(session, stream);
  try {
    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.addTrack(track('bbbbbbbbbbb', 'Two'));
    session.addTrack(track('ccccccccccc', 'Three'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 0, 'no work before playback is active');

    session.select(0, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.videoId, 'bbbbbbbbbbb');
    assert.equal(calls[0]!.signal?.aborted, false);

    session.select(0, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1, 'unchanged next track is not prepared again');

    session.select(1, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.signal?.aborted, true);
    assert.equal(calls[1]!.videoId, 'ccccccccccc');

    session.setPlaying(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls[1]!.signal?.aborted, true);

    session.select(2, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 2, 'last track has nothing to prepare');
  } finally {
    handle.dispose();
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('next-track prepare resolves the URL without fetching audio bytes and cancels', async () => {
  let requestSeen = false;
  const upstream = await startUpstream((_req, res) => {
    requestSeen = true;
    res.writeHead(200, { 'Content-Type': 'audio/mp4' });
    res.end('should-not-be-fetched');
  });
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const fixture = createStreamFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: 10 },
  });
  const handle = attachNextTrackPrefetch(session, fixture.stream);
  try {
    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.addTrack(track('bbbbbbbbbbb', 'Two'));
    session.select(0, true);
    await waitFor(() => fixture.getInfoCalls() >= 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requestSeen, false, 'prefetch must not fetch audio bytes');
    assert.equal(fixture.stream.stats().cacheEntries, 1);
  } finally {
    handle.dispose();
    fixture.close();
    session.close();
    await upstream.close();
    rmSync(config.dataDir, { recursive: true, force: true });
    rmSync(fixture.config.dataDir, { recursive: true, force: true });
  }

  // Cancelling while metadata is in flight must not leave a cached entry.
  const slowConfig = testConfig();
  const slowSession = new SessionStore(slowConfig.stateFile);
  let releaseInfo!: () => void;
  const infoGate = new Promise<void>((resolve) => {
    releaseInfo = resolve;
  });
  const slowFixture = createStreamFixture({
    sourceUrl: () => 'https://example.test/track',
    format: { content_length: 10 },
    onGetInfo: () => infoGate,
  });
  const slowHandle = attachNextTrackPrefetch(slowSession, slowFixture.stream);
  try {
    slowSession.addTrack(track('aaaaaaaaaaa', 'One'));
    slowSession.addTrack(track('bbbbbbbbbbb', 'Two'));
    slowSession.select(0, true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    slowSession.setPlaying(false);
    releaseInfo();
    await waitFor(() => slowFixture.stream.stats().activeResolves === 0);
    assert.equal(slowFixture.stream.stats().cacheEntries, 0);
  } finally {
    slowHandle.dispose();
    slowFixture.close();
    slowSession.close();
    rmSync(slowConfig.dataDir, { recursive: true, force: true });
    rmSync(slowFixture.config.dataDir, { recursive: true, force: true });
  }
});
