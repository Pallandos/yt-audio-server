import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CONFIG_DEFAULTS,
  type Config,
} from '../src/config.js';

/** Shared test Config fixture with a fresh temporary data directory. */
export function testConfig(partial: Partial<Config> = {}): Config {
  const dir = partial.dataDir ?? mkdtempSync(join(tmpdir(), 'yt-audio-test-'));
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    cacheDir: join(dir, 'cache'),
    stateFile: join(dir, 'state.json'),
    stateDbFile: join(dir, 'state.sqlite'),
    disablePoToken: true,
    poTokenAttempts: 1,
    audioPreference: CONFIG_DEFAULTS.audioPreference,
    ffmpegPath: CONFIG_DEFAULTS.ffmpegPath,
    streamCacheTtlMs: 1000,
    streamCacheMaxEntries: CONFIG_DEFAULTS.streamCacheMaxEntries,
    searchCacheTtlMs: CONFIG_DEFAULTS.searchCacheTtlMs,
    logLevel: CONFIG_DEFAULTS.logLevel,
    youtubeInitAttempts: 1,
    youtubeInitBackoffMs: 0,
    upstreamTimeoutMs: 2000,
    cacheMaxBytes: CONFIG_DEFAULTS.cacheMaxBytes,
    cacheMaxAgeMs: CONFIG_DEFAULTS.cacheMaxAgeMs,
    ...partial,
  };
}
