import { randomUUID } from 'node:crypto';

import type { Innertube } from 'youtubei.js';

import { AppError } from '../errors.js';
import type { Track } from '../player/types.js';
import { BoundedTtlCache } from '../util/bounded-cache.js';
import {
  isValidAlbumId,
  isValidArtistId,
  normalizePlaylistId,
} from '../validation.js';

import { mapYouTubeError } from './errors.js';
import {
  cloneEntity,
  cloneTrack,
  mapAlbumSearchItem,
  mapSearchItem,
  pickThumbnail,
  textValue,
  type AlbumResult,
  type ArtistResult,
  type PlaylistResult,
  type SearchEntity,
  type SearchItemLike,
} from './mapping.js';
import { rememberTracks } from './metadata.js';
import { awaitAbortable, abortError } from './search.js';

export type CollectionType = 'album' | 'playlist' | 'artist';

export interface AlbumDetails {
  album: AlbumResult;
  tracks: Track[];
}

export interface PlaylistDetails {
  playlist: PlaylistResult;
  tracks: Track[];
  continuation?: string;
}

export interface ArtistDetails {
  artist: ArtistResult;
  description: string | null;
  tracks: Track[];
  albums: AlbumResult[];
}

export const MAX_COLLECTION_QUEUE_TRACKS = 500;
const COLLECTION_CACHE_MAX_ENTRIES = 100;
const COLLECTION_CONTINUATION_TTL_MS = 10 * 60_000;
const MAX_COLLECTION_CONTINUATIONS = 200;
const MAX_PLAYLIST_PAGES = 50;

interface HeaderLike {
  title?: unknown;
  subtitle?: unknown;
  strapline_text_one?: unknown;
  second_subtitle?: unknown;
  description?: unknown;
  author?: { name?: unknown } | null;
  thumbnails?: SearchItemLike['thumbnails'];
  thumbnail?: SearchItemLike['thumbnail'];
  year?: unknown;
}

interface CollectionPageLike {
  header?: HeaderLike | null;
  contents?: unknown;
  items?: unknown;
  sections?: unknown;
  has_continuation?: boolean;
  getContinuation?: () => Promise<CollectionPageLike>;
}

interface ArtistPageLike extends CollectionPageLike {
  getAllSongs?: () => Promise<unknown>;
}

interface StoredPlaylistContinuation {
  page: CollectionPageLike;
  playlistId: string;
  playlist: PlaylistResult;
  createdAt: number;
}

const playlistContinuations = new Map<string, StoredPlaylistContinuation>();

function prunePlaylistContinuations(now = Date.now()): void {
  for (const [id, entry] of playlistContinuations) {
    if (now - entry.createdAt > COLLECTION_CONTINUATION_TTL_MS) {
      playlistContinuations.delete(id);
    }
  }
  while (playlistContinuations.size >= MAX_COLLECTION_CONTINUATIONS) {
    const oldest = playlistContinuations.keys().next().value;
    if (!oldest) break;
    playlistContinuations.delete(oldest);
  }
}

function storePlaylistContinuation(
  page: CollectionPageLike,
  playlistId: string,
  playlist: PlaylistResult,
): string | undefined {
  if (
    page.has_continuation !== true ||
    typeof page.getContinuation !== 'function'
  ) {
    return undefined;
  }
  prunePlaylistContinuations();
  const id = randomUUID().replace(/-/g, '').slice(0, 24);
  playlistContinuations.set(id, {
    page,
    playlistId,
    playlist,
    createdAt: Date.now(),
  });
  return id;
}

function rawItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const contents = (value as { contents?: unknown }).contents;
    if (Array.isArray(contents)) return contents;
  }
  return [];
}

function mapTrackItems(
  items: unknown,
  defaults: Parameters<typeof mapSearchItem>[1] = {},
): Track[] {
  const mapped: Track[] = [];
  for (const raw of rawItems(items)) {
    const track = mapSearchItem(raw as SearchItemLike, defaults);
    if (track) mapped.push(track);
  }
  return mapped;
}

function headerThumbnail(header: HeaderLike | null | undefined): string | null {
  if (!header) return null;
  return pickThumbnail(header);
}

function parseYearFromSubtitle(value: unknown): string | null {
  const match = textValue(value).match(/\b(?:19|20)\d{2}\b/);
  return match ? match[0] : null;
}

