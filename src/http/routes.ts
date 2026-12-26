import type { Hono } from 'hono';
import type { ZodType } from 'zod';

import { AppError, errorMessage } from '../errors.js';
import type { AppContext } from '../context.js';
import type { Track } from '../player/types.js';
import {
  MAX_COLLECTION_QUEUE_TRACKS,
  getAlbumDetails,
  getArtistDetails,
  getPlaylistDetails,
  resolveCollectionTracks,
} from '../youtube/collections.js';
import {
  getTrackInfo,
  searchEntitiesPage,
  searchTracksPage,
} from '../youtube/search.js';
import {
  addQueueBodySchema,
  collectionBodySchema,
  formatZodError,
  indexParamSchema,
  isValidVideoId,
  jsonObjectSchema,
  moveQueueBodySchema,
  playBodySchema,
  searchQuerySchema,
  stateSyncBodySchema,
  trackSchema,
} from '../validation.js';

import { fetchArtwork } from './artwork.js';
import { isAuthorized } from './auth.js';
import { buildHealthPayload } from './health.js';
import { jsonResponse } from './response.js';

const startedAt = Date.now();

type JsonObject = Record<string, unknown>;

function statePayload(ctx: AppContext) {
  return {
    ...ctx.session.getState(),
    currentTrack: ctx.session.getCurrentTrack() ?? null,
  };
}

function parseWithSchema<T>(
  schema: ZodType<T>,
  value: unknown,
  code: string,
  customMessage?: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(400, customMessage ?? formatZodError(parsed.error), code);
  }
  return parsed.data;
}

function parseJsonObjectText(text: string): JsonObject {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
  }
  return parseWithSchema(
    jsonObjectSchema,
    body,
    'BAD_JSON',
    'Request body must be a JSON object',
  );
}

async function readJsonObject(request: Request): Promise<JsonObject> {
  const text = await request.text();
  if (!text.trim()) {
    throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
  }
  return parseJsonObjectText(text);
}

async function readOptionalJsonObject(
  request: Request,
): Promise<JsonObject | null> {
  const text = await request.text();
  if (!text.trim()) return null;
  return parseJsonObjectText(text);
}

async function requireYt(ctx: AppContext) {
  try {
    return (await ctx.youtube.ready()).yt;
  } catch (error) {
    throw new AppError(
      503,
      `YouTube client is unavailable: ${errorMessage(error)}`,
      'YT_UNAVAILABLE',
      { cause: error },
    );
  }
}

function handleRangeError(error: unknown): never {
  if (error instanceof RangeError) {
    throw new AppError(400, error.message, 'BAD_INDEX');
  }
  throw error;
}

