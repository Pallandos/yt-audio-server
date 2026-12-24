import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Window } from 'happy-dom';

function wait(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await wait(5);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

test('web search tabs, collection detail, add-all and playlist pagination work', async () => {
  const window = new Window({ url: 'http://localhost/' });
  const html = readFileSync(
    new URL('../src/web/index.html', import.meta.url),
    'utf8',
  ).replace(/<script[^>]*src="\/app\.js"[^>]*><\/script>/, '');
  window.document.write(html);

  const track = (id: string, title: string) => ({
    videoId: id,
    title,
    artists: ['Daft Punk'],
    album: 'Discovery',
    duration: 200,
    thumbnail: 'https://img.test/thumb.jpg',
  });
  interface MockState {
    queue: Array<ReturnType<typeof track>>;
    currentIndex: number;
    isPlaying: boolean;
    updatedAt: string;
    currentTrack: ReturnType<typeof track> | null;
  }
  const baseState: MockState = {
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    updatedAt: new Date().toISOString(),
    currentTrack: null,
  };
  const album = {
    type: 'album',
    id: 'MPREb_7ltM34kr0mH',
    title: 'Discovery',
    artists: ['Daft Punk'],
    year: '2001',
    trackCount: 2,
    thumbnail: 'https://img.test/album.jpg',
  };
  const playlist = {
    type: 'playlist',
    id: 'PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w',
    title: 'Daft Punk mix',
    author: 'Brandon G',
    trackCount: 2,
    thumbnail: 'https://img.test/playlist.jpg',
  };
  const artist = {
    type: 'artist',
    id: 'UCRr1xG_2WIDs18a6cIiCxeA',
    title: 'Daft Punk',
    subtitle: '72.4M monthly audience',
    thumbnail: 'https://img.test/artist.jpg',
  };
  const albumTracks = [
    track('FGBhQbmPwH8', 'One More Time'),
    track('L93-7vRfxNs', 'Aerodynamic'),
  ];
  const playlistTracks = [track('ccccccccccc', 'Playlist Track 1')];
  const playlistMoreTracks = [track('ddddddddddd', 'Playlist Track 2')];
  const searchCalls: string[] = [];
  const collectionCalls: Array<Record<string, unknown>> = [];
  let currentState: MockState = baseState;

  class FakeEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    addEventListener() {}
    close() {}
  }
  (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

  (window as unknown as { fetch: unknown }).fetch = async (
    input: string | { toString(): string },
    init?: { method?: string; body?: string },
  ) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname;
    const query = url.searchParams;
    let body: unknown;
    if (path === '/api/health') {
      body = {
        ok: true,
        youtube: { state: 'ready', cookieConfigured: false, poTokenConfigured: true },
        ffmpeg: true,
        authEnabled: false,
      };
    } else if (path === '/api/state') {
      body = currentState;
    } else if (path === '/api/search') {
      searchCalls.push(url.pathname + url.search);
      const type = query.get('type');
      if (type === 'album') {
        body = { results: [album], continuation: 'album-token' };
      } else if (type === 'playlist') {
        body = { results: [playlist] };
      } else if (type === 'artist') {
        body = { results: [artist] };
      } else {
        body = {
          results: [track('aaaaaaaaaaa', 'Song A'), track('bbbbbbbbbbb', 'Song B')],
        };
      }
    } else if (path === '/api/albums/MPREb_7ltM34kr0mH') {
      body = { album, tracks: albumTracks };
    } else if (path === '/api/playlists/PL5A-FXHBxgj3Gfluaje-MuhXC5iBsZF5w') {
      if (query.get('continuation') === 'playlist-token') {
        body = { playlist, tracks: playlistMoreTracks };
      } else {
        body = {
          playlist,
          tracks: playlistTracks,
          continuation: 'playlist-token',
        };
      }
    } else if (path === '/api/artists/UCRr1xG_2WIDs18a6cIiCxeA') {
      body = {
        artist,
        description: 'French electronic duo',
        tracks: [track('aaaaaaaaaaa', 'Instant Crush')],
        albums: [album],
      };
    } else if (path === '/api/queue/collection') {
      const parsed = JSON.parse(init?.body || '{}') as Record<string, unknown>;
      collectionCalls.push(parsed);
      const added = parsed.type === 'album' ? albumTracks : playlistTracks;
      currentState = {
        queue: added,
        currentIndex: parsed.playNow ? 0 : -1,
        isPlaying: Boolean(parsed.playNow),
        updatedAt: new Date().toISOString(),
        currentTrack: added[0] ?? null,
      };
      body = {
        ...currentState,
        addedCount: added.length,
        truncated: false,
      };
    } else {
      body = { error: { code: 'NOT_FOUND', message: 'not found' } };
      return {
        ok: false,
        status: 404,
        text: async () => JSON.stringify(body),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };

  const audio = window.document.getElementById('audio') as unknown as {
    load: () => void;
    play: () => Promise<void>;
    pause: () => void;
  };
  audio.load = () => undefined;
  audio.play = async () => undefined;
  audio.pause = () => undefined;
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => undefined;

  window.eval(readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8'));
  try {
    await wait(20);
    const document = window.document;
    const searchForm = document.getElementById('searchForm') as unknown as HTMLElement;
    const searchInput = document.getElementById('searchInput') as unknown as HTMLInputElement;
    const searchTabs = document.getElementById('searchTabs') as unknown as HTMLElement;
    const searchResults = document.getElementById('searchResults') as unknown as HTMLElement;
    const searchDetail = document.getElementById('searchDetail') as unknown as HTMLElement;
    const searchStatus = document.getElementById('searchStatus') as unknown as HTMLElement;

    searchInput.value = 'daft punk';
    searchForm.dispatchEvent(
      new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event,
    );
    await waitFor(
      () => searchResults.querySelectorAll('.result').length === 2,
      'song results',
    );
    assert.ok(searchCalls.includes('/api/search?q=daft+punk&type=song'));
    assert.match(searchStatus.textContent || '', /2 results/);

    // Albums tab searches the same query and shows an entity row.
    (searchTabs.querySelector('[data-search-type="album"]') as unknown as HTMLElement).click();
    await waitFor(
      () => searchResults.querySelectorAll('.entity-result').length === 1,
      'album result',
    );
    assert.ok(searchCalls.includes('/api/search?q=daft+punk&type=album'));
    assert.equal(
      searchResults.querySelector('.result-title')?.textContent,
      'Discovery',
    );

    // Opening the album shows detail with Add/Play all and track rows.
    const openAlbum = searchResults.querySelector(
      '.entity-result .btn',
    ) as unknown as HTMLElement;
    openAlbum.click();
    await waitFor(
      () => !searchDetail.hidden && searchDetail.querySelectorAll('.detail-list .result').length === 2,
      'album detail',
    );
    assert.equal(searchResults.hidden, true);
    assert.match(searchDetail.textContent || '', /Discovery/);
    assert.match(searchDetail.textContent || '', /Add all/);
    assert.match(searchDetail.textContent || '', /Play all/);

    // Play all posts once and updates the status.
    const playAll = searchDetail.querySelector(
      '[data-collection-action="play"]',
    ) as unknown as HTMLElement;
    playAll.click();
    await waitFor(
      () => (searchDetail.querySelector('.detail-status')?.textContent || '').includes('Added 2 tracks'),
      'add collection response',
    );
    assert.deepEqual(collectionCalls, [
      {
        type: 'album',
        id: album.id,
        playNow: true,
      },
    ]);

    // Back restores the original album result row without refetching.
    const back = searchDetail.querySelector('.detail-head .btn') as unknown as HTMLElement;
    back.click();
    assert.equal(searchDetail.hidden, true);
    assert.equal(searchResults.hidden, false);
    assert.ok(searchResults.contains(openAlbum));
    assert.equal(
      searchCalls.filter((url) => url.includes('type=album')).length,
      1,
    );

    // Playlists open, then paginate via their continuation token.
    (searchTabs.querySelector('[data-search-type="playlist"]') as unknown as HTMLElement).click();
    await waitFor(
      () => searchResults.querySelectorAll('.entity-result').length === 1,
      'playlist result',
    );
    (
      searchResults.querySelector('.entity-result .btn') as unknown as HTMLElement
    ).click();
    await waitFor(
      () =>
        !searchDetail.hidden &&
        searchDetail.querySelectorAll('.detail-list .result').length === 1,
      'playlist detail',
    );
    const loadMore = searchDetail.querySelector(
      '[data-load-more-tracks]',
    ) as unknown as HTMLElement;
    loadMore.click();
    await waitFor(
      () => searchDetail.querySelectorAll('.detail-list .result').length === 2,
      'playlist next page',
    );
    assert.equal(searchDetail.querySelector('[data-load-more-tracks]'), null);
    assert.match(searchDetail.textContent || '', /Playlist Track 2/);

    // Artists show top songs and album cards; album navigation keeps a back stack.
    (searchTabs.querySelector('[data-search-type="artist"]') as unknown as HTMLElement).click();
    await waitFor(
      () => searchResults.querySelectorAll('.entity-result').length === 1,
      'artist result',
    );
    (
      searchResults.querySelector('.entity-result .btn') as unknown as HTMLElement
    ).click();
    await waitFor(
      () => !searchDetail.hidden && searchDetail.querySelectorAll('.detail-list .result').length === 1,
      'artist detail',
    );
    assert.match(searchDetail.textContent || '', /French electronic duo/);
    assert.match(searchDetail.textContent || '', /Add top songs/);
    assert.equal(searchDetail.querySelectorAll('.album-card').length, 1);

    const albumCard = searchDetail.querySelector('.album-card') as unknown as HTMLElement;
    albumCard.click();
    await waitFor(
      () => searchDetail.querySelectorAll('.detail-list .result').length === 2,
      'artist album detail',
    );
    assert.match(searchDetail.textContent || '', /Play all/);
    const backFromAlbum = searchDetail.querySelector('.detail-head .btn') as unknown as HTMLElement;
    backFromAlbum.click();
    assert.equal(
      searchDetail.querySelectorAll('.album-card').length,
      1,
      'back from artist album returns to the artist detail',
    );
  } finally {
    window.close();
  }
});
