import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { AppError } from '../src/errors.js';
import { scopedPlayer, type YouTubeService } from '../src/youtube/client.js';
import {
  mapYouTubeError,
  playabilityError,
} from '../src/youtube/errors.js';
import {
  clearSearchContinuations,
  getTrackInfo,
  mapSearchItem,
  searchTracks,
  searchTracksPage,
} from '../src/youtube/search.js';
import { StreamService } from '../src/youtube/stream.js';

import { testConfig } from './test-config.js';

test('mapSearchItem normalizes search result shapes', () => {
  assert.deepEqual(
    mapSearchItem({
      id: 'aaaaaaaaaaa',
      title: '  Song title  ',
      artists: [{ name: ' Artist A ' }, { name: '' }, { name: 'Artist B' }],
      album: { name: ' Album ' },
      duration: { text: '3:05' },
      thumbnails: [
        { url: 'https://img.test/small.jpg', width: 60 },
        { url: 'https://img.test/large.jpg', width: 544 },
      ],
    }),
    {
      videoId: 'aaaaaaaaaaa',
      title: 'Song title',
      artists: ['Artist A', 'Artist B'],
      album: 'Album',
      duration: 185,
      thumbnail: 'https://img.test/large.jpg',
    },
  );

  assert.deepEqual(
    mapSearchItem({
      id: 'bbbbbbbbbbb',
      title: 'Fallback author',
      author: { name: 'Channel' },
      duration: { seconds: 42.4 },
      thumbnail: { contents: [{ url: 'https://img.test/thumb.jpg' }] },
    }),
    {
      videoId: 'bbbbbbbbbbb',
      title: 'Fallback author',
      artists: ['Channel'],
      album: null,
      duration: 42,
      thumbnail: 'https://img.test/thumb.jpg',
    },
  );

  assert.equal(mapSearchItem({ id: 'bad', title: 'Nope' }), null);
  assert.equal(mapSearchItem({ id: 'aaaaaaaaaaa', title: '   ' }), null);
});

test('searchTracksPage supports song results, video fallback and continuation', async () => {
  clearSearchContinuations();
  const songItems = [
    { id: 'aaaaaaaaaaa', title: 'Song A', artists: [{ name: 'A' }] },
  ];
  const videoItems = [
    { id: 'bbbbbbbbbbb', title: 'Video B', author: { name: 'B' } },
  ];
  const nextItems = [
    { id: 'ccccccccccc', title: 'Song C', artists: [{ name: 'C' }] },
  ];
  let nextPageRequested = 0;

  const initial: Record<string, unknown> = {
    songs: { contents: songItems },
    has_continuation: true,
    async getContinuation() {
      nextPageRequested += 1;
      return {
        contents: { contents: nextItems },
        has_continuation: false,
      };
    },
  };
  const videoOnly = {
    songs: { contents: [] },
    videos: { contents: videoItems },
    has_continuation: false,
  };
  const calls: string[] = [];
  const yt = {
    music: {
      async search(query: string, opts: { type: string }) {
        calls.push(`${query}:${opts.type}`);
        if (query === 'other') return videoOnly;
        return opts.type === 'song' ? initial : videoOnly;
      },
    },
  };

  const first = await searchTracksPage(yt as never, 'query');
  assert.deepEqual(first.results.map((item) => item.title), ['Song A']);
  assert.ok(first.continuation);
  assert.equal(nextPageRequested, 0);

  const second = await searchTracksPage(yt as never, 'query', {
    continuation: first.continuation,
  });
  assert.deepEqual(second.results.map((item) => item.title), ['Song C']);
  assert.equal(second.continuation, undefined);
  assert.equal(nextPageRequested, 1);

  const fallback = await searchTracks(yt as never, 'other');
  assert.deepEqual(fallback.map((item) => item.title), ['Video B']);
  assert.deepEqual(calls, ['query:song', 'other:song', 'other:video']);

  await assert.rejects(
    () =>
      searchTracksPage(yt as never, 'query', {
        continuation: 'does-not-exist',
      }),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_CONTINUATION',
  );
  await assert.rejects(
    () => searchTracks(yt as never, ''),
    (error: unknown) => error instanceof AppError && error.code === 'BAD_QUERY',
  );

  clearSearchContinuations();
});

