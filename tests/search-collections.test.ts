import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { AppError } from '../src/errors.js';
import type { AppContext } from '../src/context.js';
import { createApp } from '../src/http/server.js';
import { SessionStore } from '../src/player/session.js';
import type { Track } from '../src/player/types.js';
import {
  clearCollectionCaches,
  getAlbumDetails,
  getArtistDetails,
  getPlaylistDetails,
  resolveCollectionTracks,
} from '../src/youtube/collections.js';
import {
  mapAlbumSearchItem,
  mapArtistSearchItem,
  mapPlaylistSearchItem,
  mapSearchEntity,
} from '../src/youtube/mapping.js';
import {
  clearSearchContinuations,
  searchEntitiesPage,
} from '../src/youtube/search.js';

import { testConfig } from './test-config.js';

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

function rawTrack(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    artists: [{ name: 'Daft Punk' }],
    duration: { seconds: 180 },
    ...extra,
  };
}

function albumSearchItem(id = 'MPREb_7ltM34kr0mH') {
  return {
    id,
    title: 'Discovery',
    item_type: 'album',
    author: { name: 'Daft Punk' },
    year: '2001',
    subtitle: 'Album • Daft Punk • 2001',
    thumbnail: {
      contents: [
        { url: 'https://img.test/small.jpg', width: 120 },
        { url: 'https://img.test/large.jpg', width: 544 },
      ],
    },
  };
}

function playlistSearchItem(id = 'VLPL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w') {
  return {
    id,
    title: 'Daft Punk Greatest Hits',
    item_type: 'playlist',
    author: { name: 'Brandon G' },
    subtitle: 'Christian Isbej • 1K views',
    thumbnails: [
      { url: 'https://img.test/p-small.jpg', width: 60 },
      { url: 'https://img.test/p-large.jpg', width: 576 },
    ],
  };
}

function artistSearchItem(id = 'UCRr1xG_2WIDs18a6cIiCxeA') {
  return {
    id,
    name: 'Daft Punk',
    item_type: 'artist',
    subtitle: 'Artist • 72.4M monthly audience',
    thumbnail: { contents: [{ url: 'https://img.test/artist.jpg', width: 120 }] },
  };
}

test('search entity mappers normalize albums, playlists and artists', () => {
  assert.deepEqual(mapAlbumSearchItem(albumSearchItem()), {
    type: 'album',
    id: 'MPREb_7ltM34kr0mH',
    title: 'Discovery',
    artists: ['Daft Punk'],
    year: '2001',
    trackCount: null,
    thumbnail: 'https://img.test/large.jpg',
  });
  assert.deepEqual(mapPlaylistSearchItem(playlistSearchItem()), {
    type: 'playlist',
    id: 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
    title: 'Daft Punk Greatest Hits',
    author: 'Brandon G',
    trackCount: null,
    thumbnail: 'https://img.test/p-large.jpg',
  });
  assert.deepEqual(mapArtistSearchItem(artistSearchItem()), {
    type: 'artist',
    id: 'UCRr1xG_2WIDs18a6cIiCxeA',
    title: 'Daft Punk',
    subtitle: '72.4M monthly audience',
    thumbnail: 'https://img.test/artist.jpg',
  });

  // MusicTwoRowItem-style items use a thumbnail array and Text-like title.
  assert.deepEqual(
    mapAlbumSearchItem(
      {
        id: 'MPREb_OgeEnoHTsCm',
        title: { text: 'Random Access Memories (Drumless Edition)' },
        subtitle: { text: 'Single • 2023' },
        thumbnail: [
          { url: 'https://img.test/row-small.jpg', width: 120 },
          { url: 'https://img.test/row-large.jpg', width: 544 },
        ],
      },
      { artists: ['Daft Punk'] },
    ),
    {
      type: 'album',
      id: 'MPREb_OgeEnoHTsCm',
      title: 'Random Access Memories (Drumless Edition)',
      artists: ['Daft Punk'],
      year: '2023',
      trackCount: null,
      thumbnail: 'https://img.test/row-large.jpg',
    },
  );

  assert.equal(mapSearchEntity({ id: 'bad', title: 'No' }, 'album'), null);
  assert.equal(mapSearchEntity({ id: 'MPREb_1234', title: '   ' }, 'album'), null);
  assert.equal(mapPlaylistSearchItem({ id: 'bad' }), null);
  assert.equal(mapArtistSearchItem({ id: 'UCbad' }), null);
});

