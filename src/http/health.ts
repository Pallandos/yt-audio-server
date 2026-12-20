import type { AudioPreference } from '../config.js';
import type { PlayerState, Track } from '../player/types.js';
import {
  SERVICE_NAME,
  SERVICE_VERSION,
} from '../version.js';
import type { YouTubeInitStatus } from '../youtube/client.js';
import type { StreamStats } from '../youtube/stream.js';

export interface HealthInput {
  youtube: YouTubeInitStatus;
  ffmpeg: boolean;
  authEnabled: boolean;
  audioPreference: AudioPreference;
  state: PlayerState;
  currentTrack: Track | null;
  startedAt: number;
  now?: number;
  streamStats?: StreamStats;
}

function youtubeCheck(status: YouTubeInitStatus): 'ok' | 'degraded' {
  return status.state === 'ready' ? 'ok' : 'degraded';
}

function stateCheck(state: PlayerState): 'ok' | 'degraded' {
  const validIndex =
    Number.isInteger(state.currentIndex) &&
    state.currentIndex >= -1 &&
    state.currentIndex < state.queue.length;
  return validIndex ? 'ok' : 'degraded';
}

export function buildHealthPayload(input: HealthInput) {
  const ready = input.youtube.state === 'ready';
  const now = input.now ?? Date.now();
  return {
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    authEnabled: input.authEnabled,
    youtube: input.youtube,
    ffmpeg: input.ffmpeg,
    stream: {
      audioPreference: input.audioPreference,
      ...(input.streamStats ? { stats: input.streamStats } : {}),
    },
    current: input.currentTrack,
    uptimeSec: Math.max(0, Math.round((now - input.startedAt) / 1000)),
    readiness: {
      ready,
      checks: {
        youtube: youtubeCheck(input.youtube),
        ffmpeg: input.ffmpeg ? 'ok' : 'optional-missing',
        state: stateCheck(input.state),
      },
    },
  };
}
