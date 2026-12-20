import type { Track } from '../player/types.js';
import { BoundedTtlCache } from '../util/bounded-cache.js';

const TRACK_METADATA_TTL_MS = 10 * 60_000;
const TRACK_METADATA_MAX_ENTRIES = 500;

export interface BasicInfoLike {
  title?: unknown;
  author?: unknown;
  duration?: unknown;
  thumbnail?: unknown;
}

function cloneTrack(track: Track): Track {
  return {
    ...track,
    artists: [...track.artists],
  };
}

/**
 * Per-Innertube metadata cache. Keying by the runtime object means test
 * doubles and a restarted YouTube client never inherit stale entries, while
 * real search -> queue -> playback flows share metadata they already fetched.
 */
const caches = new WeakMap<object, BoundedTtlCache<string, Track>>();
const cacheInstances = new Set<BoundedTtlCache<string, Track>>();

function cacheFor(yt: object): BoundedTtlCache<string, Track> {
  let cache = caches.get(yt);
  if (!cache) {
    cache = new BoundedTtlCache<string, Track>({
      maxEntries: TRACK_METADATA_MAX_ENTRIES,
      ttlMs: TRACK_METADATA_TTL_MS,
    });
    caches.set(yt, cache);
    cacheInstances.add(cache);
  }
  return cache;
}

export function rememberTracks(yt: object, tracks: readonly Track[]): void {
  if (!yt || typeof yt !== 'object') return;
  const cache = cacheFor(yt);
  for (const track of tracks) {
    cache.set(track.videoId, cloneTrack(track));
  }
}

export function rememberTrack(yt: object, track: Track): void {
  if (!yt || typeof yt !== 'object') return;
  cacheFor(yt).set(track.videoId, cloneTrack(track));
}

export function rememberBasicInfo(
  yt: object,
  videoId: string,
  basic: BasicInfoLike | undefined,
): void {
  if (!yt || typeof yt !== 'object' || !basic) return;
  const title = typeof basic.title === 'string' ? basic.title.trim() : '';
  if (!title) return;
  const author = typeof basic.author === 'string' ? basic.author.trim() : '';
  const thumbnails = Array.isArray(basic.thumbnail)
    ? (basic.thumbnail as { url?: string; width?: number }[])
        .filter((thumb) => typeof thumb?.url === 'string' && thumb.url)
        .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))
    : [];
  const track: Track = {
    videoId,
    title,
    artists: author ? [author] : ['Unknown artist'],
    album: null,
    duration: Math.max(0, Math.round(Number(basic.duration) || 0)),
    thumbnail: thumbnails[0]?.url ?? null,
  };
  cacheFor(yt).set(videoId, track);
}

export function lookupTrackInfo(yt: object, videoId: string): Track | undefined {
  if (!yt || typeof yt !== 'object') return undefined;
  const cached = caches.get(yt)?.get(videoId);
  return cached ? cloneTrack(cached) : undefined;
}

/** @internal test helper */
export function clearMetadataCaches(): void {
  for (const cache of cacheInstances) cache.clear();
}

const cleanupTimer = setInterval(() => {
  for (const cache of cacheInstances) cache.prune();
}, 60_000);
cleanupTimer.unref?.();
