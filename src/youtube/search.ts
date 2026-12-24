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
  cloneEntity,
  cloneTrack,
  mapSearchEntity,
  mapSearchItem,
  parseDurationSeconds,
  type EntitySearchType,
  type SearchEntity,
  type SearchItemLike,
  type SearchType,
} from './mapping.js';
import {
  lookupTrackInfo,
  rememberTrack,
  rememberTracks,
} from './metadata.js';

export { mapSearchItem, parseDurationSeconds };

interface SearchPageLike {
  has_continuation?: boolean;
  getContinuation?: () => Promise<SearchPageLike>;
  contents?: { contents?: unknown } | unknown[];
  songs?: { contents?: unknown };
  videos?: { contents?: unknown };
  albums?: { contents?: unknown };
  playlists?: { contents?: unknown };
  artists?: { contents?: unknown };
}

const CONTINUATION_TTL_MS = 10 * 60_000;
const MAX_CONTINUATIONS = 200;
const DEFAULT_SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 100;

interface StoredContinuation {
  page: SearchPageLike;
  type: SearchType;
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
  type: SearchType,
): string | undefined {
  if (!page.has_continuation || typeof page.getContinuation !== 'function') {
    return undefined;
  }
  pruneContinuations();
  const id = randomUUID().replace(/-/g, '').slice(0, 24);
  continuations.set(id, { page, type, createdAt: Date.now() });
  return id;
}

interface CachedSearchResult<T> {
  result: SearchPageResult<T>;
  expiresAt: number;
}

interface PrunableCache {
  prune(now: number): void;
  clear(): void;
}

class SearchResultCache<T> implements PrunableCache {
  readonly #entries = new Map<string, CachedSearchResult<T>>();
  readonly #cloneResult: (result: SearchPageResult<T>) => SearchPageResult<T>;

  constructor(cloneResult: (result: SearchPageResult<T>) => SearchPageResult<T>) {
    this.#cloneResult = cloneResult;
  }

  get(key: string, now: number): SearchPageResult<T> | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      this.#entries.delete(key);
      return undefined;
    }
    // Refresh LRU recency.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return this.#cloneResult(entry.result);
  }

  set(
    key: string,
    result: SearchPageResult<T>,
    ttlMs: number,
    now: number,
  ): void {
    if (ttlMs <= 0) return;
    this.#entries.delete(key);
    this.#entries.set(key, {
      result: this.#cloneResult(result),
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
  songs: SearchResultCache<Track>;
  entities: SearchResultCache<SearchEntity>;
  inflight: Map<string, Promise<unknown>>;
}

const searchStates = new WeakMap<object, SearchRuntimeState>();
const searchCaches = new Set<PrunableCache>();

function searchStateFor(yt: object): SearchRuntimeState {
  let state = searchStates.get(yt);
  if (!state) {
    const songs = new SearchResultCache<Track>(cloneTrackResult);
    const entities = new SearchResultCache<SearchEntity>(cloneEntityResult);
    state = { songs, entities, inflight: new Map() };
    searchStates.set(yt, state);
    searchCaches.add(songs);
    searchCaches.add(entities);
  }
  return state;
}

export function abortError(message = 'Request cancelled'): AppError {
  return new AppError(499, message, 'REQUEST_ABORTED');
}

