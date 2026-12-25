import { z } from 'zod';

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export const jsonObjectSchema = z.record(z.string(), z.unknown());

export const videoIdSchema = z
  .string()
  .regex(VIDEO_ID_PATTERN, 'Invalid videoId');

export function isValidVideoId(value: unknown): value is string {
  return videoIdSchema.safeParse(value).success;
}

const artistsSchema = z
  .array(z.string())
  .optional()
  .transform((artists) => {
    const cleaned = (artists ?? [])
      .map((artist) => artist.trim())
      .filter(Boolean)
      .slice(0, 20);
    return cleaned.length > 0 ? cleaned : ['Unknown artist'];
  });

const albumSchema = z
  .string()
  .nullable()
  .optional()
  .transform((album) => {
    const trimmed = album?.trim();
    return trimmed ? trimmed.slice(0, 500) : null;
  });

const durationSchema = z
  .number()
  .optional()
  .transform((duration) => {
    if (typeof duration !== 'number' || !Number.isFinite(duration)) return 0;
    return Math.max(0, Math.round(duration));
  });

const thumbnailSchema = z
  .string()
  .nullable()
  .optional()
  .transform((thumbnail) => {
    if (typeof thumbnail !== 'string' || !thumbnail.startsWith('http')) {
      return null;
    }
    return thumbnail;
  });

/** Shared by API input, stored queue rows and migrated snapshots. */
export const trackSchema = z.object({
  videoId: videoIdSchema,
  title: z
    .string()
    .trim()
    .min(1, 'Track title is required')
    .transform((value) => value.slice(0, 500)),
  artists: artistsSchema,
  album: albumSchema,
  duration: durationSchema,
  thumbnail: thumbnailSchema,
});

export const persistedStateSchema = z.object({
  version: z.number().int().optional(),
  queue: z.array(z.unknown()).default([]),
  currentIndex: z.number().int().optional(),
  currentTime: z.number().optional(),
});

export const stateSyncBodySchema = z.object({
  queue: z.array(trackSchema).max(1000),
  currentIndex: z.number().int(),
  isPlaying: z.boolean().optional(),
  currentTime: z.number().finite().optional(),
});

export const addQueueBodySchema = z.object({
  track: z.unknown().optional(),
  videoId: z.unknown().optional(),
  playNext: z.boolean().optional(),
});

export const moveQueueBodySchema = z.object({
  from: z.number().int(),
  to: z.number().int(),
});

export const playBodySchema = z.object({
  index: z.number().int().optional(),
});

export const searchTypeSchema = z.enum(['song', 'album', 'playlist', 'artist']);
export const collectionTypeSchema = z.enum(['album', 'playlist', 'artist']);

export const searchQuerySchema = z.object({
  q: z.string().trim().min(1, 'Search query is required').max(200, 'Search query is too long'),
  type: searchTypeSchema.default('song'),
  continuation: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const collectionBodySchema = z.object({
  type: collectionTypeSchema,
  id: z.string().trim().min(1, 'Collection id is required').max(200),
  playNow: z.boolean().optional(),
});

const ALBUM_ID_PATTERN = /^MPR[A-Za-z0-9_-]{4,96}$/;
const ARTIST_ID_PATTERN = /^UC[A-Za-z0-9_-]{10,64}$/;
const PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{10,120}$/;

export function isValidAlbumId(value: unknown): value is string {
  return typeof value === 'string' && ALBUM_ID_PATTERN.test(value.trim());
}

export function isValidArtistId(value: unknown): value is string {
  return typeof value === 'string' && ARTIST_ID_PATTERN.test(value.trim());
}

export function normalizePlaylistId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let id = value.trim();
  if (id.startsWith('VL')) id = id.slice(2);
  return PLAYLIST_ID_PATTERN.test(id) ? id : null;
}

export const indexParamSchema = z.coerce.number().int().min(0);

export function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid request';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}
