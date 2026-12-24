import type { Track } from '../player/types.js';
import {
  isValidAlbumId,
  isValidArtistId,
  isValidVideoId,
  normalizePlaylistId,
} from '../validation.js';

export type SearchType = 'song' | 'album' | 'playlist' | 'artist';
export type EntitySearchType = Exclude<SearchType, 'song'>;

export interface AlbumResult {
  type: 'album';
  id: string;
  title: string;
  artists: string[];
  year: string | null;
  trackCount: number | null;
  thumbnail: string | null;
}

export interface PlaylistResult {
  type: 'playlist';
  id: string;
  title: string;
  author: string | null;
  trackCount: number | null;
  thumbnail: string | null;
}

export interface ArtistResult {
  type: 'artist';
  id: string;
  title: string;
  subtitle: string | null;
  thumbnail: string | null;
}

export type SearchEntity = AlbumResult | PlaylistResult | ArtistResult;

export interface ThumbLike {
  url?: unknown;
  width?: unknown;
  height?: unknown;
}

export interface SearchItemLike {
  id?: unknown;
  title?: unknown;
  name?: unknown;
  duration?: { seconds?: number; text?: string };
  artists?: { name?: unknown }[];
  authors?: { name?: unknown }[];
  author?: { name?: unknown };
  album?: { name?: unknown } | null;
  thumbnails?: ThumbLike[];
  thumbnail?: { contents?: ThumbLike[]; url?: unknown } | ThumbLike[] | null;
  subtitle?: unknown;
  year?: unknown;
  item_count?: unknown;
  song_count?: unknown;
  item_type?: unknown;
  endpoint?: { payload?: { browseId?: unknown; videoId?: unknown } } | null;
}

export interface TrackDefaults {
  artists?: readonly string[];
  album?: string | null;
  thumbnail?: string | null;
}

function looksLikeObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

export function textValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (!looksLikeObject(value)) return '';
  if (typeof value.text === 'string') return value.text.trim();
  const toString = value.toString;
  if (typeof toString === 'function' && toString !== Object.prototype.toString) {
    try {
      const text = toString.call(value);
      if (typeof text === 'string' && text !== '[object Object]') {
        return text.trim();
      }
    } catch {
      // Ignore objects with a throwing toString implementation.
    }
  }
  return '';
}

export function pickThumbnail(
  item: Pick<SearchItemLike, 'thumbnails' | 'thumbnail'>,
): string | null {
  const candidates: ThumbLike[] = [];
  if (Array.isArray(item.thumbnails)) candidates.push(...item.thumbnails);
  if (Array.isArray(item.thumbnail)) {
    candidates.push(...item.thumbnail);
  } else if (looksLikeObject(item.thumbnail)) {
    if (Array.isArray(item.thumbnail.contents)) {
      candidates.push(...item.thumbnail.contents);
    } else if (typeof item.thumbnail.url === 'string') {
      candidates.push({ url: item.thumbnail.url });
    }
  }
  const usable = candidates
    .map((thumb) => ({
      url: textValue(thumb?.url),
      width: typeof thumb?.width === 'number' && Number.isFinite(thumb.width)
        ? thumb.width
        : 0,
    }))
    .filter((thumb) => Boolean(thumb.url));
  usable.sort((a, b) => b.width - a.width);
  return usable[0]?.url ?? null;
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

function artistNamesFromList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((artist) => textValue(looksLikeObject(artist) ? artist.name : artist))
    .filter(Boolean);
}

function extractArtists(item: SearchItemLike): string[] {
  const fromArtists = artistNamesFromList(item.artists);
  if (fromArtists.length > 0) return fromArtists;
  const fromAuthors = artistNamesFromList(item.authors);
  if (fromAuthors.length > 0) return fromAuthors;
  const authorName = textValue(
    looksLikeObject(item.author) ? item.author.name : undefined,
  );
  return authorName ? [authorName] : [];
}

function parseYear(value: unknown): string | null {
  const text = textValue(value);
  const match = text.match(/\b(?:19|20)\d{2}\b/);
  return match ? match[0] : null;
}

function parseTrackCount(value: unknown): number | null {
  const text = textValue(value);
  const match = text.match(/(\d[\d,]*)\s+(?:songs?|tracks?)\b/i);
  if (!match) return null;
  const count = Number.parseInt(match[1]!.replace(/,/g, ''), 10);
  return Number.isFinite(count) ? count : null;
}

