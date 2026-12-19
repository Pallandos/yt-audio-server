import type { WebPoMinter } from 'bgutils-js/webpo';
import { Innertube, UniversalCache } from 'youtubei.js';

import { readCookieHeader, type Config } from '../config.js';
import { errorMessage } from '../errors.js';

import { createPoTokenMinter } from './po-token.js';

export interface YouTubeRuntime {
  yt: Innertube;
  cookieConfigured: boolean;
  poTokenConfigured: boolean;
  poTokenMinter?: WebPoMinter;
  fallbackPlayerToken?: string;
  visitorData?: string;
}

export type YouTubeInitStatus =
  | { state: 'idle' }
  | { state: 'initializing' }
  | {
      state: 'ready';
      cookieConfigured: boolean;
      poTokenConfigured: boolean;
      visitorData?: string;
    }
  | { state: 'error'; message: string };

export async function createYouTubeRuntime(
  config: Config,
  log: (message: string) => void = console.log,
): Promise<YouTubeRuntime> {
  const cookie = readCookieHeader(config);

  const yt = await Innertube.create({
    cache: new UniversalCache(false),
    generate_session_locally: true,
    ...(cookie ? { cookie } : {}),
    ...(config.visitorData ? { visitor_data: config.visitorData } : {}),
    ...(config.poToken ? { po_token: config.poToken } : {}),
  });

  let sessionToken = config.poToken;
  let poTokenMinter: WebPoMinter | undefined;

  if (!sessionToken && !config.disablePoToken) {
    try {
      log('[youtube] Generating Web PoToken minter with BotGuard...');
      poTokenMinter = await createPoTokenMinter(yt, config);
      const visitorData =
        yt.session.context.client.visitorData || config.visitorData;
      if (visitorData) {
        sessionToken = await poTokenMinter.mintAsWebsafeString(visitorData);
      }
      log('[youtube] Web PoToken minter ready.');
    } catch (error) {
      log(
        `[youtube] Continuing without PoToken (${errorMessage(error)}). Streaming may be rejected by YouTube.`,
      );
    }
  }

  if (sessionToken) {
    yt.session.po_token = sessionToken;
    if (yt.session.player) {
      // If a static PoToken was provided via env, use it as a fallback for
      // stream URL requests. Generated tokens are minted per videoId instead.
      yt.session.player.po_token =
        config.poToken || sessionToken;
    }
  }

  return {
    yt,
    cookieConfigured: Boolean(cookie),
    poTokenConfigured: Boolean(poTokenMinter || sessionToken),
    poTokenMinter,
    fallbackPlayerToken: config.poToken,
    visitorData: yt.session.context.client.visitorData,
  };
}

export class YouTubeService {
  readonly #config: Config;
  #runtimePromise: Promise<YouTubeRuntime> | null = null;
  #status: YouTubeInitStatus = { state: 'idle' };
  readonly #videoTokens = new Map<
    string,
    { token: string; mintedAt: number }
  >();

  constructor(config: Config) {
    this.#config = config;
  }

  #start(): Promise<YouTubeRuntime> {
    if (!this.#runtimePromise) {
      this.#status = { state: 'initializing' };
      this.#runtimePromise = createYouTubeRuntime(this.#config)
        .then((runtime) => {
          this.#status = {
            state: 'ready',
            cookieConfigured: runtime.cookieConfigured,
            poTokenConfigured: runtime.poTokenConfigured,
            visitorData: runtime.visitorData,
          };
          return runtime;
        })
        .catch((error: unknown) => {
          this.#status = { state: 'error', message: errorMessage(error) };
          this.#runtimePromise = null;
          throw error;
        });
    }
    return this.#runtimePromise;
  }

  ready(): Promise<YouTubeRuntime> {
    return this.#start();
  }

  /**
   * Playback PoTokens must be bound to the videoId. Reuse a recent token per
   * video, or fall back to a static env token when no minter is available.
   */
  async playerToken(videoId: string): Promise<string | undefined> {
    const runtime = await this.#start();
    if (!runtime.poTokenMinter) {
      return runtime.fallbackPlayerToken;
    }

    const cached = this.#videoTokens.get(videoId);
    if (cached && Date.now() - cached.mintedAt < 15 * 60_000) {
      return cached.token;
    }

    const token = await runtime.poTokenMinter.mintAsWebsafeString(videoId);
    this.#videoTokens.set(videoId, { token, mintedAt: Date.now() });
    if (this.#videoTokens.size > 500) {
      const oldest = this.#videoTokens.keys().next().value;
      if (oldest) this.#videoTokens.delete(oldest);
    }
    return token;
  }

  warmUp(): void {
    void this.#start().catch((error) => {
      console.error(`[youtube] Initialization failed: ${errorMessage(error)}`);
    });
  }

  status(): YouTubeInitStatus {
    return this.#status;
  }
}
