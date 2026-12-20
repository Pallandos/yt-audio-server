import type { Config } from './config.js';
import type { ShutdownController } from './lifecycle.js';
import type { SessionStore } from './player/session.js';
import type { YouTubeService } from './youtube/client.js';
import type { StreamService } from './youtube/stream.js';

export interface AppContext {
  config: Config;
  session: SessionStore;
  youtube: YouTubeService;
  stream: StreamService;
  ffmpegAvailable: () => Promise<boolean>;
  shutdown?: ShutdownController;
}
