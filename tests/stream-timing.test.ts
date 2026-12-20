import assert from 'node:assert/strict';
import test from 'node:test';

import { setLogLevel, setLogSink } from '../src/util/logger.js';
import { createStreamFixture, startUpstream } from './stream-test-helpers.js';

const DATA = Buffer.from('0123456789');

test('playback preparation logs an attributable timing breakdown without secrets', async () => {
  const upstream = await startUpstream((req, res) => {
    const range = String(req.headers.range ?? '');
    if (range === 'bytes=0-1023') {
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Length': '10',
        'Content-Range': `bytes 0-9/${DATA.length}`,
      });
      res.end(DATA);
      return;
    }
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(DATA.length),
      'Content-Range': `bytes 0-9/${DATA.length}`,
    });
    res.end(DATA);
  });
  const lines: string[] = [];
  setLogSink((line) => lines.push(line));
  setLogLevel('info');
  const fixture = createStreamFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: undefined },
    onGetInfo: () => new Promise((resolve) => setTimeout(resolve, 50)),
    onDecipher: () => new Promise((resolve) => setTimeout(resolve, 10)),
    playerToken: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return 'secret-playback-token';
    },
  });
  try {
    const response = await fixture.stream.open('aaaaaaaaaaa');
    assert.equal(Buffer.from(await response.arrayBuffer()).toString(), '0123456789');
    const prepare = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === 'stream_prepare');
    assert.ok(prepare, 'stream_prepare log line should be present');
    for (const field of ['infoMs', 'tokenMs', 'decipherMs', 'totalMs']) {
      assert.equal(typeof prepare[field], 'number', `${field} should be numeric`);
      assert.ok((prepare[field] as number) >= 0);
    }
    // Info and PoToken are independent and must overlap: total is roughly
    // max(info, token) + decipher, clearly below the sequential sum.
    const sequential =
      (prepare.infoMs as number) +
      (prepare.tokenMs as number) +
      (prepare.decipherMs as number);
    assert.ok(
      (prepare.totalMs as number) < sequential - 5,
      `expected overlap, got total=${prepare.totalMs} sequential=${sequential}`,
    );
    assert.equal(typeof prepare.tokenMs, 'number');
    assert.ok(!lines.join('\n').includes('secret-playback-token'));
    assert.ok(!lines.join('\n').includes('pot='));

    const upstreamLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === 'stream_upstream');
    assert.equal(typeof upstreamLog?.durationMs, 'number');
    const probeLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === 'stream_length_probe');
    assert.equal(typeof probeLog?.durationMs, 'number');
    assert.equal(probeLog?.foundLength, 10);
    const openLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === 'stream_open');
    assert.equal(typeof openLog?.durationMs, 'number');

    const stats = fixture.stream.stats();
    assert.ok(stats.upstreamBytesFetched >= DATA.length);
    assert.equal(stats.clientBytesSent, DATA.length);
  } finally {
    fixture.close();
    await upstream.close();
    setLogSink(null);
    setLogLevel('info');
  }
});
