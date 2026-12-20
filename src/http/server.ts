import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import type { AppContext } from '../context.js';
import { AppError } from '../errors.js';
import { logger } from '../util/logger.js';

import { jsonResponse } from './response.js';
import { registerApiRoutes } from './routes.js';

export function resolveWebDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../web'),
    resolve(here, '../../src/web'),
  ];
  return (
    candidates.find((candidate) =>
      existsSync(join(candidate, 'index.html')),
    ) ?? candidates[0]!
  );
}

function serveStaticFile(
  filePath: string,
  contentType: string,
): Response | null {
  try {
    const body = readFileSync(filePath, 'utf8');
    return new Response(body, {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
      },
    });
  } catch {
    return null;
  }
}

export function createApp(ctx: AppContext): Hono {
  const app = new Hono();
  const webDir = resolveWebDir();

  app.use('*', async (c, next) => {
    const startedAt = performance.now();
    const requestId = randomUUID().slice(0, 8);
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    let errorStatus: number | undefined;
    try {
      await next();
    } catch (error) {
      if (error instanceof AppError) {
        errorCode = error.code;
        errorMessage = error.message;
        errorStatus = error.status;
      } else if (error instanceof HTTPException) {
        errorCode = `HTTP_${error.status}`;
        errorStatus = error.status;
      } else {
        errorCode = 'INTERNAL_ERROR';
        errorStatus = 500;
      }
      throw error;
    } finally {
      const status = errorStatus ?? c.res?.status ?? 500;
      logger.info('http_request', {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status,
        durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      });
    }
  });

  app.onError((error, c) => {
    if (error instanceof AppError) {
      return jsonResponse(
        {
          error: {
            code: error.code,
            message: error.message,
          },
        },
        error.status,
      );
    }

    logger.error('Unhandled request error', {
      method: c.req.method,
      path: c.req.path,
      error: error instanceof Error ? error : String(error),
    });
    return jsonResponse(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      },
      500,
    );
  });

  app.get('/', () => {
    return (
      serveStaticFile(
        join(webDir, 'index.html'),
        'text/html; charset=utf-8',
      ) ??
      new Response('Web UI not found', { status: 500 })
    );
  });

  app.get('/app.js', () => {
    return (
      serveStaticFile(
        join(webDir, 'app.js'),
        'text/javascript; charset=utf-8',
      ) ?? new Response('Not found', { status: 404 })
    );
  });

  app.get('/style.css', () => {
    return (
      serveStaticFile(join(webDir, 'style.css'), 'text/css; charset=utf-8') ??
      new Response('Not found', { status: 404 })
    );
  });

  app.get('/favicon.ico', (c) => c.body(null, 204));

  registerApiRoutes(app, ctx);

  return app;
}

export function startServer(ctx: AppContext): ServerType {
  const app = createApp(ctx);
  return serve(
    {
      fetch: app.fetch,
      port: ctx.config.port,
      hostname: ctx.config.host,
    },
    (info) => {
      const host = ctx.config.host === '0.0.0.0' ? 'localhost' : ctx.config.host;
      logger.info('Server listening', {
        url: `http://${host}:${info.port}`,
        boundTo: `${ctx.config.host}:${ctx.config.port}`,
      });
      if (!ctx.config.authToken) {
        logger.info(
          'No AUTH_TOKEN configured. Use a trusted network or set AUTH_TOKEN before exposing this server.',
        );
      }
    },
  );
}