function rawEntityId(item: SearchItemLike): string {
  return (
    textValue(item.id) ||
    textValue(
      looksLikeObject(item.endpoint?.payload)
        ? item.endpoint.payload.browseId
        : undefined,
    )
  );
}

export function mapAlbumSearchItem(
  item: SearchItemLike,
  defaults: { artists?: readonly string[]; thumbnail?: string | null } = {},
): AlbumResult | null {
  if (!looksLikeObject(item)) return null;
  const rawId = rawEntityId(item);
  if (!isValidAlbumId(rawId)) return null;
  const title = textValue(item.title) || textValue(item.name);
  if (!title) return null;
  const artists = extractArtists(item);
  const fallbackArtists = (defaults.artists ?? []).map((name) => name.trim()).filter(Boolean);
  const subtitle = textValue(item.subtitle);
  return {
    type: 'album',
    id: rawId.trim(),
    title,
    artists: artists.length > 0 ? artists : fallbackArtists,
    year: parseYear(item.year) ?? parseYear(subtitle),
    trackCount:
      parseTrackCount(item.song_count) ??
      parseTrackCount(item.item_count) ??
      parseTrackCount(subtitle),
    thumbnail: pickThumbnail(item) ?? defaults.thumbnail ?? null,
  };
}

export function mapPlaylistSearchItem(item: SearchItemLike): PlaylistResult | null {
  if (!looksLikeObject(item)) return null;
  const id = normalizePlaylistId(rawEntityId(item));
  if (!id) return null;
  const title = textValue(item.title) || textValue(item.name);
  if (!title) return null;
  const authorNames = extractArtists(item);
  const subtitle = textValue(item.subtitle);
  return {
    type: 'playlist',
    id,
    title,
    author: authorNames[0] ?? null,
    trackCount: parseTrackCount(item.item_count) ?? parseTrackCount(subtitle),
    thumbnail: pickThumbnail(item),
  };
}

export function mapArtistSearchItem(item: SearchItemLike): ArtistResult | null {
  if (!looksLikeObject(item)) return null;
  const rawId = rawEntityId(item);
  if (!isValidArtistId(rawId)) return null;
  const title = textValue(item.title) || textValue(item.name);
  if (!title) return null;
  const rawSubtitle = textValue(item.subtitle);
  const parts = rawSubtitle
    .split('•')
    .map((part) => part.trim())
    .filter(Boolean);
  const subtitleParts = parts.filter((part) => part.toLowerCase() !== 'artist');
  const subtitle =
    subtitleParts.length > 0
      ? subtitleParts.join(' • ')
      : rawSubtitle && rawSubtitle.toLowerCase() !== 'artist'
        ? rawSubtitle
        : null;
  return {
    type: 'artist',
    id: rawId.trim(),
    title,
    subtitle,
    thumbnail: pickThumbnail(item),
  };
}

export function mapSearchEntity(
  item: SearchItemLike,
  type: EntitySearchType,
): SearchEntity | null {
  if (type === 'album') return mapAlbumSearchItem(item);
  if (type === 'playlist') return mapPlaylistSearchItem(item);
  return mapArtistSearchItem(item);
}

export function mapSearchItem(
  item: SearchItemLike,
  defaults: TrackDefaults = {},
): Track | null {
  if (!item || typeof item !== 'object') return null;
  const videoId = typeof item.id === 'string' ? item.id.trim() : item.id;
  if (!isValidVideoId(videoId)) return null;
  const title = textValue(item.title);
  if (!title) return null;

  const artists = extractArtists(item);
  const fallbackArtists = (defaults.artists ?? [])
    .map((artist) => artist.trim())
    .filter(Boolean);
  const albumName = textValue(
    looksLikeObject(item.album) ? item.album.name : undefined,
  );

  return {
    videoId: videoId as string,
    title,
    artists:
      artists.length > 0
        ? artists
        : fallbackArtists.length > 0
          ? fallbackArtists
          : ['Unknown artist'],
    album: albumName || defaults.album?.trim() || null,
    duration: parseDurationSeconds(item.duration),
    thumbnail: pickThumbnail(item) ?? defaults.thumbnail ?? null,
  };
}

export function cloneTrack(track: Track): Track {
  return { ...track, artists: [...track.artists] };
}

export function cloneEntity(entity: SearchEntity): SearchEntity {
  if (entity.type === 'album') {
    return { ...entity, artists: [...entity.artists] };
  }
  return { ...entity };
}
