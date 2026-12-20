import type { WebPoMinter } from 'bgutils-js/webpo';
import { Innertube, UniversalCache, type Player } from 'youtubei.js';

import {
  parseCookieSource,
  type Config,
} from '../config.js';
import { AppError, errorMessage } from '../errors.js';
import { logger } from '../util/logger.js';

import {
  createPoTokenMinter,
  disposePoTokenGlobals,
} from './po-token.js';

export const PLAYBACK_TOKEN_TTL_MS = 15 * 60_000;
export const PLAYBACK_TOKEN_CACHE_MAX = 500;

export interface YouTubeRuntime {
  yt: Innertube;
  cookieConfigured: boolean;
  cookieCount?: number;
  cookieWarning?: string;
  poTokenConfigured: boolean;
  poTokenError?: string;
  poTokenMinter?: WebPoMinter;
  fallbackPlayerToken?: string;
  visitorData?: string;
}

export type YouTubeInitStatus =
  | { state: 'idle' }
  | { state: 'initializing'; attempt?: number; maxAttempts?: number }
  | {
      state: 'ready';
      cookieConfigured: boolean;
      cookieCount?: number;
      poTokenConfigured: boolean;
      poTokenError?: string;
      visitorData?: string;
    }
  | { state: 'error'; message: string; attempts?: number };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function createYouTubeRuntime(
  config: Config,
  log: (message: string) => void = (message) => logger.info(message),
): Promise<YouTubeRuntime> {
  const cookieInfo = parseCookieSource(config);
  const cookie = cookieInfo.header;
  let cookieWarning: string | undefined;

  if (config.cookie || config.cookieFile) {
    if (!cookie) {
      cookieWarning = 'Cookie configured but no usable YouTube cookies were loaded';
    } else if (cookieInfo.expiredSkipped > 0) {
      cookieWarning = `${cookieInfo.expiredSkipped} expired cookie(s) were skipped`;
    }
  }
  if (cookieWarning) {
    log(`[youtube] ${cookieWarning}.`);
  }

  const yt = await Innertube.create({
    cache: new UniversalCache(false),
    generate_session_locally: true,
    ...(cookie ? { cookie } : {}),
    ...(config.visitorData ? { visitor_data: config.visitorData } : {}),
    ...(config.poToken ? { po_token: config.poToken } : {}),
  });

  let sessionToken = config.poToken;
  let poTokenMinter: WebPoMinter | undefined;
  let poTokenError: string | undefined;

  if (!sessionToken && !config.disablePoToken) {
    try {
      log('[youtube] Generating Web PoToken minter with BotGuard...');
      poTokenMinter = await createPoTokenMinter(yt, config);
      const visitorData =
        yt.session.context.client.visitorData || config.visitorData;
      if (visitorData) {
        try {
          sessionToken = await poTokenMinter.mintAsWebsafeString(visitorData);
        } catch (error) {
          poTokenError = `Could not mint session PoToken: ${errorMessage(error)}`;
          log(`[youtube] ${poTokenError}.`);
        }
      }
      log('[youtube] Web PoToken minter ready.');
    } catch (error) {
      poTokenError = errorMessage(error);
      log(
        `[youtube] Continuing without PoToken (${poTokenError}). Streaming may be rejected by YouTube.`,
      );
    }
  }

  if (sessionToken) {
    yt.session.po_token = sessionToken;
    if (yt.session.player) {
      // If a static PoToken was provided via env, use it as a fallback for
      // stream URL requests. Generated tokens are minted per videoId instead.
      yt.session.player.po_token = config.poToken || sessionToken;
    }
  }

  return {
    yt,
    cookieConfigured: Boolean(cookie),
    cookieCount: cookieInfo.count,
    cookieWarning,
    poTokenConfigured: Boolean(poTokenMinter || sessionToken),
    poTokenError,
    poTokenMinter,
    fallbackPlayerToken: config.poToken,
    visitorData: yt.session.context.client.visitorData,
  };
}

/**
 * Returns a Player-compatible shallow copy with a request-scoped PoToken.
 * This avoids mutating the shared yt.session.player while overlapping stream
 * resolutions are in flight.
 */
export function scopedPlayer(
  player: Player | undefined,
  token: string | undefined,
): Player | undefined {
  if (!player) return undefined;
  if (!token) return player;
  const scoped = Object.assign(
    Object.create(Object.getPrototypeOf(player)) as Player,
    player,
    { po_token: token },
  );
  return scoped;
}

export class YouTubeService {
  readonly #config: Config;
  #runtimePromise: Promise<YouTubeRuntime> | null = null;
  #runtime: YouTubeRuntime | null = null;
  #status: YouTubeInitStatus = { state: 'idle' };
  readonly #videoTokens = new Map<
    string,
    { token: string; mintedAt: number }
  >();
  readonly #tokenInFlight = new Map<string, Promise<string>>();
  #mintingSessionToken: Promise<void> | null = null;

  constructor(config: Config) {
    this.#config = config;
  }