function parseTrackCount(value: unknown): number | null {
  const match = textValue(value).match(/(\d[\d,]*)\s+(?:songs?|tracks?)\b/i);
  if (!match) return null;
  const count = Number.parseInt(match[1]!.replace(/,/g, ''), 10);
  return Number.isFinite(count) ? count : null;
}

function albumFromPage(albumId: string, page: CollectionPageLike): AlbumDetails {
  const header = page.header ?? null;
  const title = textValue(header?.title);
  if (!title) {
    throw new AppError(
      502,
      'Album response did not include a title',
      'YT_COLLECTION_FAILED',
    );
  }
  const strapline = textValue(header?.strapline_text_one);
  const artists =
    strapline && strapline.toLowerCase() !== 'n/a' ? [strapline] : [];
  const album: AlbumResult = {
    type: 'album',
    id: albumId,
    title,
    artists,
    year:
      parseYearFromSubtitle(header?.year) ??
      parseYearFromSubtitle(header?.subtitle),
    trackCount: parseTrackCount(header?.second_subtitle),
    thumbnail: headerThumbnail(header),
  };
  const tracks = mapTrackItems(page.contents, {
    artists: album.artists,
    album: album.title,
    thumbnail: album.thumbnail,
  });
  return { album, tracks };
}

function playlistFromPage(
  playlistId: string,
  page: CollectionPageLike,
): PlaylistDetails {
  const header = page.header ?? null;
  const title = textValue(header?.title);
  if (!title) {
    throw new AppError(
      502,
      'Playlist response did not include a title',
      'YT_COLLECTION_FAILED',
    );
  }
  const authorName = textValue(
    header?.author && typeof header.author === 'object'
      ? header.author.name
      : undefined,
  );
  const strapline = textValue(header?.strapline_text_one);
  const playlist: PlaylistResult = {
    type: 'playlist',
    id: playlistId,
    title,
    author:
      authorName ||
      (strapline && strapline.toLowerCase() !== 'n/a' ? strapline : null),
    trackCount: parseTrackCount(header?.second_subtitle),
    thumbnail: headerThumbnail(header),
  };
  const tracks = mapTrackItems(page.contents);
  const continuation = storePlaylistContinuation(page, playlistId, playlist);
  return {
    playlist,
    tracks,
    ...(continuation ? { continuation } : {}),
  };
}

function artistFromPage(
  artistId: string,
  page: ArtistPageLike,
  topSongs: unknown,
): ArtistDetails {
  const header = page.header ?? null;
  const title = textValue(header?.title);
  if (!title) {
    throw new AppError(
      502,
      'Artist response did not include a title',
      'YT_COLLECTION_FAILED',
    );
  }
  const artist: ArtistResult = {
    type: 'artist',
    id: artistId,
    title,
    subtitle: null,
    thumbnail: headerThumbnail(header),
  };
  const descriptionText = textValue(header?.description);

  const tracks = mapTrackItems(topSongs, { artists: [title] });

  const albums: AlbumResult[] = [];
  const seen = new Set<string>();
  for (const rawSection of rawItems(page.sections)) {
    if (!rawSection || typeof rawSection !== 'object') continue;
    const section = rawSection as {
      contents?: unknown;
    };
    for (const rawItem of rawItems(section.contents)) {
      const item = rawItem as SearchItemLike;
      if (textValue(item.item_type) !== 'album') continue;
      const album = mapAlbumSearchItem(item, { artists: [title] });
      if (!album || seen.has(album.id)) continue;
      seen.add(album.id);
      albums.push(album);
      if (albums.length >= 50) break;
    }
    if (albums.length >= 50) break;
  }

  return {
    artist,
    description: descriptionText
      ? descriptionText.slice(0, 2000)
      : null,
    tracks,
    albums,
  };
}

interface CachedEntry {
  value: unknown;
  expiresAt: number;
}

interface CollectionRuntimeState {
  cache: BoundedTtlCache<string, CachedEntry>;
  inflight: Map<string, Promise<unknown>>;
}

const collectionStates = new WeakMap<object, CollectionRuntimeState>();
const collectionStateSet = new Set<CollectionRuntimeState>();

function collectionStateFor(yt: object): CollectionRuntimeState {
  let state = collectionStates.get(yt);
  if (!state) {
    state = {
      cache: new BoundedTtlCache<string, CachedEntry>({
        maxEntries: COLLECTION_CACHE_MAX_ENTRIES,
        ttlMs: -1,
      }),
      inflight: new Map(),
    };
    collectionStates.set(yt, state);
    collectionStateSet.add(state);
  }
  return state;
}

