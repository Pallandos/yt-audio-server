import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { z } from 'zod';

import { isLogLevel, logger, type LogLevel } from './util/logger.js';

export type AudioPreference = 'aac' | 'opus' | 'best';

export const CONFIG_DEFAULTS = {
  host: '0.0.0.0',
  port: 26539,
  poTokenAttempts: 8,
  youtubeInitAttempts: 3,
  youtubeInitBackoffMs: 1000,
  audioPreference: 'aac' as AudioPreference,
  ffmpegPath: 'ffmpeg',
  streamCacheTtlMs: 120_000,
  streamCacheMaxEntries: 500,
  searchCacheTtlMs: 60_000,
  logLevel: 'info' as LogLevel,
  upstreamTimeoutMs: 30_000,
  cacheMaxBytes: 512 * 1024 * 1024,
  cacheMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export interface Config {
  host: string;
  port: number;
  authToken?: string;
  dataDir: string;
  cacheDir: string;
  /** Legacy JSON snapshot path, kept for one-time migration into SQLite. */
  stateFile: string;
  /** Durable SQLite state database path. */
  stateDbFile: string;
  cookie?: string;
  cookieFile?: string;
  poToken?: string;
  visitorData?: string;
  disablePoToken: boolean;
  poTokenAttempts: number;
  audioPreference: AudioPreference;
  ffmpegPath: string;
  streamCacheTtlMs: number;
  streamCacheMaxEntries: number;
  searchCacheTtlMs: number;
  logLevel: LogLevel;
  youtubeInitAttempts: number;
  youtubeInitBackoffMs: number;
  upstreamTimeoutMs: number;
  cacheMaxBytes: number;
  cacheMaxAgeMs: number;
}

function boundedInt(fallback: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      return undefined;
    }
    return Math.floor(parsed);
  }, z.number().int().min(min).max(max).default(fallback));
}

const envSchema = z.object({
  HOST: z.preprocess((value) => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed || CONFIG_DEFAULTS.host;
  }, z.string().default(CONFIG_DEFAULTS.host)),
  PORT: boundedInt(CONFIG_DEFAULTS.port, 1, 65535),
  AUTH_TOKEN: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined),
    z.string().optional(),
  ),
  DATA_DIR: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim() ? value.trim() : 'data',
    z.string(),
  ),
  YT_COOKIE: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined),
    z.string().optional(),
  ),
  YT_COOKIE_FILE: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined),
    z.string().optional(),
  ),
  YT_PO_TOKEN: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined),
    z.string().optional(),
  ),
  YT_VISITOR_DATA: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined),
    z.string().optional(),
  ),
  YT_DISABLE_PO_TOKEN: z.preprocess((value) => {
    if (value === undefined || value === '') return false;
    return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
  }, z.boolean()),
  PO_TOKEN_ATTEMPTS: boundedInt(CONFIG_DEFAULTS.poTokenAttempts, 1, 30),
  YT_INIT_ATTEMPTS: boundedInt(CONFIG_DEFAULTS.youtubeInitAttempts, 1, 10),
  YT_INIT_BACKOFF_MS: boundedInt(CONFIG_DEFAULTS.youtubeInitBackoffMs, 0, 30_000),
  AUDIO_PREFERENCE: z.preprocess((value) => {
    const normalized = typeof value === 'string' ? value.toLowerCase() : '';
    if (normalized === 'opus' || normalized === 'webm') return 'opus';
    if (normalized === 'best' || normalized === 'any') return 'best';
    return CONFIG_DEFAULTS.audioPreference;
  }, z.enum(['aac', 'opus', 'best'])),
  FFMPEG_PATH: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim()
        ? value.trim()
        : CONFIG_DEFAULTS.ffmpegPath,
    z.string(),
  ),
  STREAM_CACHE_TTL_MS: boundedInt(CONFIG_DEFAULTS.streamCacheTtlMs, 0, 3_600_000),
  STREAM_CACHE_MAX_ENTRIES: boundedInt(
    CONFIG_DEFAULTS.streamCacheMaxEntries,
    1,
    100_000,
  ),
  SEARCH_CACHE_TTL_MS: boundedInt(
    CONFIG_DEFAULTS.searchCacheTtlMs,
    0,
    3_600_000,
  ),
  UPSTREAM_TIMEOUT_MS: boundedInt(CONFIG_DEFAULTS.upstreamTimeoutMs, 1000, 300_000),
  CACHE_MAX_BYTES: boundedInt(
    CONFIG_DEFAULTS.cacheMaxBytes,
    1024 * 1024,
    100 * 1024 * 1024 * 1024,
  ),
  CACHE_MAX_AGE_MS: boundedInt(
    CONFIG_DEFAULTS.cacheMaxAgeMs,
    0,
    365 * 24 * 60 * 60 * 1000,
  ),
  LOG_LEVEL: z.preprocess((value) => {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return isLogLevel(normalized) ? normalized : undefined;
  }, z.enum(['debug', 'info', 'warn', 'error', 'silent']).default(CONFIG_DEFAULTS.logLevel)),
});

