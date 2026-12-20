import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import type { AppContext } from '../../src/context.js';
import { createApp } from '../../src/http/server.js';
import { SessionStore } from '../../src/player/session.js';
import { testConfig } from '../../tests/test-config.js';

function createStaticApp(streamOpen: AppContext['stream']['open']) {
  const config = testConfig();
  const session = new SessionStore(config.stateFile);
  const ctx: AppContext = {
    config,
    session,
    youtube: {
      status: () => ({ state: 'idle' }),
      ready: async () => {
        throw new Error('not initialized in perf check');
      },
    } as unknown as AppContext['youtube'],
    stream: { open: streamOpen } as unknown as AppContext['stream'],
    ffmpegAvailable: async () => false,
  };
  return { app: createApp(ctx), config, session };
}

test('static text assets are versioned, validated, compressed and audio stays uncompressed', async () => {
  const { app, config, session } = createStaticApp(async () => {
    return new Response('audio-bytes', {
      status: 200,
      headers: {
        'Content-Type': 'audio/mp4',
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
      },
    });
  });
  try {
    const index = await app.request('/', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('cache-control'), 'no-cache');
    assert.equal(index.headers.get('content-encoding'), 'gzip');
    assert.match(index.headers.get('vary') ?? '', /Accept-Encoding/i);
    const indexEtag = index.headers.get('etag');
    assert.ok(indexEtag);
    const html = gunzipSync(Buffer.from(await index.arrayBuffer())).toString(
      'utf8',
    );
    const appVersion = /src="\/app\.js\?v=([^"]+)"/.exec(html)?.[1];
    const styleVersion = /href="\/style\.css\?v=([^"]+)"/.exec(html)?.[1];
    assert.ok(appVersion, 'index should reference a versioned app asset');
    assert.ok(styleVersion, 'index should reference a versioned stylesheet');

    const cachedIndex = await app.request('/', {
      headers: { 'If-None-Match': indexEtag },
    });
    assert.equal(cachedIndex.status, 304);
    assert.equal(cachedIndex.headers.get('cache-control'), 'no-cache');

    const versionedJs = await app.request(`/app.js?v=${appVersion}`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(versionedJs.status, 200);
    assert.equal(
      versionedJs.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
    assert.equal(versionedJs.headers.get('content-encoding'), 'gzip');
    assert.ok(
      gunzipSync(Buffer.from(await versionedJs.arrayBuffer())).toString('utf8')
        .length > 1000,
    );
    const jsEtag = versionedJs.headers.get('etag');
    assert.ok(jsEtag);
    const revalidatedJs = await app.request(`/app.js?v=${appVersion}`, {
      headers: { 'If-None-Match': jsEtag },
    });
    assert.equal(revalidatedJs.status, 304);

    const unversionedJs = await app.request('/app.js');
    assert.equal(unversionedJs.status, 200);
    assert.equal(unversionedJs.headers.get('cache-control'), 'no-cache');
    assert.equal(unversionedJs.headers.get('content-encoding'), null);

    const audio = await app.request('/api/stream/aaaaaaaaaaa', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/mp4');
    assert.equal(audio.headers.get('content-encoding'), null);
    assert.equal(await audio.text(), 'audio-bytes');
  } finally {
    session.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