function cloneEntityValue<T extends SearchEntity>(entity: T): T {
  return cloneEntity(entity) as T;
}

function cloneAlbumDetails(details: AlbumDetails): AlbumDetails {
  return {
    album: cloneEntityValue(details.album),
    tracks: details.tracks.map(cloneTrack),
  };
}

function clonePlaylistDetails(details: PlaylistDetails): PlaylistDetails {
  return {
    playlist: cloneEntityValue(details.playlist),
    tracks: details.tracks.map(cloneTrack),
    ...(details.continuation ? { continuation: details.continuation } : {}),
  };
}

function cloneArtistDetails(details: ArtistDetails): ArtistDetails {
  return {
    artist: cloneEntityValue(details.artist),
    description: details.description,
    tracks: details.tracks.map(cloneTrack),
    albums: details.albums.map((album) => cloneEntityValue(album)),
  };
}

async function runCachedCollection<T>(
  yt: object,
  cacheKey: string,
  signal: AbortSignal | undefined,
  ttlMs: number,
  clone: (value: T) => T,
  loader: () => Promise<T>,
): Promise<T> {
  const state = collectionStateFor(yt);
  if (ttlMs > 0) {
    const entry = state.cache.get(cacheKey);
    if (entry) {
      if (Date.now() < entry.expiresAt) {
        return clone(entry.value as T);
      }
      state.cache.delete(cacheKey);
    }
  }

  let inflight = state.inflight.get(cacheKey) as Promise<T> | undefined;
  if (!inflight) {
    const promise = loader();
    promise.catch(() => undefined);
    state.inflight.set(cacheKey, promise);
    if (ttlMs > 0) {
      void promise.then(
        (value) => {
          state.cache.set(cacheKey, {
            value,
            expiresAt: Date.now() + ttlMs,
          });
        },
        () => undefined,
      );
    }
    void promise.finally(() => {
      if (state.inflight.get(cacheKey) === promise) {
        state.inflight.delete(cacheKey);
      }
    });
    inflight = promise;
  }

  return clone(await awaitAbortable(inflight, signal));
}

function invalidIdError(kind: CollectionType): AppError {
  return new AppError(
    400,
    `Invalid ${kind} id`,
    'BAD_COLLECTION_ID',
  );
}

export interface CollectionOptions {
  signal?: AbortSignal;
  cacheTtlMs?: number;
}

export async function getAlbumDetails(
  yt: Innertube,
  albumIdInput: string,
  options: CollectionOptions = {},
): Promise<AlbumDetails> {
  if (!isValidAlbumId(albumIdInput)) throw invalidIdError('album');
  const albumId = albumIdInput.trim();
  const signal = options.signal;
  if (signal?.aborted) throw abortError();
  try {
    return await runCachedCollection(
      yt as object,
      `album:${albumId}`,
      signal,
      options.cacheTtlMs ?? 60_000,
      cloneAlbumDetails,
      async () => {
        const page = (await yt.music.getAlbum(
          albumId,
        )) as unknown as CollectionPageLike;
        return albumFromPage(albumId, page);
      },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_COLLECTION_FAILED',
      'Could not fetch album',
    );
  }
}

export async function getPlaylistDetails(
  yt: Innertube,
  playlistIdInput: string,
  options: CollectionOptions & { continuation?: string } = {},
): Promise<PlaylistDetails> {
  const playlistId = normalizePlaylistId(playlistIdInput);
  if (!playlistId) throw invalidIdError('playlist');
  const signal = options.signal;
  if (signal?.aborted) throw abortError();
  try {
    if (options.continuation) {
      prunePlaylistContinuations();
      const stored = playlistContinuations.get(options.continuation);
      if (
        !stored ||
        stored.playlistId !== playlistId ||
        typeof stored.page.getContinuation !== 'function'
      ) {
        throw new AppError(
          400,
          'Playlist continuation expired or is invalid',
          'BAD_CONTINUATION',
        );
      }
      const nextPage = await awaitAbortable(
        stored.page.getContinuation(),
        signal,
      );
      const tracks = mapTrackItems(nextPage.contents);
      const continuation = storePlaylistContinuation(
        nextPage,
        playlistId,
        stored.playlist,
      );
      return {
        playlist: cloneEntityValue(stored.playlist),
        tracks,
        ...(continuation ? { continuation } : {}),
      };
    }

    return await runCachedCollection(
      yt as object,
      `playlist:${playlistId}`,
      signal,
      options.cacheTtlMs ?? 60_000,
      clonePlaylistDetails,
      async () => {
        const page = (await yt.music.getPlaylist(
          playlistId,
        )) as unknown as CollectionPageLike;
        return playlistFromPage(playlistId, page);
      },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_COLLECTION_FAILED',
      'Could not fetch playlist',
    );
  }
}

