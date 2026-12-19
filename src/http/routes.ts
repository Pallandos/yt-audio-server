import type { Hono } from 'hono';

import { AppError, errorMessage } from '../errors.js';
import type { AppContext } from '../context.js';
import type { Track } from '../player/types.js';
import { isValidVideoId } from '../player/session.js';
import { getTrackInfo, searchTracks } from '../youtube/search.js';

import { isAuthorized } from './auth.js';
import { jsonResponse } from './response.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statePayload(ctx: AppContext) {
  return {
    ...ctx.session.getState(),
    currentTrack: ctx.session.getCurrentTrack() ?? null,
  };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new AppError(400, 'Request body must be valid JSON', 'BAD_JSON');
  }
  if (!isRecord(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'BAD_JSON');
  }
  return body;
}

function parseIndex(raw: string, label: string): number {
  const index = Number(raw);
  if (!Number.isInteger(index) || index < 0) {
    throw new AppError(400, `${label} must be a non-negative integer`, 'BAD_INDEX');
  }
  return index;
}

function parseTrack(value: unknown): Track | null {
  if (!isRecord(value)) return null;
  if (!isValidVideoId(value.videoId)) return null;
  if (typeof value.title !== 'string' || !value.title.trim()) return null;

  const rawArtists = Array.isArray(value.artists) ? value.artists : [];
  const artists = rawArtists
    .filter((artist): artist is string => typeof artist === 'string')
    .map((artist) => artist.trim())
    .filter(Boolean);

  return {
    videoId: value.videoId,
    title: value.title.trim().slice(0, 500),
    artists: artists.length > 0 ? artists.slice(0, 20) : ['Unknown artist'],
    album:
      typeof value.album === 'string' && value.album.trim()
        ? value.album.trim().slice(0, 500)
        : null,
    duration:
      typeof value.duration === 'number' && Number.isFinite(value.duration)
        ? Math.max(0, Math.round(value.duration))
        : 0,
    thumbnail:
      typeof value.thumbnail === 'string' && value.thumbnail.startsWith('http')
        ? value.thumbnail
        : null,
  };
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
    return jsonResponse({
      ok: true,
      service: 'pear-audio-server',
      version: '0.1.0',
      authEnabled: Boolean(ctx.config.authToken),
      youtube: ctx.youtube.status(),
      ffmpeg: await ctx.ffmpegAvailable(),
      stream: { audioPreference: ctx.config.audioPreference },
      current: ctx.session.getCurrentTrack() ?? null,
    });
  });

  app.get('/api/state', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/queue', (c) => jsonResponse(statePayload(ctx)));

  app.get('/api/search', async (c) => {
    const query = c.req.query('q') ?? '';
    const yt = await requireYt(ctx);
    const results = await searchTracks(yt, query);
    return jsonResponse({ results });
  });

  app.post('/api/queue', async (c) => {
    const body = await readJsonBody(c.req.raw);
    let track = parseTrack(body.track);

    if (!track) {
      if (!isValidVideoId(body.videoId)) {
        throw new AppError(
          400,
          'Provide a valid track object or videoId',
          'BAD_TRACK',
        );
      }
      const yt = await requireYt(ctx);
      track = await getTrackInfo(yt, body.videoId);
    }

    ctx.session.addTrack(track, { playNext: body.playNext === true });
    return jsonResponse(statePayload(ctx));
  });

  app.post('/api/queue/move', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const from = Number(body.from);
    const to = Number(body.to);
    try {
      ctx.session.move(from, to);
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
    const index = parseIndex(c.req.param('index'), 'index');
    try {
      ctx.session.removeAt(index);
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
      if (isRecord(body) && body.index !== undefined) {
        const index = Number(body.index);
        if (!Number.isInteger(index)) {
          throw new AppError(400, 'index must be an integer', 'BAD_INDEX');
        }
        try {
          ctx.session.select(index, true);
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
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        };

        const onState = () => send('state', statePayload(ctx));
        ctx.session.on('change', onState);
        const heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(': ping\n\n'));
        }, 15_000);
        const abort = () => close();

        cleanup = () => {
          ctx.session.off('change', onState);
          clearInterval(heartbeat);
          c.req.raw.signal.removeEventListener('abort', abort);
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

  app.get('/api/stream/:videoId', async (c) => {
    const videoId = c.req.param('videoId');
    if (!isValidVideoId(videoId)) {
      throw new AppError(400, 'Invalid videoId', 'BAD_VIDEO_ID');
    }
    return await ctx.stream.open(videoId, c.req.header('range'));
  });
}
