import {
  accessSync,
  constants,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  describeConfig,
  loadConfig,
  loadDotEnv,
} from './config.js';
import type { AppContext } from './context.js';
import { errorMessage } from './errors.js';
import { startServer } from './http/server.js';
import { ShutdownController } from './lifecycle.js';
import { SessionStore } from './player/session.js';
import { checkFfmpeg } from './util/ffmpeg.js';
import { logger, setLogLevel } from './util/logger.js';
import { YouTubeService } from './youtube/client.js';
import { StreamService } from './youtube/stream.js';

function ensureWritableDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
  const probe = join(dir, `.write-test-${process.pid}`);
  writeFileSync(probe, '');
  rmSync(probe, { force: true });
}

async function main() {
  loadDotEnv();
  const config = loadConfig();
  setLogLevel(config.logLevel ?? 'info');

  ensureWritableDir(config.dataDir);
  ensureWritableDir(config.cacheDir);

  const shutdown = new ShutdownController();
  const stateDbFile =
    config.stateDbFile ?? config.stateFile.replace(/\.json$/i, '.sqlite');
  const session = new SessionStore(stateDbFile, {
    legacyJsonPath: config.stateFile,
  });
  const youtube = new YouTubeService(config);
  const stream = new StreamService(youtube, config);
  stream.pruneCache();

  let ffmpegPromise: Promise<boolean> | null = null;
  const ctx: AppContext = {
    config,
    session,
    youtube,
    stream,
    shutdown,
    ffmpegAvailable: () => {
      if (!ffmpegPromise) ffmpegPromise = checkFfmpeg(config.ffmpegPath);
      return ffmpegPromise;
    },
  };

  const ffmpeg = await ctx.ffmpegAvailable();
  logger.info('Startup diagnostics', {
    config: describeConfig(config),
    ffmpegAvailable: ffmpeg,
    ffmpegPath: config.ffmpegPath,
  });
  if (
    !config.authToken &&
    !['127.0.0.1', 'localhost', '::1'].includes(config.host)
  ) {
    logger.warn(
      'Server is listening on a non-loopback address without AUTH_TOKEN. Consider setting AUTH_TOKEN or using a private network/VPN.',
    );
  }
  if (!ffmpeg) {
    logger.warn(
      'ffmpeg was not found. Tracks requiring transcoding will fail unless FFMPEG_PATH is configured.',
      { ffmpegPath: config.ffmpegPath },
    );
  }

  // Start initializing YouTube (and PoToken generation) in the background so
  // the health endpoint is reachable immediately.
  youtube.warmUp();

  const server = startServer(ctx);

  let shuttingDown = false;
  const stop = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { signal });
    const force = setTimeout(() => {
      logger.warn('Shutdown timed out, forcing exit');
      process.exit(0);
    }, 5000);
    force.unref();

    try {
      await shutdown.close(); // closes SSE clients and registered disposers
      stream.close();
      youtube.dispose();
      session.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        const httpServer = server as unknown as {
          closeAllConnections?: () => void;
          closeIdleConnections?: () => void;
        };
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      });
    } catch (error) {
      logger.error('Error during shutdown', { error: errorMessage(error) });
    } finally {
      clearTimeout(force);
      process.exit(0);
    }
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((error) => {
  logger.error('Fatal startup error', { error: errorMessage(error) });
  console.error(error);
  process.exit(1);
});
