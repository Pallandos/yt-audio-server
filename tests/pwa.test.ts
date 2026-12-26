import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import type { AppContext } from '../src/context.js';
import {
  fetchArtwork,
  isAllowedArtworkUrl,
} from '../src/http/artwork.js';
import { createApp } from '../src/http/server.js';
import { SessionStore } from '../src/player/session.js';
import type { Track } from '../src/player/types.js';
import { testConfig } from './test-config.js';

function track(id: string, title = id): Track {
  return {
    videoId: id,
    title,
    artists: ['Artist'],
    album: 'Album',
    duration: 120,
    thumbnail: null,
  };
}

function createStaticApp() {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'idle' }),
      ready: async () => {
        throw new Error('not initialized in pwa test');
      },
    } as unknown as AppContext['youtube'],
    stream: {} as unknown as AppContext['stream'],
    ffmpegAvailable: async () => false,
  };
  return { app: createApp(ctx), config, session };
}

test('manifest, service worker, icons and web modules are served with PWA metadata', async () => {
  const { app, config, session } = createStaticApp();
  try {
    const manifestResponse = await app.request('/manifest.webmanifest');
    assert.equal(manifestResponse.status, 200);
    assert.match(
      manifestResponse.headers.get('content-type') ?? '',
      /application\/manifest\+json/,
    );
    assert.equal(manifestResponse.headers.get('cache-control'), 'no-cache');
    const manifest = (await manifestResponse.json()) as {
      name: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; purpose?: string }>;
    };
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.theme_color, '#0d1117');
    assert.equal(manifest.background_color, '#0d1117');
    assert.ok(manifest.icons.some((icon) => icon.sizes === '192x192'));
    assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512'));
    assert.ok(
      manifest.icons.some(
        (icon) => icon.sizes === '512x512' && icon.purpose === 'maskable',
      ),
    );

    const swResponse = await app.request('/sw.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(swResponse.status, 200);
    assert.match(
      swResponse.headers.get('content-type') ?? '',
      /text\/javascript/,
    );
    assert.equal(swResponse.headers.get('cache-control'), 'no-cache');
    assert.equal(swResponse.headers.get('service-worker-allowed'), '/');
    assert.equal(swResponse.headers.get('content-encoding'), 'gzip');
    const { gunzipSync } = await import('node:zlib');
    const swBody = gunzipSync(
      Buffer.from(await swResponse.arrayBuffer()),
    ).toString('utf8');
    assert.ok(!swBody.includes('__SW_VERSION__'));
    assert.ok(!swBody.includes('__APP_HASH__'));
    assert.ok(!swBody.includes('__STYLE_HASH__'));
    assert.match(swBody, /const CACHE_VERSION = '[A-Za-z0-9_-]+'/);
    const indexHtml = await (await app.request('/')).text();
    const appVersion = /src="\/app\.js\?v=([^"]+)"/.exec(indexHtml)?.[1];
    const styleVersion = /href="\/style\.css\?v=([^"]+)"/.exec(indexHtml)?.[1];
    assert.ok(appVersion, 'index should reference versioned app.js');
    assert.ok(styleVersion, 'index should reference versioned style.css');
    assert.ok(
      swBody.includes(`const APP_HASH = '${appVersion}'`),
      'worker should embed the app.js content hash',
    );
    assert.ok(
      swBody.includes(`const STYLE_HASH = '${styleVersion}'`),
      'worker should embed the style.css content hash',
    );
    assert.ok(swBody.includes('const VERSIONED_APP_URL = `/app.js?v=${APP_HASH}`;'));
    assert.ok(
      swBody.includes('const VERSIONED_STYLE_URL = `/style.css?v=${STYLE_HASH}`;'),
    );
    assert.match(swBody, /url\.pathname\.startsWith\('\/api\/'\)/);
    assert.ok(swBody.includes('request.headers.has(\'range\')'));
    assert.ok(swBody.includes('SKIP_WAITING'));
    const swEtag = swResponse.headers.get('etag');
    assert.ok(swEtag);
    const notModified = await app.request('/sw.js', {
      headers: { 'If-None-Match': swEtag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('cache-control'), 'no-cache');

    const icons: Array<[string, number]> = [
      ['/icons/icon-192.png', 192],
      ['/icons/icon-512.png', 512],
      ['/icons/icon-maskable-512.png', 512],
      ['/icons/apple-touch-icon.png', 180],
    ];
    for (const [path, size] of icons) {
      const response = await app.request(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type'), 'image/png');
      assert.equal(response.headers.get('cache-control'), 'no-cache');
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.deepEqual([...bytes.subarray(0, 4)], [137, 80, 78, 71]);
      assert.equal(bytes.readUInt32BE(16), size, `${path} width`);
      assert.equal(bytes.readUInt32BE(20), size, `${path} height`);
    }

    for (const modulePath of [
      '/player-core.js',
      '/player.js',
      '/loop-guard.js',
      '/media-session.js',
    ]) {
      const response = await app.request(modulePath);
      assert.equal(response.status, 200, modulePath);
      assert.match(
        response.headers.get('content-type') ?? '',
        /text\/javascript/,
      );
      assert.equal(response.headers.get('cache-control'), 'no-cache');
    }
  } finally {
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('state sync endpoint is idempotent and persists client-owned snapshots', async () => {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'idle' }),
      ready: async () => {
        throw new Error('not used');
      },
    } as unknown as AppContext['youtube'],
    stream: {} as unknown as AppContext['stream'],
    ffmpegAvailable: async () => false,
  };
  const app = createApp(ctx);
  try {
    const snapshot = {
      queue: [track('aaaaaaaaaaa', 'One'), track('bbbbbbbbbbb', 'Two')],
      currentIndex: 1,
      isPlaying: true,
      currentTime: 42.5,
    };
    let changes = 0;
    session.on('change', () => {
      changes += 1;
    });

    const first = await app.request('/api/state/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as {
      queue: Track[];
      currentIndex: number;
      isPlaying: boolean;
      currentTime: number;
      currentTrack: Track | null;
    };
    assert.deepEqual(
      firstBody.queue.map((item) => item.title),
      ['One', 'Two'],
    );
    assert.equal(firstBody.currentIndex, 1);
    assert.equal(firstBody.isPlaying, true);
    assert.equal(firstBody.currentTime, 42.5);
    assert.equal(firstBody.currentTrack?.title, 'Two');
    assert.equal(changes, 1);

    // Repeating the same snapshot is a no-op (no extra transition/SSE event).
    const repeated = await app.request('/api/state/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    assert.equal(repeated.status, 200);
    assert.equal(changes, 1);

    const bad = await app.request('/api/state/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queue: [{ videoId: 'bad', title: 'x' }],
        currentIndex: 0,
        isPlaying: false,
      }),
    });
    assert.equal(bad.status, 400);
    const badBody = (await bad.json()) as { error: { code: string } };
    assert.equal(badBody.error.code, 'BAD_STATE');

    const missingPlaying = await app.request('/api/state/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue: [], currentIndex: -1 }),
    });
    assert.equal(missingPlaying.status, 400);
    assert.equal(
      ((await missingPlaying.json()) as { error: { code: string } }).error.code,
      'BAD_STATE',
    );

    const badJson = await app.request('/api/state/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(
      ((await badJson.json()) as { error: { code: string } }).error.code,
      'BAD_JSON',
    );

    session.close();
    const reopened = new SessionStore(config.stateFile);
    const restored = reopened.getState();
    assert.deepEqual(
      restored.queue.map((item) => item.title),
      ['One', 'Two'],
    );
    assert.equal(restored.currentIndex, 1);
    // Playback always restores paused, position is preserved.
    assert.equal(restored.isPlaying, false);
    assert.equal(restored.currentTime, 42.5);
    reopened.close();
  } finally {
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('artwork proxy validates hosts and serves bounded images', async () => {
  assert.equal(
    isAllowedArtworkUrl(
      'https://lh3.googleusercontent.com/thumb=w544-h544-l90-rj',
    ),
    true,
  );
  assert.equal(isAllowedArtworkUrl('https://i.ytimg.com/vi/abc/hq.jpg'), true);
  assert.equal(isAllowedArtworkUrl('http://i.ytimg.com/vi/abc/hq.jpg'), false);
  assert.equal(isAllowedArtworkUrl('https://example.com/image.png'), false);
  assert.equal(isAllowedArtworkUrl('http://127.0.0.1/private'), false);
  assert.equal(isAllowedArtworkUrl('not a url'), false);

  const artworkUrl = 'https://lh3.googleusercontent.com/thumb=w544-h544-l90-rj';
  const imageBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const fakeFetch = (async () =>
    new Response(imageBytes, {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Content-Length': '7' },
    })) as typeof fetch;
  const fetched = await fetchArtwork(artworkUrl, { fetchImpl: fakeFetch });
  assert.equal(fetched.contentType, 'image/png');
  assert.deepEqual([...fetched.bytes], [...imageBytes]);

  const rejectCode = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
  let svgCancelled = false;
  await assert.rejects(
    fetchArtwork(artworkUrl, {
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<svg></svg>'));
            },
            cancel() {
              svgCancelled = true;
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          },
        )) as typeof fetch,
    }),
    rejectCode('ARTWORK_FAILED'),
  );
  assert.equal(svgCancelled, true, 'unsupported image type should cancel body');
  await assert.rejects(
    fetchArtwork(artworkUrl, {
      fetchImpl: (async () =>
        new Response('not an image', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })) as typeof fetch,
    }),
    rejectCode('ARTWORK_FAILED'),
  );
  let redirectMode: string | undefined;
  let redirectCancelled = false;
  await assert.rejects(
    fetchArtwork(artworkUrl, {
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        redirectMode = init?.redirect;
        return new Response(
          new ReadableStream({
            cancel() {
              redirectCancelled = true;
            },
          }),
          {
            status: 302,
            headers: { Location: 'https://example.com/other.png' },
          },
        );
      }) as typeof fetch,
    }),
    rejectCode('ARTWORK_FAILED'),
  );
  assert.equal(redirectMode, 'manual');
  assert.equal(redirectCancelled, true, 'non-OK response body should be cancelled');

  // Already-aborted signal after fetch response cancels body and reports 499.
  {
    const controller = new AbortController();
    controller.abort();
    let cancelled = false;
    await assert.rejects(
      fetchArtwork(artworkUrl, {
        signal: controller.signal,
        fetchImpl: (async () =>
          new Response(
            new ReadableStream({
              start(streamController) {
                streamController.enqueue(new Uint8Array([1, 2, 3]));
              },
              cancel() {
                cancelled = true;
              },
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            },
          )) as typeof fetch,
      }),
      rejectCode('ARTWORK_CANCELLED'),
    );
    assert.equal(cancelled, true);
  }

  // Aborting while the response body is streaming returns 499, not 502.
  {
    const controller = new AbortController();
    let secondReadStarted: (() => void) | undefined;
    const waitForSecondRead = new Promise<void>((resolve) => {
      secondReadStarted = resolve;
    });
    let cancelled = false;
    const promise = fetchArtwork(artworkUrl, {
      signal: controller.signal,
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(streamController) {
              streamController.enqueue(new Uint8Array([1, 2, 3]));
            },
            pull() {
              secondReadStarted?.();
              return new Promise<void>(() => undefined);
            },
            cancel() {
              cancelled = true;
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          },
        )) as typeof fetch,
    });
    await waitForSecondRead;
    controller.abort();
    await assert.rejects(promise, rejectCode('ARTWORK_CANCELLED'));
    assert.equal(cancelled, true);
  }
  await assert.rejects(
    fetchArtwork(artworkUrl, {
      fetchImpl: (async () =>
        new Response(new Uint8Array(1), {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(5 * 1024 * 1024 + 1),
          },
        })) as typeof fetch,
    }),
    rejectCode('ARTWORK_TOO_LARGE'),
  );
  await assert.rejects(
    fetchArtwork(artworkUrl, {
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          },
        )) as typeof fetch,
    }),
    rejectCode('ARTWORK_TOO_LARGE'),
  );

  const { app, config, session } = createStaticApp();
  const originalFetch = globalThis.fetch;
  try {
    const invalid = await app.request('/api/artwork?url=not-a-url');
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { error: { code: string } };
    assert.equal(invalidBody.error.code, 'BAD_ARTWORK_URL');

    const privateHost = await app.request(
      `/api/artwork?url=${encodeURIComponent('https://example.com/a.png')}`,
    );
    assert.equal(privateHost.status, 400);

    globalThis.fetch = fakeFetch;
    const proxied = await app.request(
      `/api/artwork?url=${encodeURIComponent('https://i.ytimg.com/vi/abcdefghijk/hq.jpg')}`,
    );
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get('content-type'), 'image/png');
    assert.equal(proxied.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(proxied.headers.get('x-content-type-options'), 'nosniff');
    assert.match(proxied.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.deepEqual(
      [...new Uint8Array(await proxied.arrayBuffer())],
      [...imageBytes],
    );
  } finally {
    globalThis.fetch = originalFetch;
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