export function registerApiRoutes(app: Hono, ctx: AppContext): void {
  app.use('/api/*', async (c, next) => {
    const authorized = isAuthorized(
      ctx.config.authToken,
      c.req.header('authorization'),
      c.req.query('token'),
    );
    if (!authorized) {
      return jsonResponse(
        {
          error: {
            code: 'UNAUTHORIZED',
            message: 'Missing or invalid token',
          },
        },
        401,
      );
    }
    await next();
  });

  app.get('/api/health', async () => {
    const youtube = ctx.youtube.status();
    const ffmpeg = await ctx.ffmpegAvailable();
    return jsonResponse(
      buildHealthPayload({
        youtube,
        ffmpeg,
        authEnabled: Boolean(ctx.config.authToken),
        audioPreference: ctx.config.audioPreference,
        state: ctx.session.getState(),
        currentTrack: ctx.session.getCurrentTrack() ?? null,
        startedAt,
        streamStats:
          typeof ctx.stream?.stats === 'function'
            ? ctx.stream.stats()
            : undefined,
      }),
    );
  });

  app.get('/api/state', (c) => jsonResponse(statePayload(ctx)));

  app.post('/api/state/sync', async (c) => {
    const body = parseWithSchema(
      stateSyncBodySchema,
      await readJsonObject(c.req.raw),
      'BAD_STATE',
    );
    try {
      ctx.session.syncSnapshot({
        queue: body.queue,
        currentIndex: body.currentIndex,
        isPlaying: body.isPlaying,
        ...(body.currentTime !== undefined ? { currentTime: body.currentTime } : {}),
      });
    } catch (error) {
      if (error instanceof RangeError) {
        throw new AppError(400, error.message, 'BAD_STATE');
      }
      throw error;
    }
    return jsonResponse(statePayload(ctx));
  });

  app.get('/api/queue', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/search', async (c) => {
    const parsed = parseWithSchema(
      searchQuerySchema,
      {
        q: c.req.query('q') ?? '',
        type: c.req.query('type') || undefined,
        continuation: c.req.query('continuation') || undefined,
        limit: c.req.query('limit') || undefined,
      },
      'BAD_QUERY',
    );
    const yt = await requireYt(ctx);
    if (parsed.type === 'song') {
      const { results, continuation } = await searchTracksPage(yt, parsed.q, {
        continuation: parsed.continuation,
        limit: parsed.limit,
        signal: c.req.raw.signal,
        cacheTtlMs: ctx.config.searchCacheTtlMs,
      });
      return jsonResponse({ results, ...(continuation ? { continuation } : {}) });
    }
    const { results, continuation } = await searchEntitiesPage(yt, parsed.q, {
      type: parsed.type,
      continuation: parsed.continuation,
      limit: parsed.limit,
      signal: c.req.raw.signal,
      cacheTtlMs: ctx.config.searchCacheTtlMs,
    });
    return jsonResponse({ results, ...(continuation ? { continuation } : {}) });
  });

  app.get('/api/albums/:id', async (c) => {
    const yt = await requireYt(ctx);
    const details = await getAlbumDetails(yt, c.req.param('id'), {
      signal: c.req.raw.signal,
      cacheTtlMs: ctx.config.searchCacheTtlMs,
    });
    return jsonResponse(details);
  });

  app.get('/api/playlists/:id', async (c) => {
    const yt = await requireYt(ctx);
    const details = await getPlaylistDetails(yt, c.req.param('id'), {
      continuation: c.req.query('continuation') || undefined,
      signal: c.req.raw.signal,
      cacheTtlMs: ctx.config.searchCacheTtlMs,
    });
    return jsonResponse(details);
  });

  app.get('/api/artists/:id', async (c) => {
    const yt = await requireYt(ctx);
    const details = await getArtistDetails(yt, c.req.param('id'), {
      signal: c.req.raw.signal,
      cacheTtlMs: ctx.config.searchCacheTtlMs,
    });
    return jsonResponse(details);
  });

  app.post('/api/collections/tracks', async (c) => {
    const body = parseWithSchema(
      collectionBodySchema,
      await readJsonObject(c.req.raw),
      'BAD_COLLECTION',
    );
    const yt = await requireYt(ctx);
    const { tracks, truncated } = await resolveCollectionTracks(
      yt,
      body.type,
      body.id,
      {
        signal: c.req.raw.signal,
        maxTracks: MAX_COLLECTION_QUEUE_TRACKS,
      },
    );
    if (tracks.length === 0) {
      throw new AppError(
        422,
        'Collection has no playable tracks',
        'EMPTY_COLLECTION',
      );
    }
    return jsonResponse({ tracks, truncated });
  });

  app.get('/api/artwork', async (c) => {
    const { bytes, contentType } = await fetchArtwork(c.req.query('url'), {
      signal: c.req.raw.signal,
    });
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  });

  app.post('/api/queue/collection', async (c) => {
    const body = parseWithSchema(
      collectionBodySchema,
      await readJsonObject(c.req.raw),
      'BAD_COLLECTION',
    );
    const yt = await requireYt(ctx);
    const { tracks, truncated } = await resolveCollectionTracks(
      yt,
      body.type,
      body.id,
      {
        signal: c.req.raw.signal,
        maxTracks: MAX_COLLECTION_QUEUE_TRACKS,
      },
    );
    if (tracks.length === 0) {
      throw new AppError(
        422,
        'Collection has no playable tracks',
        'EMPTY_COLLECTION',
      );
    }
    const state = ctx.session.addTracks(tracks, { playNow: body.playNow === true });
    return jsonResponse({
      ...state,
      currentTrack: ctx.session.getCurrentTrack() ?? null,
      addedCount: tracks.length,
      truncated,
    });
  });

  app.post('/api/queue', async (c) => {
    const body = parseWithSchema(
      addQueueBodySchema,
      await readJsonObject(c.req.raw),
      'BAD_TRACK',
    );

    let track: Track;
    if (body.track !== undefined) {
      track = parseWithSchema(
        trackSchema,
        body.track,
        'BAD_TRACK',
        'Provide a valid track object or videoId',
      );
    } else if (isValidVideoId(body.videoId)) {
      const yt = await requireYt(ctx);
      track = await getTrackInfo(yt, body.videoId);
    } else {
      throw new AppError(
        400,
        'Provide a valid track object or videoId',
        'BAD_TRACK',
      );
    }

    ctx.session.addTrack(track, { playNext: body.playNext === true });
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/queue/move', async (c) => {
    const body = parseWithSchema(
      moveQueueBodySchema,
      await readJsonObject(c.req.raw),
      'BAD_INDEX',
    );
    try {
      ctx.session.move(body.from, body.to);
    } catch (error) {
      handleRangeError(error);
    }
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/queue/clear', (c) => {
    ctx.session.clear();
    return jsonResponse(statePayload(ctx));
  });

  app.delete('/api/queue/:index', (c) => {
    const index = parseWithSchema(
      indexParamSchema,
      c.req.param('index'),
      'BAD_INDEX',
      'index must be a non-negative integer',
    );
    try {
      ctx.session.removeAt(index);
    } catch (error) {
      handleRangeError(error);
    }
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/play', async (c) => {
    const body = await readOptionalJsonObject(c.req.raw);
    if (body !== null) {
      const parsed = parseWithSchema(playBodySchema, body, 'BAD_INDEX');
      if (parsed.index !== undefined) {
        try {
          ctx.session.select(parsed.index, true);
        } catch (error) {
          handleRangeError(error);
        }
        return jsonResponse(statePayload(ctx));
      }
    }
    ctx.session.setPlaying(true);
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/pause', (c) => {
    ctx.session.setPlaying(false);
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/next', (c) => {
    ctx.session.next(true);
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/previous', (c) => {
    ctx.session.previous(true);
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/ended', (c) => {
    ctx.session.next(true);
    return jsonResponse(statePayload(ctx));
  });

  app.get('/api/events', (c) => {
    const encoder = new TextEncoder();
    let cleanup = () => undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            close();
          }
        };

        const onState = () => send('state', statePayload(ctx));
        ctx.session.on('change', onState);
        const heartbeat = setInterval(() => {
          if (!closed) {
            try {
              controller.enqueue(encoder.encode(': ping\n\n'));
            } catch {
              close();
            }
          }
        }, 15_000);
        heartbeat.unref?.();
        const abort = () => close();

        const unregisterShutdown = ctx.shutdown?.register(close);
        cleanup = () => {
          ctx.session.off('change', onState);
          clearInterval(heartbeat);
          c.req.raw.signal.removeEventListener('abort', abort);
          unregisterShutdown?.();
        };

        c.req.raw.signal.addEventListener('abort', abort);
        send('state', statePayload(ctx));
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  });

  app.on(['GET', 'HEAD'], '/api/stream/:videoId', async (c) => {
    const videoId = c.req.param('videoId');
    if (!isValidVideoId(videoId)) {
      throw new AppError(400, 'Invalid videoId', 'BAD_VIDEO_ID');
    }
    return await ctx.stream.open(videoId, c.req.header('range'), {
      method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
      signal: c.req.raw.signal,
    });
  });
}