test('playability and upstream errors have clear failure modes', () => {
  assert.equal(playabilityError({ status: 'OK' }), null);
  assert.equal(playabilityError(undefined), null);

  const bot = playabilityError({
    status: 'LOGIN_REQUIRED',
    reason: 'Sign in to confirm you’re not a bot',
  });
  assert.equal(bot?.code, 'BOT_CHECK_REQUIRED');
  assert.equal(bot?.status, 422);

  const region = playabilityError({
    status: 'UNPLAYABLE',
    reason: 'The uploader has not made this video available in your country',
  });
  assert.equal(region?.code, 'REGION_RESTRICTED');

  const account = playabilityError({
    status: 'UNPLAYABLE',
    reason: 'This video is available to members only',
  });
  assert.equal(account?.code, 'ACCOUNT_RESTRICTED');

  const age = playabilityError({
    status: 'LOGIN_REQUIRED',
    reason: 'Sign in to confirm your age',
  });
  assert.equal(age?.code, 'AGE_RESTRICTED');

  const generic = playabilityError({ status: 'ERROR', reason: 'Boom' });
  assert.equal(generic?.code, 'TRACK_NOT_PLAYABLE');

  // Word boundaries avoid matching "age" inside unrelated words.
  const messageReason = playabilityError({
    status: 'UNPLAYABLE',
    reason: 'Message page unavailable',
  });
  assert.equal(messageReason?.code, 'TRACK_NOT_PLAYABLE');

  const expiredPlayable = playabilityError({
    status: 'UNPLAYABLE',
    reason: 'Cookies expired',
  });
  assert.equal(expiredPlayable?.code, 'AUTH_REQUIRED');

  const expired = mapYouTubeError(
    new Error('Request failed: cookie expired'),
    'YT_INFO_FAILED',
    'Could not fetch track info',
  );
  assert.equal(expired.code, 'YT_AUTH_EXPIRED');
  const mappedBot = mapYouTubeError(
    new Error('Sign in to confirm you are not a bot'),
    'YT_SEARCH_FAILED',
    'Search failed',
  );
  assert.equal(mappedBot.code, 'YT_BOT_CHECK');
  const ageError = mapYouTubeError(
    new Error('This is an age restricted track'),
    'YT_INFO_FAILED',
    'Could not fetch track info',
  );
  assert.equal(ageError.code, 'YT_AGE_RESTRICTED');
  const accountError = mapYouTubeError(
    new Error('Available to members only'),
    'YT_INFO_FAILED',
    'Could not fetch track info',
  );
  assert.equal(accountError.code, 'YT_ACCOUNT_RESTRICTED');
  const genericError = mapYouTubeError(
    new Error('network down'),
    'YT_INFO_FAILED',
    'Could not fetch track info',
  );
  assert.equal(genericError.code, 'YT_INFO_FAILED');
  assert.match(genericError.message, /network down/);
});

test('getTrackInfo validates ids and maps failures', async () => {
  await assert.rejects(
    () => getTrackInfo({} as never, 'bad'),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_VIDEO_ID',
  );
  const yt = {
    music: {
      async getInfo() {
        return {
          basic_info: {
            title: 'Title',
            author: 'Author',
            duration: 61.2,
            thumbnail: [{ url: 'https://a.test/small.jpg', width: 60 }, { url: 'https://a.test/big.jpg', width: 500 }],
          },
        };
      },
    },
  };
  const track = await getTrackInfo(yt as never, 'aaaaaaaaaaa');
  assert.equal(track.title, 'Title');
  assert.deepEqual(track.artists, ['Author']);
  assert.equal(track.duration, 61);
  assert.equal(track.thumbnail, 'https://a.test/big.jpg');
});