export function loadDotEnv(): void {
  try {
    process.loadEnvFile();
  } catch {
    // .env is optional
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Config {
  const parsed = envSchema.parse(env);

  const dataDirInput = parsed.DATA_DIR;
  const dataDir = isAbsolute(dataDirInput)
    ? dataDirInput
    : resolve(cwd, dataDirInput);

  const cookieFile = parsed.YT_COOKIE_FILE;

  return {
    host: parsed.HOST,
    port: parsed.PORT,
    authToken: parsed.AUTH_TOKEN,
    dataDir,
    cacheDir: join(dataDir, 'cache'),
    stateFile: join(dataDir, 'state.json'),
    stateDbFile: join(dataDir, 'state.sqlite'),
    cookie: parsed.YT_COOKIE,
    cookieFile: cookieFile
      ? isAbsolute(cookieFile)
        ? cookieFile
        : resolve(cwd, cookieFile)
      : undefined,
    poToken: parsed.YT_PO_TOKEN,
    visitorData: parsed.YT_VISITOR_DATA,
    disablePoToken: parsed.YT_DISABLE_PO_TOKEN,
    poTokenAttempts: parsed.PO_TOKEN_ATTEMPTS,
    audioPreference: parsed.AUDIO_PREFERENCE,
    ffmpegPath: parsed.FFMPEG_PATH,
    streamCacheTtlMs: parsed.STREAM_CACHE_TTL_MS,
    streamCacheMaxEntries: parsed.STREAM_CACHE_MAX_ENTRIES,
    searchCacheTtlMs: parsed.SEARCH_CACHE_TTL_MS,
    logLevel: parsed.LOG_LEVEL,
    youtubeInitAttempts: parsed.YT_INIT_ATTEMPTS,
    youtubeInitBackoffMs: parsed.YT_INIT_BACKOFF_MS,
    upstreamTimeoutMs: parsed.UPSTREAM_TIMEOUT_MS,
    cacheMaxBytes: parsed.CACHE_MAX_BYTES,
    cacheMaxAgeMs: parsed.CACHE_MAX_AGE_MS,
  };
}

export interface CookieParseResult {
  header?: string;
  count: number;
  expiredSkipped: number;
}

/**
 * Reads cookies from either YT_COOKIE or YT_COOKIE_FILE. Both raw
 * cookie-header text and Netscape cookies.txt exports are accepted. Expired
 * Netscape cookies are skipped; HttpOnly-prefixed lines are preserved.
 */
export function parseCookieSource(config: Config): CookieParseResult {
  let raw = config.cookie;
  if (!raw && config.cookieFile) {
    try {
      raw = readFileSync(config.cookieFile, 'utf8').trim();
    } catch (error) {
      logger.warn('Could not read YT_COOKIE_FILE', {
        path: config.cookieFile,
        error: (error as Error).message,
      });
      return { count: 0, expiredSkipped: 0 };
    }
  }

  if (!raw) return { count: 0, expiredSkipped: 0 };
  return parseCookieText(raw);
}

export function parseCookieText(raw: string): CookieParseResult {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      // Netscape HttpOnly lines are prefixed with "#HttpOnly_".
      if (line.startsWith('#HttpOnly_')) {
        const cleaned = line.slice('#HttpOnly_'.length).trim();
        return cleaned ? [cleaned] : [];
      }
      if (line.startsWith('#')) return [];
      return [line];
    });

  if (lines.length === 0) return { count: 0, expiredSkipped: 0 };

  // Netscape cookies.txt format:
  // domain \t flag \t path \t secure \t expiry \t name \t value
  const netscapeLines = lines.filter((line) => line.split('\t').length >= 7);
  if (netscapeLines.length > 0) {
    let expiredSkipped = 0;
    const cookies = netscapeLines
      .map((line) => line.split('\t'))
      .filter((parts) => {
        const domain = parts[0] ?? '';
        const isRelevant =
          domain.includes('youtube.com') || domain.includes('google.com');
        if (!isRelevant) return false;
        const expiry = Number(parts[4]);
        if (Number.isFinite(expiry) && expiry > 0 && expiry * 1000 < Date.now()) {
          expiredSkipped += 1;
          return false;
        }
        return Boolean(parts[5]);
      })
      .map((parts) => `${parts[5]}=${parts[6] ?? ''}`);

    if (expiredSkipped > 0) {
      logger.warn('Skipped expired cookies from cookie file', {
        expiredSkipped,
      });
    }
    if (cookies.length > 0) {
      return {
        header: cookies.join('; '),
        count: cookies.length,
        expiredSkipped,
      };
    }
    return { header: undefined, count: 0, expiredSkipped };
  }

  // Raw cookie header: strip an optional "Cookie:" prefix and join lines.
  const cleaned = lines
    .map((line) => line.replace(/^cookie:\s*/i, '').trim())
    .filter(Boolean);
  const joined = cleaned.join('; ');
  if (!joined.includes('=')) {
    logger.warn('Cookie value did not look like a cookie header or cookies.txt file');
    return { count: 0, expiredSkipped: 0 };
  }
  const count = joined.split(';').filter((part) => part.includes('=')).length;
  return { header: joined, count, expiredSkipped: 0 };
}

export function describeConfig(config: Config) {
  return {
    host: config.host,
    port: config.port,
    authEnabled: Boolean(config.authToken),
    dataDir: config.dataDir,
    stateDbFile: config.stateDbFile,
    cookieConfigured: Boolean(config.cookie || config.cookieFile),
    poTokenConfigured: Boolean(config.poToken),
    disablePoToken: config.disablePoToken,
    audioPreference: config.audioPreference,
    ffmpegPath: config.ffmpegPath,
    streamCacheTtlMs: config.streamCacheTtlMs,
    streamCacheMaxEntries: config.streamCacheMaxEntries,
    searchCacheTtlMs: config.searchCacheTtlMs,
    logLevel: config.logLevel,
    cacheMaxBytes: config.cacheMaxBytes,
    cacheMaxAgeMs: config.cacheMaxAgeMs,
  };
}
