import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Window } from 'happy-dom';

import { loadWebApp } from './web-dom-helpers.js';

function wait(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await wait(5);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

test('pagehide keepalive supersedes in-flight syncs and bypasses retry timers', async () => {
  const window = new Window({ url: 'http://localhost/' });
  const html = readFileSync(
    new URL('../src/web/index.html', import.meta.url),
    'utf8',
  ).replace(/<script[^>]*src="\/app\.js"[^>]*><\/script>/, '');
  window.document.write(html);

  const track = {
    videoId: 'aaaaaaaaaaa',
    title: 'One More Time',
    artists: ['Daft Punk'],
    album: 'Discovery',
    duration: 120,
    thumbnail: null,
  };
  const currentState = {
    queue: [track],
    currentIndex: 0,
    isPlaying: false,
    currentTime: 10,
    updatedAt: '2026-01-01T00:00:00.000Z',
    currentTrack: track,
  };
  const syncCalls: Array<{
    body: {
      queue: Array<{ title: string }>;
      currentIndex: number;
      isPlaying: boolean;
      currentTime: number;
    };
    keepalive: boolean;
    signal?: AbortSignal;
  }> = [];
  const syncDeferreds: Array<{
    resolve: (response: {
      ok: boolean;
      status: number;
      text: () => Promise<string>;
    }) => void;
    reject: (error: unknown) => void;
  }> = [];

  class FakeEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    addEventListener() {}
    close() {}
  }
  (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  (window as unknown as { fetch: unknown }).fetch = (
    input: string | { toString(): string },
    init?: {
      method?: string;
      body?: string;
      keepalive?: boolean;
      signal?: AbortSignal;
    },
  ) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/health') {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            youtube: {
              state: 'ready',
              cookieConfigured: false,
              poTokenConfigured: true,
            },
            ffmpeg: true,
            authEnabled: false,
          }),
      });
    }
    if (url.pathname === '/api/state') {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(currentState),
      });
    }
    if (url.pathname === '/api/state/sync' && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}') as {
        queue: Array<{ title: string }>;
        currentIndex: number;
        isPlaying: boolean;
        currentTime: number;
      };
      syncCalls.push({
        body,
        keepalive: Boolean(init.keepalive),
        signal: init.signal,
      });
      return new Promise((resolve, reject) => {
        syncDeferreds.push({ resolve, reject });
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: async () => '{}',
    });
  };

  const audio = window.document.getElementById('audio') as unknown as {
    play: () => Promise<void>;
    pause: () => void;
    load: () => void;
    currentTime: number;
    dispatchEvent: (event: never) => boolean;
  };
  audio.load = () => undefined;
  audio.play = async () => undefined;
  audio.pause = () => undefined;
  const nextAudio = window.document.getElementById('nextAudio') as unknown as {
    play: () => Promise<void>;
    pause: () => void;
    load: () => void;
    currentTime: number;
  };
  nextAudio.load = () => undefined;
  nextAudio.play = async () => undefined;
  nextAudio.pause = () => undefined;
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => undefined;
  (window as unknown as { matchMedia: unknown }).matchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });

  const successResponse = (updatedAt: string) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ...currentState,
        updatedAt,
      }),
  });

  const restoreGlobals = await loadWebApp(window);
  try {
    await waitFor(
      () =>
        window.document.getElementById('miniTitle')?.textContent ===
        'One More Time',
      'cold-start state',
    );
    const miniToggle = window.document.getElementById('miniToggle') as unknown as HTMLButtonElement;

    // A foreground return with no local change must not mark state dirty or sync.
    window.dispatchEvent(new window.Event('pageshow') as never);
    await wait(40);
    assert.equal(syncCalls.length, 0);

    // Local play + position queues the first normal sync; keep it in flight.
    audio.currentTime = 20;
    audio.dispatchEvent(new window.Event('timeupdate') as never);
    miniToggle.click();
    await waitFor(() => syncCalls.length === 1, 'first background sync');
    assert.equal(syncCalls[0]?.keepalive, false);
    assert.equal(syncCalls[0]?.body.currentTime, 20);
    const firstSignal = syncCalls[0]?.signal;
    assert.ok(firstSignal);
    assert.equal(firstSignal.aborted, false);

    // While that request is in flight, pagehide must supersede it immediately
    // with a keepalive carrying the current position.
    audio.currentTime = 55;
    audio.dispatchEvent(new window.Event('timeupdate') as never);
    window.dispatchEvent(new window.Event('pagehide') as never);
    await waitFor(() => syncCalls.length === 2, 'pagehide keepalive sync');
    assert.equal(firstSignal.aborted, true);
    assert.equal(syncCalls[1]?.keepalive, true);
    assert.equal(syncCalls[1]?.body.currentTime, 55);
    assert.equal(syncCalls[1]?.body.isPlaying, true);

    syncDeferreds[1]!.resolve(successResponse('2026-01-02T00:00:00.000Z'));
    await wait(20);
    // A late completion of the superseded request is ignored.
    syncDeferreds[0]!.resolve(successResponse('2026-01-02T00:00:01.000Z'));
    await wait(30);
    assert.equal(syncCalls.length, 2);

    // Now make a sync fail while in flight so a retry timer is armed, then
    // pagehide: the keepalive must still be sent immediately, not deferred.
    miniToggle.click();
    await waitFor(() => syncCalls.length === 3, 'pause sync');
    syncDeferreds[2]!.reject(new TypeError('network down'));
    await wait(30);
    audio.currentTime = 80;
    audio.dispatchEvent(new window.Event('timeupdate') as never);
    window.dispatchEvent(new window.Event('pagehide') as never);
    await waitFor(() => syncCalls.length === 4, 'post-failure keepalive sync');
    assert.equal(syncCalls[3]?.keepalive, true);
    assert.equal(syncCalls[3]?.body.currentTime, 80);
    assert.equal(syncCalls[3]?.body.isPlaying, false);
    syncDeferreds[3]!.resolve(successResponse('2026-01-02T00:00:02.000Z'));
    await wait(20);
    assert.equal(syncCalls.length, 4);
  } finally {
    restoreGlobals();
    window.close();
  }
});
