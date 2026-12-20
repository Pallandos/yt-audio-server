import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { Config } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { isAuthorized } from '../src/http/auth.js';
import { createApp } from '../src/http/server.js';
import { SessionStore } from '../src/player/session.js';

function testConfig(partial: Partial<Config> = {}): Config {
  const dir = mkdtempSync(join(tmpdir(), 'pear-audio-http-'));
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    cacheDir: join(dir, 'cache'),
    stateFile: join(dir, 'state.json'),
    disablePoToken: true,
    poTokenAttempts: 1,
    audioPreference: 'aac',
    ffmpegPath: 'ffmpeg',
    streamCacheTtlMs: 1000,
    ...partial,
  };
}

test('isAuthorized accepts bearer header and query token', () => {
  assert.equal(isAuthorized(undefined, undefined, undefined), true);
  assert.equal(isAuthorized('secret', undefined, undefined), false);
  assert.equal(isAuthorized('secret', 'Bearer secret', undefined), true);
  assert.equal(isAuthorized('secret', undefined, 'secret'), true);
  assert.equal(isAuthorized('secret', 'Bearer nope', 'nope'), false);
});

test('health and auth middleware work without YouTube', async () => {
  const config = testConfig({ authToken: 'secret' });
  const session = new SessionStore(config.stateFile);
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'idle' }),
      ready: async () => {
        throw new Error('not initialized in test');
      },
    } as unknown as AppContext['youtube'],
    stream: {} as unknown as AppContext['stream'],
    ffmpegAvailable: async () => false,
  };
  const app = createApp(ctx);

  try {
    const unauthorized = await app.request('/api/health');
    assert.equal(unauthorized.status, 401);

    const authorized = await app.request('/api/health', {
      headers: { Authorization: 'Bearer secret' },
    });
    assert.equal(authorized.status, 200);
    const body = (await authorized.json()) as {
      ok: boolean;
      authEnabled: boolean;
      youtube: { state: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.authEnabled, true);
    assert.equal(body.youtube.state, 'idle');

    const state = await app.request('/api/state?token=secret');
    assert.equal(state.status, 200);
    const stateBody = (await state.json()) as {
      queue: unknown[];
      currentIndex: number;
    };
    assert.deepEqual(stateBody.queue, []);
    assert.equal(stateBody.currentIndex, -1);
  } finally {
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('API validates request bodies and stream routes forward HEAD/Range', async () => {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const capturedRequests: Array<{
    videoId: string;
    range?: string;
    options?: { method?: string; signal?: AbortSignal };
  }> = [];
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'ready', cookieConfigured: false, poTokenConfigured: false }),
      ready: async () => ({ yt: {} }),
    } as unknown as AppContext['youtube'],
    stream: {
      open: async (
        videoId: string,
        range?: string,
        options?: { method?: string; signal?: AbortSignal },
      ) => {
        capturedRequests.push({ videoId, range, options });
        return new Response(null, {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-9/10' },
        });
      },
    } as unknown as AppContext['stream'],
    ffmpegAvailable: async () => true,
  };
  const app = createApp(ctx);

  try {
    const badJson = await app.request('/api/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{nope',
    });
    assert.equal(badJson.status, 400);
    assert.equal(
      ((await badJson.json()) as { error: { code: string } }).error.code,
      'BAD_JSON',
    );

    const badTrack = await app.request('/api/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badTrack.status, 400);
    assert.equal(
      ((await badTrack.json()) as { error: { code: string } }).error.code,
      'BAD_TRACK',
    );

    const invalidTrack = await app.request('/api/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track: { videoId: 'bad', title: 'x' } }),
    });
    assert.equal(invalidTrack.status, 400);
    assert.equal(
      ((await invalidTrack.json()) as { error: { code: string } }).error.code,
      'BAD_TRACK',
    );

    const badMove = await app.request('/api/queue/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '0', to: 1 }),
    });
    assert.equal(badMove.status, 400);
    assert.equal(
      ((await badMove.json()) as { error: { code: string } }).error.code,
      'BAD_INDEX',
    );

    const badPlay = await app.request('/api/player/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: 1.5 }),
    });
    assert.equal(badPlay.status, 400);
    assert.equal(
      ((await badPlay.json()) as { error: { code: string } }).error.code,
      'BAD_INDEX',
    );

    const badDelete = await app.request('/api/queue/abc', { method: 'DELETE' });
    assert.equal(badDelete.status, 400);
    assert.equal(
      ((await badDelete.json()) as { error: { code: string } }).error.code,
      'BAD_INDEX',
    );

    const badVideo = await app.request('/api/stream/not-an-id');
    assert.equal(badVideo.status, 400);
    assert.equal(
      ((await badVideo.json()) as { error: { code: string } }).error.code,
      'BAD_VIDEO_ID',
    );

    const head = await app.request('/api/stream/aaaaaaaaaaa', {
      method: 'HEAD',
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(head.status, 206);
    const headRequest = capturedRequests[0]!;
    assert.equal(headRequest.videoId, 'aaaaaaaaaaa');
    assert.equal(headRequest.range, 'bytes=0-9');
    assert.equal(headRequest.options?.method, 'HEAD');

    const get = await app.request('/api/stream/aaaaaaaaaaa', {
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(get.status, 206);
    assert.equal(capturedRequests[1]!.options?.method, 'GET');
  } finally {
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
