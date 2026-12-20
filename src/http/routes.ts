import type { Hono } from 'hono';

import { AppError, errorMessage } from '../errors.js';
import type { AppContext } from '../context.js';
import type { Track } from '../player/types.js';
import { isValidVideoId } from '../player/session.js';
import { getTrackInfo, searchTracksPage } from '../youtube/search.js';
import {
  addQueueBodySchema,
  formatZodError,
  indexParamSchema,
  jsonObjectSchema,
  moveQueueBodySchema,
  parseTrackInput,
  playBodySchema,
  searchQuerySchema,
} from '../validation.js';

import { isAuthorized } from './auth.js';
import { jsonResponse } from './response.js';

const startedAt = Date.now();
const SERVICE_VERSION = '0.1.0';

type JsonObject = Record<string, unknown>;

function statePayload(ctx: AppContext) {
  return {
    ...ctx.session.getState(),
    currentTrack: ctx.session.getCurrentTrack() ?? null,
  };
}

async function readJsonValue(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) {
    throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
  }
}

async function readJsonObject(request: Request): Promise<JsonObject> {
  const body = await readJsonValue(request);
  const parsed = jsonObjectSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(400, 'Request body must be a JSON object', 'BAD_JSON');
  }
  return parsed.data;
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
    const ready = youtube.state === 'ready';
    return jsonResponse({
      ok: true,
      service: 'pear-audio-server',
      version: SERVICE_VERSION,
      authEnabled: Boolean(ctx.config.authToken),
      youtube,
      ffmpeg,
      stream: { audioPreference: ctx.config.audioPreference },
      current: ctx.session.getCurrentTrack() ?? null,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      readiness: {
        ready,
        checks: {
          youtube: youtube.state === 'ready' ? 'ok' : 'degraded',
          ffmpeg: ffmpeg ? 'ok' : 'optional-missing',
          state: 'ok',
        },
      },
    });
  });

  app.get('/api/state', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/queue', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/search', async (c) => {
    const parsed = searchQuerySchema.safeParse({
      q: c.req.query('q') ?? '',
      continuation: c.req.query('continuation') || undefined,
      limit: c.req.query('limit') || undefined,
    });
    if (!parsed.success) {
      throw new AppError(400, formatZodError(parsed.error), 'BAD_QUERY');
    }
    const yt = await requireYt(ctx);
    const { results, continuation } = await searchTracksPage(yt, parsed.data.q, {
      continuation: parsed.data.continuation,
      limit: parsed.data.limit,
    });
    return jsonResponse({ results, ...(continuation ? { continuation } : {}) });
  });

  app.post('/api/queue', async (c) => {
    const rawBody = await readJsonObject(c.req.raw);
    const parsed = addQueueBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AppError(400, formatZodError(parsed.error), 'BAD_TRACK');
    }
    const body = parsed.data;

    let track: Track | null = null;
    if (body.track !== undefined) {
      track = parseTrackInput(body.track);
      if (!track) {
        throw new AppError(
          400,
          'Provide a valid track object or videoId',
          'BAD_TRACK',
        );
      }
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
    const rawBody = await readJsonObject(c.req.raw);
    const parsed = moveQueueBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AppError(400, formatZodError(parsed.error), 'BAD_INDEX');
    }
    try {
      ctx.session.move(parsed.data.from, parsed.data.to);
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
    const parsed = indexParamSchema.safeParse(c.req.param('index'));
    if (!parsed.success) {
      throw new AppError(400, 'index must be a non-negative integer', 'BAD_INDEX');
    }
    try {
      ctx.session.removeAt(parsed.data);
    } catch (error) {
      handleRangeError(error);
    }
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/player/play', async (c) => {
    const rawText = await c.req.text();
    if (rawText.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
      }
      const objectBody = jsonObjectSchema.safeParse(body);
      if (!objectBody.success) {
        throw new AppError(400, 'Request body must be a JSON object', 'BAD_JSON');
      }
      const parsed = playBodySchema.safeParse(objectBody.data);
      if (!parsed.success) {
        throw new AppError(400, formatZodError(parsed.error), 'BAD_INDEX');
      }
      if (parsed.data.index !== undefined) {
        try {
          ctx.session.select(parsed.data.index, true);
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