export function awaitAbortable<T>(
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

function cloneTrackResult(
  result: SearchPageResult<Track>,
): SearchPageResult<Track> {
  return {
    results: result.results.map(cloneTrack),
    ...(result.continuation ? { continuation: result.continuation } : {}),
  };
}

function cloneEntityResult(
  result: SearchPageResult<SearchEntity>,
): SearchPageResult<SearchEntity> {
  return {
    results: result.results.map(cloneEntity),
    ...(result.continuation ? { continuation: result.continuation } : {}),
  };
}

function mapItems(items: unknown, limit: number): Track[] {
  if (!Array.isArray(items)) return [];
  return (items as SearchItemLike[])
    .map((item) => mapSearchItem(item))
    .filter((track): track is Track => track !== null)
    .slice(0, limit);
}

function mapEntityItems(
  items: unknown,
  limit: number,
  type: EntitySearchType,
): SearchEntity[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const results: SearchEntity[] = [];
  for (const item of items as SearchItemLike[]) {
    const entity = mapSearchEntity(item, type);
    if (!entity) continue;
    const key = `${entity.type}:${entity.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(entity);
    if (results.length >= limit) break;
  }
  return results;
}

export interface SearchPageResult<T = Track> {
  results: T[];
  continuation?: string;
}

export interface SearchPageOptions {
  continuation?: string;
  limit?: number;
  signal?: AbortSignal;
  /** Short result cache TTL for repeated searches. Defaults to 60 seconds. */
  cacheTtlMs?: number;
}

function entityShelfContents(
  page: SearchPageLike,
  type: EntitySearchType,
): unknown {
  if (type === 'album') return page.albums?.contents ?? [];
  if (type === 'playlist') return page.playlists?.contents ?? [];
  return page.artists?.contents ?? [];
}

async function runCachedSearch<T>(
  state: SearchRuntimeState,
  cache: SearchResultCache<T>,
  cacheKey: string,
  signal: AbortSignal | undefined,
  ttlMs: number,
  cloneResult: (result: SearchPageResult<T>) => SearchPageResult<T>,
  loader: () => Promise<SearchPageResult<T>>,
): Promise<SearchPageResult<T>> {
  const now = Date.now();
  const cached = cache.get(cacheKey, now);
  if (cached) return cached;

  let inflight = state.inflight.get(cacheKey) as
    | Promise<SearchPageResult<T>>
    | undefined;
  if (!inflight) {
    const promise = loader();
    promise.catch(() => undefined);
    state.inflight.set(cacheKey, promise);
    void promise.then(
      (result) => {
        cache.set(cacheKey, result, ttlMs, Date.now());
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
}

async function loadContinuation<T>(
  ytKey: object,
  continuation: string,
  type: SearchType,
  limit: number,
  signal: AbortSignal | undefined,
  map: (rawItems: unknown, limit: number) => T[],
): Promise<SearchPageResult<T>> {
  pruneContinuations();
  const stored = continuations.get(continuation);
  if (
    !stored ||
    stored.type !== type ||
    typeof stored.page.getContinuation !== 'function'
  ) {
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
  const results = map(rawItems, limit);
  if (type === 'song') {
    rememberTracks(ytKey, results as unknown as Track[]);
  }
  const nextContinuation = storeContinuation(nextPage, type);
  return {
    results,
    ...(nextContinuation ? { continuation: nextContinuation } : {}),
  };
}

async function performInitialSearch(
  yt: Innertube,
  ytKey: object,
  query: string,
  limit: number,
): Promise<SearchPageResult<Track>> {
  let result = (await yt.music.search(query, {
    type: 'song',
  })) as unknown as SearchPageLike;
  let items = (result.songs?.contents ?? []) as unknown;

  if (!Array.isArray(items) || items.length === 0) {
    result = (await yt.music.search(query, {
      type: 'video',
    })) as unknown as SearchPageLike;
    items = result.videos?.contents ?? [];
  }

  const results = mapItems(items, limit);
  rememberTracks(ytKey, results);
  const continuation = storeContinuation(result, 'song');
  return { results, ...(continuation ? { continuation } : {}) };
}

async function performInitialEntitySearch(
  yt: Innertube,
  query: string,
  type: EntitySearchType,
  limit: number,
): Promise<SearchPageResult<SearchEntity>> {
  const result = (await yt.music.search(query, {
    type,
  })) as unknown as SearchPageLike;
  const results = mapEntityItems(
    entityShelfContents(result, type),
    limit,
    type,
  );
  const continuation = storeContinuation(result, type);
  return { results, ...(continuation ? { continuation } : {}) };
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
): Promise<SearchPageResult<Track>> {
  const parsed = searchQuerySchema.safeParse({
    q: query,
    continuation: options.continuation,
    limit: options.limit,
    type: 'song',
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
      return await loadContinuation<Track>(
        yt as object,
        parsed.data.continuation,
        'song',
        limit,
        signal,
        (rawItems, pageLimit) => mapItems(rawItems, pageLimit),
      );
    }

    const ytKey = yt as object;
    const state = searchStateFor(ytKey);
    const cacheKey = `song\u0000${trimmed}\u0000${limit}`;
    return await runCachedSearch(
      state,
      state.songs,
      cacheKey,
      signal,
      options.cacheTtlMs ?? DEFAULT_SEARCH_CACHE_TTL_MS,
      cloneTrackResult,
      () => performInitialSearch(yt, ytKey, trimmed, limit),
    );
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
 * Searches YouTube Music albums, playlists or artists. Results are normalized
 * summaries that can be opened through the collection detail endpoints.
 */
export async function searchEntitiesPage(
  yt: Innertube,
  query: string,
  options: SearchPageOptions & { type: EntitySearchType },
): Promise<SearchPageResult<SearchEntity>> {
  const parsed = searchQuerySchema.safeParse({
    q: query,
    continuation: options.continuation,
    limit: options.limit,
    type: options.type,
  });
  if (!parsed.success) {
    throw new AppError(400, formatZodError(parsed.error), 'BAD_QUERY');
  }
  if (parsed.data.type === 'song') {
    throw new AppError(400, 'Search type must be album, playlist or artist', 'BAD_QUERY');
  }
  const type = parsed.data.type;
  const trimmed = parsed.data.q;
  const limit = parsed.data.limit ?? 25;
  const signal = options.signal;
  if (signal?.aborted) throw abortError();

  try {
    if (parsed.data.continuation) {
      return await loadContinuation<SearchEntity>(
        yt as object,
        parsed.data.continuation,
        type,
        limit,
        signal,
        (rawItems, pageLimit) => mapEntityItems(rawItems, pageLimit, type),
      );
    }

    const ytKey = yt as object;
    const state = searchStateFor(ytKey);
    const cacheKey = `${type}\u0000${trimmed}\u0000${limit}`;
    return await runCachedSearch(
      state,
      state.entities,
      cacheKey,
      signal,
      options.cacheTtlMs ?? DEFAULT_SEARCH_CACHE_TTL_MS,
      cloneEntityResult,
      () => performInitialEntitySearch(yt, trimmed, type, limit),
    );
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
