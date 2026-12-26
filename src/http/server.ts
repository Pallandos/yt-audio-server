import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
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

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function contentTypeFor(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const extension = dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
  return CONTENT_TYPES[extension] ?? 'application/octet-stream';
}

function isCompressible(contentType: string): boolean {
  return /^(text\/|application\/(?:json|manifest\+json|javascript|xml)|image\/svg)/i.test(
    contentType,
  );
}

function makeAsset(body: Buffer, contentType: string): StaticAsset {
  const hash = assetHash(body);
  return {
    contentType,
    body,
    hash,
    etag: `"${hash}"`,
  };
}

function loadAsset(
  webDir: string,
  fileName: string,
  contentType: string,
): StaticAsset | null {
  try {
    return makeAsset(readFileSync(join(webDir, fileName)), contentType);
  } catch {
    return null;
  }
}

function listWebFiles(webDir: string, current = webDir): string[] {
  const files: string[] = [];
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const fullPath = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...listWebFiles(webDir, fullPath));
    } else if (entry.isFile()) {
      files.push(relative(webDir, fullPath).split(sep).join('/'));
    }
  }
  return files;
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
  options: { versioned: boolean; headers?: Record<string, string> },
): Response {
  const cacheControl = options.versioned
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  const headers = new Headers({
    'Cache-Control': cacheControl,
    ETag: asset.etag,
    Vary: 'Accept-Encoding',
    ...(options.headers ?? {}),
  });

  if (etagMatches(request.headers.get('if-none-match'), asset.etag)) {
    return new Response(null, { status: 304, headers });
  }

  headers.set('Content-Type', asset.contentType);
  const acceptEncoding = request.headers.get('accept-encoding') ?? '';
  let body: Buffer | Uint8Array = asset.body;
  if (/\bgzip\b/i.test(acceptEncoding) && isCompressible(asset.contentType)) {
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
  const staticAssets = new Map<string, StaticAsset>();
  for (const fileName of listWebFiles(webDir)) {
    if (fileName === 'index.html' || fileName === 'sw.js') continue;
    const asset = loadAsset(webDir, fileName, contentTypeFor(fileName));
    if (asset) staticAssets.set(`/${fileName}`, asset);
  }
  const appAsset = staticAssets.get('/app.js') ?? null;
  const styleAsset = staticAssets.get('/style.css') ?? null;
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
        return makeAsset(body, 'text/html; charset=utf-8');
      })()
    : null;
  const rawSwTemplate = (() => {
    try {
      return readFileSync(join(webDir, 'sw.js'), 'utf8');
    } catch {
      return null;
    }
  })();
  const webVersion = (() => {
    const hash = createHash('sha256');
    const entries = Array.from(staticAssets.entries())
      .map(([publicPath, asset]) => [publicPath, asset.hash] as const)
      .sort(([left], [right]) => left.localeCompare(right));
    for (const [publicPath, assetHashValue] of entries) {
      hash.update(`${publicPath}:${assetHashValue}\n`);
    }
    if (indexAsset) hash.update(`/index.html:${indexAsset.hash}\n`);
    if (rawSwTemplate) {
      hash.update(`/sw.js:${assetHash(Buffer.from(rawSwTemplate, 'utf8'))}\n`);
    }
    return hash.digest('base64url').slice(0, 16);
  })();
  const swAsset = rawSwTemplate
    ? (() => {
        const body = Buffer.from(
          rawSwTemplate
            .replace(/__SW_VERSION__/g, webVersion)
            .replace(/__APP_HASH__/g, appAsset?.hash ?? '')
            .replace(/__STYLE_HASH__/g, styleAsset?.hash ?? ''),
          'utf8',
        );
        return makeAsset(body, 'text/javascript; charset=utf-8');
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

  app.get('/sw.js', (c) => {
    if (!swAsset) return new Response('Not found', { status: 404 });
    return serveAsset(c.req.raw, swAsset, {
      versioned: false,
      headers: {
        'Service-Worker-Allowed': '/',
      },
    });
  });

  for (const [publicPath, asset] of staticAssets) {
    app.get(publicPath, (c) => {
      const versioned =
        (publicPath === '/app.js' || publicPath === '/style.css') &&
        c.req.query('v') === asset.hash;
      return serveAsset(c.req.raw, asset, { versioned });
    });
  }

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
