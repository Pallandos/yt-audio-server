import { randomUUID } from 'node:crypto';

import type { Innertube } from 'youtubei.js';

import { AppError } from '../errors.js';
import type { Track } from '../player/types.js';
import {
  formatZodError,
  searchQuerySchema,
  videoIdSchema,
} from '../validation.js';

import { mapYouTubeError } from './errors.js';

interface SearchItemLike {
  id?: string;
  title?: string;
  duration?: { seconds?: number; text?: string };
  artists?: { name?: string }[];
  authors?: { name?: string }[];
  author?: { name?: string };
  album?: { name?: string } | null;
  thumbnails?: { url?: string; width?: number }[];
  thumbnail?: { contents?: { url?: string }[] } | null;
}

interface SearchPageLike {
  has_continuation?: boolean;
  getContinuation?: () => Promise<SearchPageLike>;
  contents?: { contents?: unknown } | unknown[];
  songs?: { contents?: unknown };
  videos?: { contents?: unknown };
}

const CONTINUATION_TTL_MS = 10 * 60_000;
const MAX_CONTINUATIONS = 200;

interface StoredContinuation {
  page: SearchPageLike;
  kind: 'initial' | 'continuation';
  createdAt: number;
}

const continuations = new Map<string, StoredContinuation>();

function pruneContinuations(now = Date.now()): void {
  for (const [id, entry] of continuations) {
    if (now - entry.createdAt > CONTINUATION_TTL_MS) {
      continuations.delete(id);
    }
  }
  while (continuations.size >= MAX_CONTINUATIONS) {
    const oldest = continuations.keys().next().value;
    if (!oldest) break;
    continuations.delete(oldest);
  }
}

function storeContinuation(
  page: SearchPageLike,
  kind: StoredContinuation['kind'],
): string | undefined {
  if (!page.has_continuation || typeof page.getContinuation !== 'function') {
    return undefined;
  }
  pruneContinuations();
  const id = randomUUID().replace(/-/g, '').slice(0, 24);
  continuations.set(id, { page, kind, createdAt: Date.now() });
  return id;
}

function pickThumbnail(item: SearchItemLike): string | undefined {
  const candidates = (item.thumbnails ?? [])
    .filter((thumb) => Boolean(thumb?.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const direct = candidates[0]?.url;
  if (direct) return direct;
  return item.thumbnail?.contents?.find((thumb) => thumb?.url)?.url;
}

export function parseDurationSeconds(
  duration: { seconds?: number; text?: string } | undefined,
): number {
  if (duration) {
    if (
      typeof duration.seconds === 'number' &&
      Number.isFinite(duration.seconds)
    ) {
      return Math.max(0, Math.round(duration.seconds));
    }
    if (typeof duration.text === 'string') {
      const parts = duration.text.trim().split(':').map(Number);
      if (
        parts.length >= 2 &&
        parts.length <= 3 &&
        parts.every((part) => Number.isFinite(part) && part >= 0)
      ) {
        return Math.max(
          0,
          Math.round(
            parts.reduce((total, part) => total * 60 + part, 0),
          ),
        );
      }
    }
  }
  return 0;
}

export function mapSearchItem(item: SearchItemLike): Track | null {
  if (!item || typeof item !== 'object') return null;
  const videoId = typeof item.id === 'string' ? item.id.trim() : item.id;
  if (!videoIdSchema.safeParse(videoId).success) return null;
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title) return null;

  const artists = (item.artists ?? item.authors ?? [])
    .map((artist) => artist?.name?.trim())
    .filter((name): name is string => Boolean(name));

  if (artists.length === 0 && item.author?.name?.trim()) {
    artists.push(item.author.name.trim());
  }

  return {
    videoId: videoId as string,
    title,
    artists: artists.length > 0 ? artists : ['Unknown artist'],
    album: item.album?.name?.trim() || null,
    duration: parseDurationSeconds(item.duration),
    thumbnail: pickThumbnail(item) ?? null,
  };
}

function mapItems(items: unknown, limit: number): Track[] {
  if (!Array.isArray(items)) return [];
  return (items as SearchItemLike[])
    .map(mapSearchItem)
    .filter((track): track is Track => track !== null)
    .slice(0, limit);
}

export interface SearchPageResult {
  results: Track[];
  continuation?: string;
}

/**
 * Searches YouTube Music songs with a videos fallback and returns an opaque
 * continuation id for loading another page.
 */
export async function searchTracksPage(
  yt: Innertube,
  query: string,
  options: { continuation?: string; limit?: number } = {},
): Promise<SearchPageResult> {
  const parsed = searchQuerySchema.safeParse({
    q: query,
    continuation: options.continuation,
    limit: options.limit,
  });
  if (!parsed.success) {
    throw new AppError(400, formatZodError(parsed.error), 'BAD_QUERY');
  }
  const trimmed = parsed.data.q;
  const limit = parsed.data.limit ?? 25;

  try {
    if (parsed.data.continuation) {
      const stored = continuations.get(parsed.data.continuation);
      if (!stored || typeof stored.page.getContinuation !== 'function') {
        throw new AppError(
          400,
          'Search continuation expired or is invalid',
          'BAD_CONTINUATION',
        );
      }
      const nextPage = await stored.page.getContinuation();
      const nextContents = nextPage.contents;
      const rawItems = Array.isArray(nextContents)
        ? nextContents
        : nextContents?.contents;
      const results = mapItems(rawItems, limit);
      const continuation = storeContinuation(nextPage, 'continuation');
      return { results, ...(continuation ? { continuation } : {}) };
    }

    let result = (await yt.music.search(trimmed, {
      type: 'song',
    })) as unknown as SearchPageLike;
    let items = (result.songs?.contents ?? []) as unknown as SearchItemLike[];

    if (items.length === 0) {
      result = (await yt.music.search(trimmed, {
        type: 'video',
      })) as unknown as SearchPageLike;
      items = (result.videos?.contents ?? []) as unknown as SearchItemLike[];
    }

    const results = mapItems(items, limit);
    const continuation = storeContinuation(result, 'initial');
    return { results, ...(continuation ? { continuation } : {}) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_SEARCH_FAILED',
      'YouTube Music search failed',
    );
  }
}

export async function searchTracks(
  yt: Innertube,
  query: string,
): Promise<Track[]> {
  const { results } = await searchTracksPage(yt, query);
  return results;
}

/** @internal test helper */
export function clearSearchContinuations(): void {
  continuations.clear();
}

export async function getTrackInfo(
  yt: Innertube,
  videoId: string,
): Promise<Track> {
  if (!videoIdSchema.safeParse(videoId).success) {
    throw new AppError(400, 'Invalid videoId', 'BAD_VIDEO_ID');
  }

  try {
    const info = await yt.music.getInfo(videoId);
    const basic = info.basic_info;
    if (!basic?.title) {
      throw new AppError(404, 'Track not found', 'TRACK_NOT_FOUND');
    }

    const thumbnails = (basic.thumbnail ?? [])
      .filter((thumb) => Boolean(thumb?.url))
      .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));

    const title = basic.title;
    const author = basic.author?.trim();

    return {
      videoId,
      title,
      artists: author ? [author] : ['Unknown artist'],
      album: null,
      duration: Math.max(0, Math.round(basic.duration ?? 0)),
      thumbnail: thumbnails[0]?.url ?? null,
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_INFO_FAILED',
      'Could not fetch track info',
    );
  }
}
