import { randomUUID } from 'node:crypto';

import type { Innertube } from 'youtubei.js';

import { AppError } from '../errors.js';
import type { Track } from '../player/types.js';
import {
  formatZodError,
  isValidVideoId,
  searchQuerySchema,
} from '../validation.js';

import { mapYouTubeError } from './errors.js';
import {
  lookupTrackInfo,
  rememberTrack,
  rememberTracks,
} from './metadata.js';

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
const DEFAULT_SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 100;

interface StoredContinuation {
  page: SearchPageLike;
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

function storeContinuation(page: SearchPageLike): string | undefined {
  if (!page.has_continuation || typeof page.getContinuation !== 'function') {
    return undefined;
  }
  pruneContinuations();
  const id = randomUUID().replace(/-/g, '').slice(0, 24);
  continuations.set(id, { page, createdAt: Date.now() });
  return id;
}

interface CachedSearchResult {
  result: SearchPageResult;
  expiresAt: number;
}

class SearchResultCache {
  readonly #entries = new Map<string, CachedSearchResult>();

  get(key: string, now: number): SearchPageResult | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      this.#entries.delete(key);
      return undefined;
    }
    // Refresh LRU recency.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return cloneResult(entry.result);
  }

  set(key: string, result: SearchPageResult, ttlMs: number, now: number): void {
    if (ttlMs <= 0) return;
    this.#entries.delete(key);
    this.#entries.set(key, {
      result: cloneResult(result),
      expiresAt: now + ttlMs,
    });
    while (this.#entries.size > SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (now >= entry.expiresAt) this.#entries.delete(key);
    }
    while (this.#entries.size > SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

interface SearchRuntimeState {
  results: SearchResultCache;
  inflight: Map<string, Promise<SearchPageResult>>;
}

const searchStates = new WeakMap<object, SearchRuntimeState>();
const searchCaches = new Set<SearchResultCache>();

function searchStateFor(yt: object): SearchRuntimeState {
  let state = searchStates.get(yt);
  if (!state) {
    const results = new SearchResultCache();
    state = { results, inflight: new Map() };
    searchStates.set(yt, state);
    searchCaches.add(results);
  }
  return state;
}

function abortError(): AppError {
  return new AppError(499, 'Search cancelled', 'REQUEST_ABORTED');
}

function awaitAbortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function cloneTrack(track: Track): Track {
  return { ...track, artists: [...track.artists] };
}

function cloneResult(result: SearchPageResult): SearchPageResult {
  return {
    results: result.results.map(cloneTrack),
    ...(result.continuation ? { continuation: result.continuation } : {}),
  };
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
          Math.round(parts.reduce((total, part) => total * 60 + part, 0)),
        );
      }
    }
  }
  return 0;
}

export function mapSearchItem(item: SearchItemLike): Track | null {
  if (!item || typeof item !== 'object') return null;
  const videoId = typeof item.id === 'string' ? item.id.trim() : item.id;
  if (!isValidVideoId(videoId)) return null;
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

export interface SearchPageOptions {
  continuation?: string;
  limit?: number;
  signal?: AbortSignal;
  /** Short result cache TTL for repeated searches. Defaults to 60 seconds. */
  cacheTtlMs?: number;
}

async function performInitialSearch(
  yt: Innertube,
  ytKey: object,
  query: string,
  limit: number,
): Promise<SearchPageResult> {
  try {
    let result = (await yt.music.search(query, {
      type: 'song',
    })) as unknown as SearchPageLike;
    let items = (result.songs?.contents ?? []) as unknown as SearchItemLike[];

    if (items.length === 0) {
      result = (await yt.music.search(query, {
        type: 'video',
      })) as unknown as SearchPageLike;
      items = (result.videos?.contents ?? []) as unknown as SearchItemLike[];
    }

    const results = mapItems(items, limit);
    rememberTracks(ytKey, results);
    const continuation = storeContinuation(result);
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

/**
 * Searches YouTube Music songs with a videos fallback and returns an opaque
 * continuation id for loading another page. Initial pages are briefly cached
 * and concurrent identical searches share one in-flight upstream request.
 */
export async function searchTracksPage(
  yt: Innertube,
  query: string,
  options: SearchPageOptions = {},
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
  const signal = options.signal;
  if (signal?.aborted) throw abortError();

  try {
    if (parsed.data.continuation) {
      pruneContinuations();
      const stored = continuations.get(parsed.data.continuation);
      if (!stored || typeof stored.page.getContinuation !== 'function') {
        throw new AppError(
          400,
          'Search continuation expired or is invalid',
          'BAD_CONTINUATION',
        );
      }
      const nextPage = await awaitAbortable(stored.page.getContinuation(), signal);
      const nextContents = nextPage.contents;
      const rawItems = Array.isArray(nextContents)
        ? nextContents
        : nextContents?.contents;
      const results = mapItems(rawItems, limit);
      rememberTracks(yt as object, results);
      const continuation = storeContinuation(nextPage);
      return { results, ...(continuation ? { continuation } : {}) };
    }

    const ytKey = yt as object;
    const state = searchStateFor(ytKey);
    const now = Date.now();
    const cacheKey = `${trimmed}\u0000${limit}`;
    const cached = state.results.get(cacheKey, now);
    if (cached) return cached;

    let inflight = state.inflight.get(cacheKey);
    if (!inflight) {
      const promise = performInitialSearch(yt, ytKey, trimmed, limit);
      promise.catch(() => undefined);
      state.inflight.set(cacheKey, promise);
      const ttlMs = options.cacheTtlMs ?? DEFAULT_SEARCH_CACHE_TTL_MS;
      void promise.then(
        (result) => {
          state.results.set(cacheKey, result, ttlMs, Date.now());
        },
        () => undefined,
      );
      void promise.finally(() => {
        if (state.inflight.get(cacheKey) === promise) {
          state.inflight.delete(cacheKey);
        }
      });
      inflight = promise;
    }

    return cloneResult(await awaitAbortable(inflight, signal));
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
  options: Omit<SearchPageOptions, 'continuation'> = {},
): Promise<Track[]> {
  const { results } = await searchTracksPage(yt, query, options);
  return results;
}

/** @internal test helper */
export function clearSearchContinuations(): void {
  continuations.clear();
  for (const cache of searchCaches) cache.clear();
}

export async function getTrackInfo(
  yt: Innertube,
  videoId: string,
): Promise<Track> {
  if (!isValidVideoId(videoId)) {
    throw new AppError(400, 'Invalid videoId', 'BAD_VIDEO_ID');
  }

  const cached = lookupTrackInfo(yt as object, videoId);
  if (cached) return cached;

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

    const track: Track = {
      videoId,
      title,
      artists: author ? [author] : ['Unknown artist'],
      album: null,
      duration: Math.max(0, Math.round(basic.duration ?? 0)),
      thumbnail: thumbnails[0]?.url ?? null,
    };
    rememberTrack(yt as object, track);
    return cloneTrack(track);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_INFO_FAILED',
      'Could not fetch track info',
    );
  }
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  pruneContinuations(now);
  for (const cache of searchCaches) cache.prune(now);
}, 60_000);
cleanupTimer.unref?.();
