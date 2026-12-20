import type { Hono } from 'hono';
import type { ZodType } from 'zod';

import { AppError, errorMessage } from '../errors.js';
import type { AppContext } from '../context.js';
import type { Track } from '../player/types.js';
import { getTrackInfo, searchTracksPage } from '../youtube/search.js';
import {
  addQueueBodySchema,
  formatZodError,
  indexParamSchema,
  isValidVideoId,
  jsonObjectSchema,
  moveQueueBodySchema,
  playBodySchema,
  searchQuerySchema,
  trackSchema,
} from '../validation.js';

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

  app.get('/api/queue', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/search', async (c) => {
    const parsed = parseWithSchema(
      searchQuerySchema,
      {
        q: c.req.query('q') ?? '',
        continuation: c.req.query('continuation') || undefined,
        limit: c.req.query('limit') || undefined,
      },
      'BAD_QUERY',
    );
    const yt = await requireYt(ctx);
    const { results, continuation } = await searchTracksPage(yt, parsed.q, {
      continuation: parsed.continuation,
      limit: parsed.limit,
      signal: c.req.raw.signal,
      cacheTtlMs: ctx.config.searchCacheTtlMs,
    });
    return jsonResponse({ results, ...(continuation ? { continuation } : {}) });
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
