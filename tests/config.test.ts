import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  loadConfig,
  parseCookieSource,
  parseCookieText,
  readCookieHeader,
} from '../src/config.js';
import {
  redactString,
  setLogLevel,
  setLogSink,
} from '../src/util/logger.js';

test('loadConfig applies defaults and safe bounds', () => {
  const config = loadConfig({}, '/srv/app');
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 26539);
  assert.equal(config.dataDir, '/srv/app/data');
  assert.equal(config.stateDbFile, '/srv/app/data/state.sqlite');
  assert.equal(config.audioPreference, 'aac');
  assert.equal(config.poTokenAttempts, 8);
  assert.equal(config.streamCacheTtlMs, 120_000);
  assert.equal(config.logLevel, 'info');

  const bad = loadConfig(
    {
      PORT: '999999',
      PO_TOKEN_ATTEMPTS: '-2',
      AUDIO_PREFERENCE: 'weird',
      LOG_LEVEL: 'nope',
      YT_DISABLE_PO_TOKEN: 'YES',
      STREAM_CACHE_TTL_MS: 'not-a-number',
      CACHE_MAX_BYTES: '10',
    },
    '/srv/app',
  );
  assert.equal(bad.port, 26539);
  assert.equal(bad.poTokenAttempts, 8);
  assert.equal(bad.audioPreference, 'aac');
  assert.equal(bad.logLevel, 'info');
  assert.equal(bad.disablePoToken, true);
  assert.equal(bad.streamCacheTtlMs, 120_000);
  assert.equal(bad.cacheMaxBytes, 512 * 1024 * 1024);

  const custom = loadConfig(
    {
      PORT: '8080',
      HOST: '127.0.0.1',
      AUDIO_PREFERENCE: 'webm',
      LOG_LEVEL: 'debug',
      DATA_DIR: 'relative-data',
      YT_COOKIE_FILE: 'cookies.txt',
      CACHE_MAX_BYTES: '1048576',
      CACHE_MAX_AGE_MS: '0',
    },
    '/srv/app',
  );
  assert.equal(custom.port, 8080);
  assert.equal(custom.host, '127.0.0.1');
  assert.equal(custom.audioPreference, 'opus');
  assert.equal(custom.logLevel, 'debug');
  assert.equal(custom.dataDir, '/srv/app/relative-data');
  assert.equal(custom.cookieFile, '/srv/app/cookies.txt');
  assert.equal(custom.cacheMaxBytes, 1048576);
  assert.equal(custom.cacheMaxAgeMs, 0);
});

test('parseCookieText handles raw headers, Netscape files and expired cookies', () => {
  const raw = parseCookieText('Cookie: SID=abc; HSID=def\n');
  assert.equal(raw.header, 'SID=abc; HSID=def');
  assert.equal(raw.count, 2);

  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 3600;
  const netscape = [
    '# Netscape HTTP Cookie File',
    `.youtube.com\tTRUE\t/\tTRUE\t${future}\tSID\tsid-value`,
    `#HttpOnly_.google.com\tTRUE\t/\tTRUE\t${future}\tHSID\thsid-value`,
    `.youtube.com\tTRUE\t/\tTRUE\t${past}\tOLD\told-value`,
    `.example.com\tTRUE\t/\tTRUE\t${future}\tOTHER\tnope`,
  ].join('\n');
  const parsed = parseCookieText(netscape);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.expiredSkipped, 1);
  assert.equal(parsed.header, 'SID=sid-value; HSID=hsid-value');

  assert.equal(parseCookieText('not a cookie').header, undefined);
  assert.equal(parseCookieText('').header, undefined);
});

test('parseCookieSource reads cookie files and reports missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-cookie-'));
  const previousLevel = process.env.LOG_LEVEL;
  setLogLevel('silent');
  try {
    const file = join(dir, 'cookies.txt');
    writeFileSync(file, 'SID=file-value; PREF=f1\n');
    const fromFile = parseCookieSource({
      host: '127.0.0.1',
      port: 1,
      dataDir: dir,
      cacheDir: join(dir, 'cache'),
      stateFile: join(dir, 'state.json'),
      cookieFile: file,
      disablePoToken: true,
      poTokenAttempts: 1,
      audioPreference: 'aac',
      ffmpegPath: 'ffmpeg',
      streamCacheTtlMs: 1000,
    });
    assert.equal(fromFile.header, 'SID=file-value; PREF=f1');

    const missing = parseCookieSource({
      host: '127.0.0.1',
      port: 1,
      dataDir: dir,
      cacheDir: join(dir, 'cache'),
      stateFile: join(dir, 'state.json'),
      cookieFile: join(dir, 'missing.txt'),
      disablePoToken: true,
      poTokenAttempts: 1,
      audioPreference: 'aac',
      ffmpegPath: 'ffmpeg',
      streamCacheTtlMs: 1000,
    });
    assert.equal(missing.header, undefined);
    assert.equal(readCookieHeader({
      host: '127.0.0.1',
      port: 1,
      dataDir: dir,
      cacheDir: join(dir, 'cache'),
      stateFile: join(dir, 'state.json'),
      cookie: 'SID=inline',
      disablePoToken: true,
      poTokenAttempts: 1,
      audioPreference: 'aac',
      ffmpegPath: 'ffmpeg',
      streamCacheTtlMs: 1000,
    }), 'SID=inline');
  } finally {
    if (previousLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previousLevel;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('logger redacts tokens, cookies and stream query secrets', async () => {
  assert.equal(
    redactString('https://example.test/stream?pot=secret&sig=abc&x=1'),
    'https://example.test/stream?pot=[REDACTED]&sig=[REDACTED]&x=1',
  );
  assert.equal(redactString('Bearer supersecret'), 'Bearer [REDACTED]');

  const lines: string[] = [];
  setLogSink((line) => lines.push(line));
  setLogLevel('debug');
  try {
    const { logger } = await import('../src/util/logger.js');
    logger.info('request', {
      token: 'secret-token',
      cookie: 'SID=secret',
      nested: { url: 'https://x.test/?token=abc' },
      path: '/api/health',
    });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.token, '[REDACTED]');
    assert.equal(parsed.cookie, '[REDACTED]');
    assert.deepEqual(parsed.nested, {
      url: 'https://x.test/?token=[REDACTED]',
    });
    assert.equal(parsed.path, '/api/health');
  } finally {
    setLogSink(null);
    setLogLevel('info');
  }
});