export async function getArtistDetails(
  yt: Innertube,
  artistIdInput: string,
  options: CollectionOptions = {},
): Promise<ArtistDetails> {
  if (!isValidArtistId(artistIdInput)) throw invalidIdError('artist');
  const artistId = artistIdInput.trim();
  const signal = options.signal;
  if (signal?.aborted) throw abortError();
  try {
    return await runCachedCollection(
      yt as object,
      `artist:${artistId}`,
      signal,
      options.cacheTtlMs ?? 60_000,
      cloneArtistDetails,
      async () => {
        const page = (await yt.music.getArtist(
          artistId,
        )) as unknown as ArtistPageLike;
        let topSongs: unknown = [];
        if (typeof page.getAllSongs === 'function') {
          try {
            const shelf = await page.getAllSongs();
            topSongs = rawItems(shelf);
          } catch {
            topSongs = [];
          }
        }
        if (rawItems(topSongs).length === 0) {
          const sections = rawItems(page.sections) as {
            type?: unknown;
            title?: unknown;
            contents?: unknown;
          }[];
          const topShelf = sections.find(
            (section) =>
              textValue(section.type) === 'MusicShelf' &&
              textValue(section.title).toLowerCase() === 'top songs',
          );
          topSongs = rawItems(topShelf?.contents);
        }
        return artistFromPage(artistId, page, topSongs);
      },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_COLLECTION_FAILED',
      'Could not fetch artist',
    );
  }
}

export interface ResolvedCollectionTracks {
  tracks: Track[];
  truncated: boolean;
}

export async function resolveCollectionTracks(
  yt: Innertube,
  type: CollectionType,
  idInput: string,
  options: CollectionOptions & { maxTracks?: number } = {},
): Promise<ResolvedCollectionTracks> {
  const maxTracks = Math.max(
    1,
    Math.min(options.maxTracks ?? MAX_COLLECTION_QUEUE_TRACKS, MAX_COLLECTION_QUEUE_TRACKS),
  );
  const signal = options.signal;
  const cacheTtlMs = options.cacheTtlMs ?? 0;

  if (type === 'album') {
    const details = await getAlbumDetails(yt, idInput, { signal, cacheTtlMs });
    return {
      tracks: details.tracks.slice(0, maxTracks),
      truncated: details.tracks.length > maxTracks,
    };
  }
  if (type === 'artist') {
    const details = await getArtistDetails(yt, idInput, { signal, cacheTtlMs });
    return {
      tracks: details.tracks.slice(0, maxTracks),
      truncated: details.tracks.length > maxTracks,
    };
  }

  const playlistId = normalizePlaylistId(idInput);
  if (!playlistId) throw invalidIdError('playlist');
  if (signal?.aborted) throw abortError();

  try {
    let page = (await awaitAbortable(
      yt.music.getPlaylist(playlistId) as unknown as Promise<CollectionPageLike>,
      signal,
    )) as CollectionPageLike;
    const tracks: Track[] = [];
    let truncated = false;

    for (let pageCount = 0; pageCount < MAX_PLAYLIST_PAGES; pageCount += 1) {
      const pageTracks = mapTrackItems(page.contents);
      for (const track of pageTracks) {
        if (tracks.length >= maxTracks) {
          truncated = true;
          break;
        }
        tracks.push(track);
      }
      if (truncated) break;
      const hasMore =
        page.has_continuation === true &&
        typeof page.getContinuation === 'function';
      if (!hasMore) break;
      if (pageCount === MAX_PLAYLIST_PAGES - 1) {
        truncated = true;
        break;
      }
      page = await awaitAbortable(page.getContinuation!(), signal);
    }

    rememberTracks(yt as object, tracks);
    return { tracks, truncated };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapYouTubeError(
      error,
      'YT_COLLECTION_FAILED',
      'Could not fetch playlist',
    );
  }
}

/** @internal test helper */
export function clearCollectionCaches(): void {
  playlistContinuations.clear();
  for (const state of collectionStateSet) {
    state.cache.clear();
    state.inflight.clear();
  }
}
