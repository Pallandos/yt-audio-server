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
