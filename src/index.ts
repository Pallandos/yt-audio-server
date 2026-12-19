import { mkdirSync } from 'node:fs';

import {
  describeConfig,
  loadConfig,
  loadDotEnv,
} from './config.js';
import type { AppContext } from './context.js';
import { errorMessage } from './errors.js';
import { startServer } from './http/server.js';
import { SessionStore } from './player/session.js';
import { checkFfmpeg } from './util/ffmpeg.js';
import { YouTubeService } from './youtube/client.js';
import { StreamService } from './youtube/stream.js';

async function main() {
  loadDotEnv();
  const config = loadConfig();
  mkdirSync(config.cacheDir, { recursive: true });

  const session = new SessionStore(config.stateFile);
  const youtube = new YouTubeService(config);
  const stream = new StreamService(youtube, config);

  let ffmpegPromise: Promise<boolean> | null = null;
  const ctx: AppContext = {
    config,
    session,
    youtube,
    stream,
    ffmpegAvailable: () => {
      if (!ffmpegPromise) ffmpegPromise = checkFfmpeg(config.ffmpegPath);
      return ffmpegPromise;
    },
  };

  console.log('[config]', JSON.stringify(describeConfig(config)));
  if (
    !config.authToken &&
    !['127.0.0.1', 'localhost', '::1'].includes(config.host)
  ) {
    console.warn(
      '[security] Server is listening on a non-loopback address without AUTH_TOKEN. Consider setting AUTH_TOKEN or using a private network/VPN.',
    );
  }

  // Start initializing YouTube (and PoToken generation) in the background so
  // the health endpoint is reachable immediately.
  youtube.warmUp();

  const server = startServer(ctx);

  const shutdown = (signal: string) => {
    console.log(`\n[server] ${signal} received, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[fatal] ${errorMessage(error)}`);
  console.error(error);
  process.exit(1);
});
