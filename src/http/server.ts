import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import type { AppContext } from '../context.js';
import { AppError } from '../errors.js';
import { attachNextTrackPrefetch } from '../player/prefetch.js';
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

interface StaticAsset {
  contentType: string;
  body: Buffer;
  hash: string;
  etag: string;
  gzip?: Buffer;
}

function assetHash(body: Buffer): string {
  return createHash('sha256').update(body).digest('base64url').slice(0, 16);
}

function loadAsset(
  webDir: string,
  fileName: string,
  contentType: string,
): StaticAsset | null {
  try {
    const body = readFileSync(join(webDir, fileName));
    const hash = assetHash(body);
    return {
      contentType,
      body,
      hash,
      etag: `"${hash}"`,
    };
  } catch {
    return null;
  }
}

function versionedIndexHtml(
  html: string,
  appHash: string | null,
  styleHash: string | null,
): string {
  let output = html;
  if (styleHash) {
    output = output.replace(
      /href="\/style\.css(?:\?[^"]*)?"/g,
      `href="/style.css?v=${styleHash}"`,
    );
  }
  if (appHash) {
    output = output.replace(
      /src="\/app\.js(?:\?[^"]*)?"/g,
      `src="/app.js?v=${appHash}"`,
    );
  }
  return output;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((part) => part.trim())
    .some((candidate) => {
      if (candidate === '*') return true;
      const normalized = candidate.startsWith('W/')
        ? candidate.slice(2)
        : candidate;
      return normalized === etag;
    });
}

function serveAsset(
  request: Request,
  asset: StaticAsset,
  options: { versioned: boolean },
): Response {
  const cacheControl = options.versioned
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  const headers = new Headers({
    'Cache-Control': cacheControl,
    ETag: asset.etag,
    Vary: 'Accept-Encoding',
  });

  if (etagMatches(request.headers.get('if-none-match'), asset.etag)) {
    return new Response(null, { status: 304, headers });
  }

  headers.set('Content-Type', asset.contentType);
  const acceptEncoding = request.headers.get('accept-encoding') ?? '';
  let body: Buffer | Uint8Array = asset.body;
  if (/\bgzip\b/i.test(acceptEncoding)) {
    asset.gzip ??= gzipSync(asset.body);
    body = asset.gzip;
    headers.set('Content-Encoding', 'gzip');
  }
  headers.set('Content-Length', String(body.byteLength));

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(new Uint8Array(body), { status: 200, headers });
}

export function createApp(ctx: AppContext): Hono {
  const app = new Hono();
  const webDir = resolveWebDir();
  const appAsset = loadAsset(
    webDir,
    'app.js',
    'text/javascript; charset=utf-8',
  );
  const styleAsset = loadAsset(webDir, 'style.css', 'text/css; charset=utf-8');
  const rawIndex = (() => {
    try {
      return readFileSync(join(webDir, 'index.html'), 'utf8');
    } catch {
      return null;
    }
  })();
  const indexAsset = rawIndex
    ? (() => {
        const body = Buffer.from(
          versionedIndexHtml(
            rawIndex,
            appAsset?.hash ?? null,
            styleAsset?.hash ?? null,
          ),
          'utf8',
        );
        const hash = assetHash(body);
        return {
          contentType: 'text/html; charset=utf-8',
          body,
          hash,
          etag: `"${hash}"`,
        } satisfies StaticAsset;
      })()
    : null;

  if (
    typeof (ctx.stream as { prepare?: unknown } | undefined)?.prepare ===
    'function'
  ) {
    const prefetch = attachNextTrackPrefetch(ctx.session, ctx.stream);
    ctx.shutdown?.register(prefetch.dispose);
  }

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

  app.get('/', (c) => {
    if (!indexAsset) {
      return new Response('Web UI not found', { status: 500 });
    }
    return serveAsset(c.req.raw, indexAsset, { versioned: false });
  });

  app.get('/app.js', (c) => {
    if (!appAsset) return new Response('Not found', { status: 404 });
    return serveAsset(c.req.raw, appAsset, {
      versioned: c.req.query('v') === appAsset.hash,
    });
  });

  app.get('/style.css', (c) => {
    if (!styleAsset) return new Response('Not found', { status: 404 });
    return serveAsset(c.req.raw, styleAsset, {
      versioned: c.req.query('v') === styleAsset.hash,
    });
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
