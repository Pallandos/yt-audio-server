import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export type AudioPreference = 'aac' | 'opus' | 'best';

export interface Config {
  host: string;
  port: number;
  authToken?: string;
  dataDir: string;
  cacheDir: string;
  stateFile: string;
  cookie?: string;
  cookieFile?: string;
  poToken?: string;
  visitorData?: string;
  disablePoToken: boolean;
  poTokenAttempts: number;
  audioPreference: AudioPreference;
  ffmpegPath: string;
  streamCacheTtlMs: number;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function parseNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return Math.floor(parsed);
}

function parseAudioPreference(
  value: string | undefined,
): AudioPreference {
  const normalized = (value ?? '').toLowerCase();
  if (normalized === 'opus' || normalized === 'webm') return 'opus';
  if (normalized === 'best' || normalized === 'any') return 'best';
  return 'aac';
}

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
  const dataDirInput = env.DATA_DIR || 'data';
  const dataDir = isAbsolute(dataDirInput)
    ? dataDirInput
    : resolve(cwd, dataDirInput);

  const cookieFile = env.YT_COOKIE_FILE?.trim() || undefined;

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parseNumber(env.PORT, 26539, 1, 65535),
    authToken: env.AUTH_TOKEN?.trim() || undefined,
    dataDir,
    cacheDir: join(dataDir, 'cache'),
    stateFile: join(dataDir, 'state.json'),
    cookie: env.YT_COOKIE?.trim() || undefined,
    cookieFile: cookieFile
      ? isAbsolute(cookieFile)
        ? cookieFile
        : resolve(cwd, cookieFile)
      : undefined,
    poToken: env.YT_PO_TOKEN?.trim() || undefined,
    visitorData: env.YT_VISITOR_DATA?.trim() || undefined,
    disablePoToken: parseBoolean(env.YT_DISABLE_PO_TOKEN, false),
    poTokenAttempts: parseNumber(env.PO_TOKEN_ATTEMPTS, 8, 1, 30),
    audioPreference: parseAudioPreference(env.AUDIO_PREFERENCE),
    ffmpegPath: env.FFMPEG_PATH?.trim() || 'ffmpeg',
    streamCacheTtlMs: parseNumber(
      env.STREAM_CACHE_TTL_MS,
      120_000,
      0,
      3_600_000,
    ),
  };
}

/**
 * Reads cookies from either YT_COOKIE or YT_COOKIE_FILE. Both raw cookie-header
 * text and Netscape cookies.txt exports are accepted.
 */
export function readCookieHeader(config: Config): string | undefined {
  let raw = config.cookie;
  if (!raw && config.cookieFile) {
    try {
      raw = readFileSync(config.cookieFile, 'utf8').trim();
    } catch (error) {
      console.warn(
        `[config] Could not read YT_COOKIE_FILE (${config.cookieFile}): ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  if (!raw) return undefined;

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  if (lines.length === 0) return undefined;

  // Netscape cookies.txt format: domain \t flag \t path \t secure \t expiry \t name \t value
  const netscapeLines = lines.filter((line) => line.split('\t').length >= 7);
  if (netscapeLines.length > 0) {
    const cookies = netscapeLines
      .map((line) => line.split('\t'))
      .filter((parts) => {
        const domain = parts[0] ?? '';
        return domain.includes('youtube.com') || domain.includes('google.com');
      })
      .map((parts) => `${parts[5]}=${parts[6]}`);

    if (cookies.length > 0) return cookies.join('; ');
  }

  // Raw cookie header: join multiple lines if needed.
  return lines.join('; ');
}

export function describeConfig(config: Config) {
  return {
    host: config.host,
    port: config.port,
    authEnabled: Boolean(config.authToken),
    dataDir: config.dataDir,
    cookieConfigured: Boolean(config.cookie || config.cookieFile),
    poTokenConfigured: Boolean(config.poToken),
    disablePoToken: config.disablePoToken,
    audioPreference: config.audioPreference,
    ffmpegPath: config.ffmpegPath,
    streamCacheTtlMs: config.streamCacheTtlMs,
  };
}