test('entity search caches by type and rejects mismatched continuations', async () => {
  clearSearchContinuations();
  const calls: string[] = [];
  const albumContinuationItems = [
    { ...albumSearchItem('MPREb_nextalbum1'), title: 'Next Album' },
  ];
  const yt = {
    music: {
      async search(_query: string, opts: { type: string }) {
        calls.push(opts.type);
        if (opts.type === 'album') {
          return {
            albums: { contents: [albumSearchItem()] },
            has_continuation: true,
            async getContinuation() {
              return {
                contents: { contents: albumContinuationItems },
                has_continuation: false,
              };
            },
          };
        }
        if (opts.type === 'playlist') {
          return { playlists: { contents: [playlistSearchItem()] }, has_continuation: false };
        }
        return { artists: { contents: [artistSearchItem()] }, has_continuation: false };
      },
    },
  };

  const [first, second] = await Promise.all([
    searchEntitiesPage(yt as never, 'daft punk', { type: 'album', cacheTtlMs: 30 }),
    searchEntitiesPage(yt as never, 'daft punk', { type: 'album', cacheTtlMs: 30 }),
  ]);
  assert.deepEqual(calls, ['album']);
  assert.deepEqual(first, second);
  assert.equal(first.results[0]?.type, 'album');
  assert.ok(first.continuation);

  const cached = await searchEntitiesPage(yt as never, 'daft punk', {
    type: 'album',
    cacheTtlMs: 30,
  });
  assert.equal(calls.length, 1);
  assert.equal(cached.results[0]?.id, 'MPREb_7ltM34kr0mH');

  const playlist = await searchEntitiesPage(yt as never, 'daft punk', {
    type: 'playlist',
    cacheTtlMs: 30,
  });
  assert.equal(playlist.results[0]?.type, 'playlist');
  assert.deepEqual(calls, ['album', 'playlist']);

  const next = await searchEntitiesPage(yt as never, 'daft punk', {
    type: 'album',
    continuation: first.continuation,
  });
  assert.equal(next.results[0]?.title, 'Next Album');
  assert.equal(next.continuation, undefined);

  await assert.rejects(
    () =>
      searchEntitiesPage(yt as never, 'daft punk', {
        type: 'playlist',
        continuation: first.continuation,
      }),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_CONTINUATION',
  );

  await assert.rejects(
    () => searchEntitiesPage(yt as never, 'daft punk', { type: 'song' as never }),
    (error: unknown) => error instanceof AppError && error.code === 'BAD_QUERY',
  );
  clearSearchContinuations();
});

