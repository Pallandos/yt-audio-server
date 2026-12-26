import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import type { AppContext } from '../src/context.js';
import { createApp } from '../src/http/server.js';
import { SessionStore } from '../src/player/session.js';
import { testConfig } from './test-config.js';

test('service worker precaches versioned shell assets, bypasses API/Range and falls back offline', async () => {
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
    const indexHtml = await (await app.request('/')).text();
    const appVersion = /src="\/app\.js\?v=([^"]+)"/.exec(indexHtml)?.[1];
    const styleVersion = /href="\/style\.css\?v=([^"]+)"/.exec(indexHtml)?.[1];
    assert.ok(appVersion);
    assert.ok(styleVersion);
    const swBody = await (await app.request('/sw.js')).text();

    const origin = 'https://pwa.test';
    const cacheNames = new Set<string>();
    const cacheStore = new Map<string, Map<string, Response>>();
    const keyFor = (input: unknown): string => {
      if (typeof input === 'string') return new URL(input, origin).href;
      const record = input as { url?: string } | null;
      if (record && typeof record.url === 'string') {
        return new URL(record.url, origin).href;
      }
      return new URL(String(input), origin).href;
    };
    const ensureCache = (name: string): Map<string, Response> => {
      cacheNames.add(name);
      let entries = cacheStore.get(name);
      if (!entries) {
        entries = new Map();
        cacheStore.set(name, entries);
      }
      return entries;
    };
    const caches = {
      async open(name: string) {
        const entries = ensureCache(name);
        return {
          async addAll(requests: unknown[]) {
            for (const request of requests) {
              const response = await fetchImpl(request);
              if (!response.ok) throw new Error('precache failed');
              entries.set(keyFor(request), response);
            }
          },
          async put(request: unknown, response: Response) {
            entries.set(keyFor(request), response);
          },
          async match(request: unknown) {
            return entries.get(keyFor(request));
          },
        };
      },
      async keys() {
        return [...cacheNames];
      },
      async delete(name: string) {
        cacheNames.delete(name);
        cacheStore.delete(name);
        return true;
      },
    };
    const fetchCalls: Array<{ url: string; method: string }> = [];
    let offline = false;
    const fetchImpl = async (input: unknown, init?: { method?: string }) => {
      const url = keyFor(input);
      const method = (
        init?.method ??
        (input as { method?: string } | null)?.method ??
        'GET'
      ).toUpperCase();
      fetchCalls.push({ url, method });
      if (offline) throw new TypeError('offline');
      const response = new Response(`body for ${url}`, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
      Object.defineProperty(response, 'type', { value: 'basic' });
      return response;
    };
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const self = {
      location: { origin },
      skipWaitingCalls: 0,
      clients: {
        async claim() {
          // no-op
        },
      },
      addEventListener(type: string, listener: (event: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      async skipWaiting() {
        this.skipWaitingCalls += 1;
      },
    };
    const context = {
      self,
      caches,
      fetch: fetchImpl,
      Request,
      Response,
      URL,
      Headers,
      console,
    };
    runInNewContext(swBody, context);

    const dispatch = (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };

    let installDone: Promise<void> | null = null;
    dispatch('install', {
      waitUntil(promise: Promise<void>) {
        installDone = promise;
      },
    });
    assert.ok(installDone);
    await installDone;
    assert.equal(
      self.skipWaitingCalls,
      0,
      'install must not activate over a potentially playing PWA',
    );
    const cachedKeys = [...(cacheStore.values().next().value as Map<string, Response>).keys()];
    assert.ok(cachedKeys.includes(`${origin}/`));
    assert.ok(cachedKeys.includes(`${origin}/app.js?v=${appVersion}`));
    assert.ok(cachedKeys.includes(`${origin}/style.css?v=${styleVersion}`));
    assert.ok(cachedKeys.includes(`${origin}/player.js`));
    assert.ok(cachedKeys.includes(`${origin}/icons/icon-192.png`));

    const fireFetch = (
      request: Record<string, unknown>,
    ): Promise<Response> | undefined => {
      let captured: Promise<Response> | undefined;
      dispatch('fetch', {
        request,
        respondWith(promise: Promise<Response>) {
          captured = promise;
        },
      });
      return captured as Promise<Response> | undefined;
    };

    // API and Range requests are never intercepted or cached.
    fetchCalls.length = 0;
    assert.equal(
      fireFetch({
        url: `${origin}/api/stream/aaaaaaaaaaa`,
        method: 'GET',
        mode: 'cors',
        headers: new Headers(),
      }),
      undefined,
    );
    assert.equal(
      fireFetch({
        url: `${origin}/player.js`,
        method: 'GET',
        mode: 'cors',
        headers: new Headers({ Range: 'bytes=0-1' }),
      }),
      undefined,
    );
    assert.equal(fetchCalls.length, 0);

    // The versioned app URL is precached and served cache-first offline.
    offline = true;
    const cachedAppPromise = fireFetch({
      url: `${origin}/app.js?v=${appVersion}`,
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    });
    assert.ok(cachedAppPromise);
    const cachedApp = await cachedAppPromise;
    assert.equal(cachedApp.status, 200);
    assert.match(await cachedApp.text(), /app\.js/);
    assert.equal(fetchCalls.length, 0);

    // Arbitrary query strings are not treated as immutable versioned assets.
    offline = false;
    fetchCalls.length = 0;
    const unrelatedPromise = fireFetch({
      url: `${origin}/app.js?v=unrelated`,
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    });
    assert.ok(unrelatedPromise);
    await (await unrelatedPromise).text();
    assert.equal(fetchCalls.length, 1);

    // Navigation offline falls back to the cached shell.
    offline = true;
    fetchCalls.length = 0;
    const navigationPromise = fireFetch({
      url: `${origin}/?source=pwa`,
      method: 'GET',
      mode: 'navigate',
      headers: new Headers(),
    });
    assert.ok(navigationPromise);
    const navigation = await navigationPromise;
    assert.equal(navigation.status, 200);
    assert.match(
      await navigation.text(),
      new RegExp(origin.replace(/\./g, '\\.')),
    );

    // Unversioned static files are network-first online, then cached offline.
    offline = false;
    fetchCalls.length = 0;
    const moduleOnlinePromise = fireFetch({
      url: `${origin}/player.js`,
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    });
    assert.ok(moduleOnlinePromise);
    await (await moduleOnlinePromise).text();
    assert.equal(fetchCalls.length, 1);
    offline = true;
    const moduleOfflinePromise = fireFetch({
      url: `${origin}/player.js`,
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    });
    assert.ok(moduleOfflinePromise);
    const cachedModule = await moduleOfflinePromise;
    assert.match(await cachedModule.text(), /player\.js/);

    // The page triggers activation explicitly; old caches are removed.
    dispatch('message', { data: { type: 'SKIP_WAITING' } });
    await Promise.resolve();
    assert.equal(self.skipWaitingCalls, 1);
    cacheNames.add('yt-audio-shell-old');
    cacheStore.set('yt-audio-shell-old', new Map());
    let activateDone: Promise<void> | null = null;
    dispatch('activate', {
      waitUntil(promise: Promise<void>) {
        activateDone = promise;
      },
    });
    assert.ok(activateDone);
    await activateDone;
    assert.equal(cacheNames.has('yt-audio-shell-old'), false);
    assert.equal(cacheNames.size, 1);
  } finally {
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