  #start(): Promise<YouTubeRuntime> {
    if (this.#runtimePromise) return this.#runtimePromise;

    const attempts = Math.max(
      1,
      this.#config.youtubeInitAttempts ?? 1,
    );
    const backoffMs = Math.max(0, this.#config.youtubeInitBackoffMs ?? 0);

    const promise = (async () => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        this.#status = {
          state: 'initializing',
          attempt,
          maxAttempts: attempts,
        };
        try {
          const runtime = await createYouTubeRuntime(this.#config, (message) => {
            logger.info(message);
          });
          this.#runtime = runtime;
          this.#status = {
            state: 'ready',
            cookieConfigured: runtime.cookieConfigured,
            cookieCount: runtime.cookieCount,
            poTokenConfigured: runtime.poTokenConfigured,
            ...(runtime.poTokenError
              ? { poTokenError: runtime.poTokenError }
              : {}),
            visitorData: runtime.visitorData,
          };
          return runtime;
        } catch (error) {
          lastError = error;
          if (attempt < attempts && backoffMs > 0) {
            logger.warn('YouTube initialization attempt failed, retrying', {
              attempt,
              maxAttempts: attempts,
              error: errorMessage(error),
            });
            await sleep(backoffMs * attempt);
          }
        }
      }
      this.#status = {
        state: 'error',
        message: errorMessage(lastError),
        attempts,
      };
      this.#runtimePromise = null;
      throw lastError instanceof Error
        ? lastError
        : new Error(errorMessage(lastError));
    })();

    this.#runtimePromise = promise;
    return promise;
  }

  ready(): Promise<YouTubeRuntime> {
    return this.#start();
  }

  #pruneVideoTokens(now: number): void {
    for (const [videoId, entry] of this.#videoTokens) {
      if (now - entry.mintedAt >= PLAYBACK_TOKEN_TTL_MS) {
        this.#videoTokens.delete(videoId);
      }
    }
    while (this.#videoTokens.size > PLAYBACK_TOKEN_CACHE_MAX) {
      const oldest = this.#videoTokens.keys().next().value;
      if (!oldest) break;
      this.#videoTokens.delete(oldest);
    }
  }

  #updatePoTokenError(runtime: YouTubeRuntime, message?: string): void {
    runtime.poTokenError = message;
    if (this.#status.state === 'ready') {
      const { poTokenError: _previous, ...rest } = this.#status;
      this.#status = {
        ...rest,
        poTokenConfigured: Boolean(
          runtime.poTokenMinter || runtime.fallbackPlayerToken,
        ),
        ...(message ? { poTokenError: message } : {}),
      };
    }
  }

  async #refreshMinter(runtime: YouTubeRuntime): Promise<WebPoMinter> {
    if (this.#mintingSessionToken) {
      await this.#mintingSessionToken;
    }
    const minter = await createPoTokenMinter(runtime.yt, this.#config);
    runtime.poTokenMinter = minter;
    runtime.poTokenConfigured = true;
    this.#updatePoTokenError(runtime, undefined);
    logger.info('Refreshed Web PoToken minter');
    return minter;
  }

  /**
   * Playback PoTokens must be bound to the videoId. Reuse a recent token per
   * video (15 minute TTL, 500-entry cap), refresh the minter once on failure,
   * and fall back to a static env token when no minter is available.
   */
  async playerToken(videoId: string, options?: { force?: boolean }): Promise<string | undefined> {
    const runtime = await this.#start();
    if (!runtime.poTokenMinter) {
      if (runtime.fallbackPlayerToken) return runtime.fallbackPlayerToken;
      return undefined;
    }

    const now = Date.now();
    this.#pruneVideoTokens(now);
    const cached = this.#videoTokens.get(videoId);
    if (cached && now - cached.mintedAt < PLAYBACK_TOKEN_TTL_MS && !options?.force) {
      // Refresh recency for LRU eviction.
      this.#videoTokens.delete(videoId);
      this.#videoTokens.set(videoId, cached);
      return cached.token;
    }

    const existing = this.#tokenInFlight.get(videoId);
    if (existing && !options?.force) return existing;

    const mint = (async (): Promise<string> => {
      let token: string;
      try {
        token = await runtime.poTokenMinter!.mintAsWebsafeString(videoId);
      } catch (firstError) {
        logger.warn('Playback PoToken mint failed, refreshing minter', {
          videoId,
          error: errorMessage(firstError),
        });
        this.#videoTokens.delete(videoId);
        try {
          const minter = await this.#refreshMinter(runtime);
          token = await minter.mintAsWebsafeString(videoId);
        } catch (refreshError) {
          const message = `Could not mint playback PoToken: ${errorMessage(refreshError)}`;
          this.#updatePoTokenError(runtime, message);
          this.#videoTokens.delete(videoId);
          throw new AppError(502, message, 'PO_TOKEN_FAILED', {
            cause: refreshError,
          });
        }
      }
      const mintedAt = Date.now();
      this.#videoTokens.set(videoId, { token, mintedAt });
      this.#pruneVideoTokens(mintedAt);
      return token;
    })();

    this.#tokenInFlight.set(videoId, mint);
    try {
      return await mint;
    } finally {
      if (this.#tokenInFlight.get(videoId) === mint) {
        this.#tokenInFlight.delete(videoId);
      }
    }
  }

  warmUp(): void {
    void this.#start().catch((error) => {
      logger.error('YouTube initialization failed', {
        error: errorMessage(error),
      });
    });
  }

  status(): YouTubeInitStatus {
    return this.#status;
  }

  runtime(): YouTubeRuntime | null {
    return this.#runtime;
  }

  dispose(): void {
    disposePoTokenGlobals();
    this.#videoTokens.clear();
    this.#tokenInFlight.clear();
  }
}