test('collection details fetch metadata, tracks, caching and playlist pagination', async () => {
  clearCollectionCaches();
  const albumPage = {
    header: {
      title: { text: 'Discovery' },
      subtitle: { text: 'Album • 2001' },
      strapline_text_one: { text: 'Daft Punk' },
      second_subtitle: { text: '2 songs • 6 minutes' },
      thumbnail: { contents: [{ url: 'https://img.test/album.jpg', width: 544 }] },
    },
    contents: [
      { id: 'FGBhQbmPwH8', title: 'One More Time', duration: { seconds: 321 } },
      { id: 'L93-7vRfxNs', title: 'Aerodynamic', duration: { text: '3:33' } },
    ],
  };
  const playlistNextPage = {
    contents: [
      rawTrack('ccccccccccc', 'Track C'),
      { type: 'ContinuationItem' },
    ],
    has_continuation: false,
  };
  const playlistPage = {
    header: {
      title: { text: 'Mix' },
      subtitle: { text: 'Playlist • 2026' },
      second_subtitle: { text: '3 tracks • 9 minutes' },
      thumbnail: { contents: [{ url: 'https://img.test/pl.jpg', width: 544 }] },
    },
    contents: [
      rawTrack('aaaaaaaaaaa', 'Track A'),
      rawTrack('bbbbbbbbbbb', 'Track B'),
      { type: 'ContinuationItem' },
    ],
    has_continuation: true,
    async getContinuation() {
      return playlistNextPage;
    },
  };
  let albumCalls = 0;
  let playlistCalls = 0;
  const artistPage = {
    header: {
      title: { text: 'Daft Punk' },
      description: { text: 'Electronic duo' },
      thumbnail: { contents: [{ url: 'https://img.test/artist-wide.jpg', width: 1080 }] },
    },
    sections: [
      {
        type: 'MusicShelf',
        title: { text: 'Top songs' },
        contents: [rawTrack('aaaaaaaaaaa', 'Instant Crush')],
      },
      {
        type: 'MusicCarouselShelf',
        contents: [
          {
            id: 'MPREb_OgeEnoHTsCm',
            title: { text: 'Random Access Memories (Drumless Edition)' },
            subtitle: { text: '2023' },
            item_type: 'album',
            thumbnail: [{ url: 'https://img.test/artist-album.jpg', width: 544 }],
          },
          {
            id: 'MPREb_OgeEnoHTsCm',
            title: { text: 'Duplicate album' },
            subtitle: { text: '2023' },
            item_type: 'album',
          },
          {
            id: 'MPREb_ACdoDdB5hLk',
            title: { text: 'Veridis Quo' },
            subtitle: { text: 'Single • 2024' },
            item_type: 'album',
          },
        ],
      },
    ],
    async getAllSongs() {
      return {
        contents: [
          rawTrack('aaaaaaaaaaa', 'Instant Crush', { artists: undefined }),
          rawTrack('bbbbbbbbbbb', 'Get Lucky'),
        ],
      };
    },
  };
  const yt = {
    music: {
      async getAlbum(id: string) {
        assert.equal(id, 'MPREb_7ltM34kr0mH');
        albumCalls += 1;
        return albumPage;
      },
      async getPlaylist(id: string) {
        assert.equal(id, 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w');
        playlistCalls += 1;
        return playlistPage;
      },
      async getArtist(id: string) {
        assert.equal(id, 'UCRr1xG_2WIDs18a6cIiCxeA');
        return artistPage;
      },
    },
  };

  const album = await getAlbumDetails(yt as never, 'MPREb_7ltM34kr0mH');
  assert.deepEqual(album.album, {
    type: 'album',
    id: 'MPREb_7ltM34kr0mH',
    title: 'Discovery',
    artists: ['Daft Punk'],
    year: '2001',
    trackCount: 2,
    thumbnail: 'https://img.test/album.jpg',
  });
  assert.deepEqual(
    album.tracks.map((item) => [item.videoId, item.artists, item.album, item.duration]),
    [
      ['FGBhQbmPwH8', ['Daft Punk'], 'Discovery', 321],
      ['L93-7vRfxNs', ['Daft Punk'], 'Discovery', 213],
    ],
  );
  album.tracks[0]!.title = 'Mutated by caller';
  const albumAgain = await getAlbumDetails(yt as never, 'MPREb_7ltM34kr0mH');
  assert.equal(albumCalls, 1);
  assert.equal(albumAgain.tracks[0]?.title, 'One More Time');

  const playlist = await getPlaylistDetails(
    yt as never,
    'VLPL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
  );
  assert.equal(playlist.playlist.id, 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w');
  assert.equal(playlist.playlist.title, 'Mix');
  assert.equal(playlist.playlist.trackCount, 3);
  assert.deepEqual(playlist.tracks.map((item) => item.title), ['Track A', 'Track B']);
  assert.ok(playlist.continuation);
  assert.equal(playlistCalls, 1);

  const playlistNext = await getPlaylistDetails(
    yt as never,
    'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
    { continuation: playlist.continuation },
  );
  assert.equal(playlistNext.playlist.title, 'Mix');
  assert.deepEqual(playlistNext.tracks.map((item) => item.title), ['Track C']);
  assert.equal(playlistNext.continuation, undefined);

  await assert.rejects(
    () =>
      getPlaylistDetails(yt as never, 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w', {
        continuation: 'not-a-token',
      }),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_CONTINUATION',
  );

  const artist = await getArtistDetails(yt as never, 'UCRr1xG_2WIDs18a6cIiCxeA');
  assert.equal(artist.artist.title, 'Daft Punk');
  assert.equal(artist.description, 'Electronic duo');
  assert.deepEqual(
    artist.tracks.map((item) => [item.title, item.artists]),
    [
      ['Instant Crush', ['Daft Punk']],
      ['Get Lucky', ['Daft Punk']],
    ],
  );
  assert.deepEqual(
    artist.albums.map((item) => [item.id, item.title, item.artists, item.year]),
    [
      [
        'MPREb_OgeEnoHTsCm',
        'Random Access Memories (Drumless Edition)',
        ['Daft Punk'],
        '2023',
      ],
      ['MPREb_ACdoDdB5hLk', 'Veridis Quo', ['Daft Punk'], '2024'],
    ],
  );

  await assert.rejects(
    () => getAlbumDetails(yt as never, 'bad'),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_COLLECTION_ID',
  );
  await assert.rejects(
    () => getPlaylistDetails(yt as never, 'short'),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_COLLECTION_ID',
  );
  await assert.rejects(
    () => getArtistDetails(yt as never, 'UCbad'),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_COLLECTION_ID',
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () =>
      getAlbumDetails(yt as never, 'MPREb_7ltM34kr0mH', {
        signal: aborted.signal,
      }),
    (error: unknown) =>
      error instanceof AppError && error.code === 'REQUEST_ABORTED',
  );
  clearCollectionCaches();
});

test('resolveCollectionTracks expands playlists across pages and caps output', async () => {
  clearCollectionCaches();
  const pages = [
    {
      contents: [rawTrack('aaaaaaaaaaa', 'A'), rawTrack('bbbbbbbbbbb', 'B')],
      has_continuation: true,
      async getContinuation() {
        return pages[1];
      },
    },
    {
      contents: [rawTrack('ccccccccccc', 'C'), rawTrack('ddddddddddd', 'D')],
      has_continuation: false,
    },
  ];
  let playlistCalls = 0;
  const yt = {
    music: {
      async getPlaylist() {
        playlistCalls += 1;
        return pages[0];
      },
    },
  };
  const all = await resolveCollectionTracks(
    yt as never,
    'playlist',
    'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
  );
  assert.deepEqual(all.tracks.map((item) => item.title), ['A', 'B', 'C', 'D']);
  assert.equal(all.truncated, false);
  assert.equal(playlistCalls, 1);

  const capped = await resolveCollectionTracks(
    yt as never,
    'playlist',
    'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
    { maxTracks: 3 },
  );
  assert.deepEqual(capped.tracks.map((item) => item.title), ['A', 'B', 'C']);
  assert.equal(capped.truncated, true);

  await assert.rejects(
    () => resolveCollectionTracks(yt as never, 'album', 'bad'),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BAD_COLLECTION_ID',
  );
  clearCollectionCaches();
});

test('addTracks appends atomically, supports playNow and persists', () => {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  try {
    session.addTrack(track('aaaaaaaaaaa', 'Existing'));
    const state = session.addTracks(
      [track('bbbbbbbbbbb', 'New 1'), track('ccccccccccc', 'New 2')],
      { playNow: true },
    );
    assert.deepEqual(
      state.queue.map((item) => item.title),
      ['Existing', 'New 1', 'New 2'],
    );
    assert.equal(state.currentIndex, 1);
    assert.equal(state.isPlaying, true);

    // One state change event per addTracks call.
    let changes = 0;
    const listener = () => {
      changes += 1;
    };
    session.on('change', listener);
    session.addTracks([track('ddddddddddd', 'New 3')]);
    session.off('change', listener);
    assert.equal(changes, 1);
    assert.equal(session.getState().currentIndex, 1);

    assert.throws(
      () => session.addTracks([track('bbbbbbbbbbb', 'Valid'), { ...track('bad'), videoId: 'bad' }]),
      RangeError,
    );
    assert.equal(session.getState().queue.length, 4);
    session.close();

    const reopened = new SessionStore(config.stateFile);
    assert.deepEqual(
      reopened.getState().queue.map((item) => item.title),
      ['Existing', 'New 1', 'New 2', 'New 3'],
    );
    reopened.close();
  } finally {
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('HTTP API supports typed search, collection details and add-all queueing', async () => {
  clearSearchContinuations();
  clearCollectionCaches();
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const albumPage = {
    header: {
      title: { text: 'Discovery' },
      subtitle: { text: 'Album • 2001' },
      strapline_text_one: { text: 'Daft Punk' },
      second_subtitle: { text: '2 songs • 6 minutes' },
      thumbnail: { contents: [{ url: 'https://img.test/album.jpg', width: 544 }] },
    },
    contents: [
      { id: 'FGHhQbmPwH8', title: 'One More Time', duration: { seconds: 321 } },
      { id: 'L93-7vRfxNs', title: 'Aerodynamic', duration: { text: '3:33' } },
    ],
  };
  let playlistPage: Record<string, unknown> | null = null;
  const yt = {
    music: {
      async search(_query: string, opts: { type: string }) {
        if (opts.type === 'song') {
          return { songs: { contents: [rawTrack('aaaaaaaaaaa', 'Song A')] } };
        }
        if (opts.type === 'album') {
          return { albums: { contents: [albumSearchItem()] } };
        }
        if (opts.type === 'playlist') {
          return { playlists: { contents: [playlistSearchItem()] } };
        }
        return { artists: { contents: [artistSearchItem()] } };
      },
      async getAlbum() {
        return albumPage;
      },
      async getPlaylist() {
        return (
          playlistPage ?? {
            contents: [],
            has_continuation: false,
          }
        );
      },
    },
  };
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'ready' }),
      ready: async () => ({ yt }),
    } as unknown as AppContext['youtube'],
    stream: {} as unknown as AppContext['stream'],
    ffmpegAvailable: async () => true,
  };
  const app = createApp(ctx);

  try {
    const defaultSearch = await app.request('/api/search?q=daft');
    assert.equal(defaultSearch.status, 200);
    const defaultBody = (await defaultSearch.json()) as {
      results: Array<{ videoId: string }>;
    };
    assert.equal(defaultBody.results[0]?.videoId, 'aaaaaaaaaaa');

    const albumSearch = await app.request('/api/search?q=daft&type=album');
    assert.equal(albumSearch.status, 200);
    const albumSearchBody = (await albumSearch.json()) as {
      results: Array<{ type: string; id: string }>;
    };
    assert.deepEqual(albumSearchBody.results[0], {
      type: 'album',
      id: 'MPREb_7ltM34kr0mH',
      title: 'Discovery',
      artists: ['Daft Punk'],
      year: '2001',
      trackCount: null,
      thumbnail: 'https://img.test/large.jpg',
    });

    const badType = await app.request('/api/search?q=daft&type=podcast');
    assert.equal(badType.status, 400);
    assert.equal(
      ((await badType.json()) as { error: { code: string } }).error.code,
      'BAD_QUERY',
    );

    const playlistSearch = await app.request('/api/search?q=daft&type=playlist');
    assert.equal(playlistSearch.status, 200);
    const playlistSearchBody = (await playlistSearch.json()) as {
      results: Array<{ type: string; id: string }>;
    };
    assert.equal(playlistSearchBody.results[0]?.type, 'playlist');

    const artistSearch = await app.request('/api/search?q=daft&type=artist');
    const artistSearchBody = (await artistSearch.json()) as {
      results: Array<{ type: string; subtitle: string }>;
    };
    assert.equal(artistSearchBody.results[0]?.type, 'artist');
    assert.equal(artistSearchBody.results[0]?.subtitle, '72.4M monthly audience');

    const albumDetail = await app.request('/api/albums/MPREb_7ltM34kr0mH');
    assert.equal(albumDetail.status, 200);
    const albumBody = (await albumDetail.json()) as {
      album: { title: string };
      tracks: Array<{ title: string }>;
    };
    assert.equal(albumBody.album.title, 'Discovery');
    assert.deepEqual(
      albumBody.tracks.map((item) => item.title),
      ['One More Time', 'Aerodynamic'],
    );

    const resolvedCollection = await app.request('/api/collections/tracks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'album', id: 'MPREb_7ltM34kr0mH' }),
    });
    assert.equal(resolvedCollection.status, 200);
    const resolvedBody = (await resolvedCollection.json()) as {
      tracks: Array<{ title: string }>;
      truncated: boolean;
    };
    assert.deepEqual(
      resolvedBody.tracks.map((item) => item.title),
      ['One More Time', 'Aerodynamic'],
    );
    assert.equal(resolvedBody.truncated, false);
    // Resolving a collection for the client-owned queue does not mutate the
    // server session snapshot by itself.
    assert.equal(session.getState().queue.length, 0);

    const badAlbumId = await app.request('/api/albums/nope');
    assert.equal(badAlbumId.status, 400);
    assert.equal(
      ((await badAlbumId.json()) as { error: { code: string } }).error.code,
      'BAD_COLLECTION_ID',
    );

    const badPlaylistContinuation = await app.request(
      '/api/playlists/PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w?continuation=nope',
    );
    assert.equal(badPlaylistContinuation.status, 400);
    assert.equal(
      ((await badPlaylistContinuation.json()) as { error: { code: string } }).error.code,
      'BAD_CONTINUATION',
    );

    playlistPage = {
      header: {
        title: { text: 'Empty mix' },
        second_subtitle: { text: '0 tracks' },
      },
      contents: [],
      has_continuation: false,
    };
    const emptyCollection = await app.request('/api/queue/collection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'playlist',
        id: 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
      }),
    });
    assert.equal(emptyCollection.status, 422);
    assert.equal(
      ((await emptyCollection.json()) as { error: { code: string } }).error.code,
      'EMPTY_COLLECTION',
    );

    const addCollection = await app.request('/api/queue/collection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'album',
        id: 'MPREb_7ltM34kr0mH',
        playNow: true,
      }),
    });
    assert.equal(addCollection.status, 200);
    const addBody = (await addCollection.json()) as {
      queue: Array<{ title: string }>;
      currentIndex: number;
      currentTrack: { title: string };
      isPlaying: boolean;
      addedCount: number;
      truncated: boolean;
    };
    assert.deepEqual(
      addBody.queue.map((item) => item.title),
      ['One More Time', 'Aerodynamic'],
    );
    assert.equal(addBody.currentIndex, 0);
    assert.equal(addBody.currentTrack.title, 'One More Time');
    assert.equal(addBody.isPlaying, true);
    assert.equal(addBody.addedCount, 2);
    assert.equal(addBody.truncated, false);

    const badBody = await app.request('/api/queue/collection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'album' }),
    });
    assert.equal(badBody.status, 400);
    assert.equal(
      ((await badBody.json()) as { error: { code: string } }).error.code,
      'BAD_COLLECTION',
    );
  } finally {
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
    clearSearchContinuations();
    clearCollectionCaches();
  }
});