test('scopedPlayer does not mutate the shared player token', () => {
  class FakePlayer {
    po_token = 'session-token';
    data = 'data';
    async decipher() {
      return this.po_token;
    }
  }
  const shared = new FakePlayer();
  const scoped = scopedPlayer(shared as never, 'video-token') as unknown as FakePlayer;
  assert.notEqual(scoped, shared);
  assert.equal(shared.po_token, 'session-token');
  assert.equal(scoped.po_token, 'video-token');
  assert.equal(scoped.data, 'data');
});

test('StreamService resolve reports decipher failures and playability', async () => {
  const config = testConfig();
  try {
    const info = {
      playability_status: { status: 'OK' },
      streaming_data: {
        formats: [],
        adaptive_formats: [
          {
            itag: 140,
            mime_type: 'audio/mp4',
            has_audio: true,
            has_video: false,
            bitrate: 128000,
            is_original: true,
            content_length: 1000,
            async decipher() {
              throw new Error('decipher exploded');
            },
          },
        ],
      },
    };
    const yt = {
      music: { async getInfo() { return info; } },
      session: {
        player: { po_token: 'session' },
        context: { client: { userAgent: 'UA' } },
      },
    };
    const youtube = {
      ready: async () => ({ yt }),
      playerToken: async () => 'tok',
    } as unknown as YouTubeService;
    const stream = new StreamService(youtube, config);
    await assert.rejects(
      () => stream.resolve('aaaaaaaaaaa'),
      (error: unknown) =>
        error instanceof AppError && error.code === 'DECIPHER_FAILED',
    );

    const blockedYt = {
      music: {
        async getInfo() {
          return {
            playability_status: {
              status: 'LOGIN_REQUIRED',
              reason: 'Sign in to confirm you are not a bot',
            },
          };
        },
      },
      session: { context: { client: {} } },
    };
    const blocked = new StreamService(
      { ready: async () => ({ yt: blockedYt }), playerToken: async () => undefined } as unknown as YouTubeService,
      config,
    );
    await assert.rejects(
      () => blocked.resolve('bbbbbbbbbbb'),
      (error: unknown) =>
        error instanceof AppError && error.code === 'BOT_CHECK_REQUIRED',
    );
    stream.close();
    blocked.close();
  } finally {
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('StreamService deduplicates concurrent resolves and scopes player tokens', async () => {
  const config = testConfig();
  try {
    let getInfoCalls = 0;
    const seenTokens: unknown[] = [];
    const makeInfo = (videoId: string) => ({
      playability_status: { status: 'OK' },
      streaming_data: {
        formats: [],
        adaptive_formats: [
          {
            itag: 140,
            mime_type: 'audio/mp4',
            has_audio: true,
            has_video: false,
            bitrate: 128000,
            is_original: true,
            content_length: 100,
            async decipher(player: { po_token?: string }) {
              seenTokens.push(player.po_token);
              await new Promise((resolve) => setTimeout(resolve, 5));
              return `https://example.test/${videoId}`;
            },
          },
        ],
      },
    });
    const sharedPlayer = { po_token: 'session-token' };
    const yt = {
      music: {
        async getInfo(videoId: string) {
          getInfoCalls += 1;
          return makeInfo(videoId);
        },
      },
      session: {
        player: sharedPlayer,
        context: { client: { userAgent: 'UA' } },
      },
    };
    const youtube = {
      ready: async () => ({ yt }),
      playerToken: async (videoId: string) => `token-${videoId}`,
    } as unknown as YouTubeService;
    const stream = new StreamService(youtube, config);

    const [a, b, c] = await Promise.all([
      stream.resolve('aaaaaaaaaaa'),
      stream.resolve('aaaaaaaaaaa'),
      stream.resolve('bbbbbbbbbbb'),
    ]);
    assert.equal(getInfoCalls, 2);
    assert.equal(a.sourceUrl, 'https://example.test/aaaaaaaaaaa');
    assert.equal(b.sourceUrl, a.sourceUrl);
    assert.equal(c.sourceUrl, 'https://example.test/bbbbbbbbbbb');
    assert.deepEqual(seenTokens.sort(), ['token-aaaaaaaaaaa', 'token-bbbbbbbbbbb']);
    assert.equal(sharedPlayer.po_token, 'session-token');
    stream.close();
  } finally {
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
