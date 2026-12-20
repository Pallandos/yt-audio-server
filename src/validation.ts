import { z } from 'zod';

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const jsonObjectSchema = z.record(z.string(), z.unknown());

export const videoIdSchema = z
  .string()
  .regex(VIDEO_ID_RE, 'Invalid videoId');

export const trackSchema = z.object({
  videoId: videoIdSchema,
  title: z
    .string()
    .trim()
    .min(1, 'Track title is required')
    .transform((value) => value.slice(0, 500)),
  artists: z
    .array(z.string())
    .optional()
    .transform((artists) => {
      const cleaned = (artists ?? [])
        .map((artist) => artist.trim())
        .filter(Boolean)
        .slice(0, 20);
      return cleaned.length > 0 ? cleaned : ['Unknown artist'];
    }),
  album: z
    .string()
    .nullable()
    .optional()
    .transform((album) => {
      const trimmed = album?.trim();
      return trimmed ? trimmed.slice(0, 500) : null;
    }),
  duration: z
    .number()
    .optional()
    .transform((duration) => {
      if (typeof duration !== 'number' || !Number.isFinite(duration)) return 0;
      return Math.max(0, Math.round(duration));
    }),
  thumbnail: z
    .string()
    .nullable()
    .optional()
    .transform((thumbnail) => {
      if (typeof thumbnail !== 'string' || !thumbnail.startsWith('http')) {
        return null;
      }
      return thumbnail;
    }),
});

/** Persisted/trusted tracks may have slightly looser shapes (e.g. no artists). */
export const storedTrackSchema = z.object({
  videoId: videoIdSchema,
  title: z.string().trim().min(1),
  artists: z
    .array(z.string())
    .optional()
    .transform((artists) => {
      const cleaned = (artists ?? [])
        .map((artist) => artist.trim())
        .filter(Boolean);
      return cleaned.length > 0 ? cleaned : ['Unknown artist'];
    }),
  album: z
    .string()
    .nullable()
    .optional()
    .transform((album) => {
      const trimmed = album?.trim();
      return trimmed ? trimmed : null;
    }),
  duration: z
    .number()
    .optional()
    .transform((duration) => {
      if (typeof duration !== 'number' || !Number.isFinite(duration)) return 0;
      return Math.max(0, Math.round(duration));
    }),
  thumbnail: z
    .string()
    .nullable()
    .optional()
    .transform((thumbnail) => {
      if (typeof thumbnail !== 'string' || !thumbnail.startsWith('http')) {
        return null;
      }
      return thumbnail;
    }),
});

export const persistedStateSchema = z.object({
  version: z.number().int().optional(),
  queue: z.array(z.unknown()).default([]),
  currentIndex: z.number().int().optional(),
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

export const searchQuerySchema = z.object({
  q: z.string().trim().min(1, 'Search query is required').max(200, 'Search query is too long'),
  continuation: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const indexParamSchema = z.coerce.number().int().min(0);

export function parseTrackInput(value: unknown): z.infer<typeof trackSchema> | null {
  const result = trackSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid request';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}
