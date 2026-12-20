import {
  spawn,
  type ChildProcess,
} from 'node:child_process';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { Config } from '../config.js';
import { AppError, errorMessage } from '../errors.js';
import {
  formatRangeHeader,
  parseRangeHeader,
  resolveRange,
  type ByteRange,
  type RangeSpec,
} from '../http/range.js';
import { BoundedTtlCache } from '../util/bounded-cache.js';
import { pruneCacheDir } from '../util/cache.js';
import { logger } from '../util/logger.js';

import { scopedPlayer, type YouTubeService } from './client.js';
import { mapYouTubeError, playabilityError } from './errors.js';
import { selectAudioFormat } from './formats.js';
import { rememberBasicInfo } from './metadata.js';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export interface ResolvedAudio {
  videoId: string;
  sourceUrl: string;
  mimeType: string;
  requiresTranscode: boolean;
  itag: number;
  bitrate: number;
  contentLength?: number;
  resolvedAt: number;
  userAgent: string;
}

export interface StreamOpenOptions {
  method?: 'GET' | 'HEAD';
  signal?: AbortSignal;
}

export interface PreparationTiming {
  infoMs: number;
  tokenMs: number;
  decipherMs: number;
  totalMs: number;
  requiresTranscode: boolean;
  itag: number;
}

export interface StreamStats {
  cacheEntries: number;
  cacheMaxEntries: number;
  activeResolves: number;
  activeTranscodeJobs: number;
  activeProgressiveJobs: number;
  prepares: number;
  resolveCacheHits: number;
  upstreamResponses: number;
  upstreamBytesFetched: number;
  clientBytesSent: number;
}

interface ResolveOptions {
  signal?: AbortSignal;
  prefetch?: boolean;
}

interface ResolveFlight {
  promise: Promise<ResolvedAudio>;
  refs: number;
  abandoned: boolean;
}

interface StreamRequest {
  videoId: string;
  range?: RangeSpec;
  method: 'GET' | 'HEAD';
  signal?: AbortSignal;
}

interface ProgressiveJob {
  promise: Promise<string>;
  stream: PassThrough;
  firstByte: Promise<void>;
  abort: (error?: Error) => void;
}

interface TranscodeJob {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

interface StreamHeaderInput {
  contentType: string;
  requestedRange: boolean;
  range: ByteRange | null;
  totalSize?: number;
  upstreamContentLength?: string | null;
  upstreamContentRange?: string | null;
  audioMode?: 'direct' | 'transcode';
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function abortError(message = 'Client closed request'): AppError {
  return new AppError(499, message, 'REQUEST_ABORTED');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const raw = header.split('/')[1]?.trim();
  if (!raw || raw === '*') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function buildStreamHeaders(input: StreamHeaderInput): Headers {
  const headers = new Headers({
    'Content-Type': input.contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  if (input.audioMode) {
    headers.set('X-Audio-Mode', input.audioMode);
  }

  if (!input.requestedRange) {
    const total =
      input.totalSize ??
      parseContentRangeTotal(input.upstreamContentRange ?? null);
    if (total !== undefined) {
      headers.set('Content-Length', String(total));
    } else if (input.upstreamContentLength) {
      headers.set('Content-Length', input.upstreamContentLength);
    }
    return headers;
  }

  let contentRange = input.upstreamContentRange || undefined;
  if (!contentRange && input.range && input.totalSize !== undefined) {
    contentRange = `bytes ${input.range.start}-${input.range.end}/${input.totalSize}`;
  }
  if (contentRange) headers.set('Content-Range', contentRange);

  let contentLength = input.upstreamContentLength || undefined;
  if (!contentLength && input.range) {
    contentLength = String(input.range.end - input.range.start + 1);
  } else if (!contentLength && input.totalSize !== undefined) {
    contentLength = String(input.totalSize);
  }
  if (contentLength) headers.set('Content-Length', contentLength);
  return headers;
}

function tempPathFor(filePath: string, extension: 'part' | 'input'): string {
  const suffix = `${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  return `${filePath}.${suffix}.${extension}`;
}

function ffmpegArgs(input: string, output: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    input,
    '-vn',
    '-c:a',
    'libmp3lame',
    '-q:a',
    '4',
    '-f',
    'mp3',
    output,
  ];
}

function ffmpegStartError(ffmpegPath: string, error: Error): AppError {
  return new AppError(
    502,
    `ffmpeg could not start (${ffmpegPath}): ${error.message}`,
    'TRANSCODE_FAILED',
    { cause: error },
  );
}

function ffmpegExitError(code: number | null, stderr: string): AppError {
  return new AppError(
    502,
    `ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 500)}`,
    'TRANSCODE_FAILED',
  );
}

export class StreamService {
  readonly #youtube: YouTubeService;
  readonly #config: Config;
  readonly #cache: BoundedTtlCache<string, ResolvedAudio>;
  readonly #resolveInFlight = new Map<string, ResolveFlight>();
  readonly #transcodeJobs = new Map<string, TranscodeJob>();
  readonly #progressiveJobs = new Map<string, ProgressiveJob>();
  readonly #activeChildren = new Set<ChildProcess>();
  readonly #shutdown = new AbortController();
  readonly #maintenanceTimer: NodeJS.Timeout;
  readonly #stats = {
    prepares: 0,
    resolveCacheHits: 0,
    upstreamResponses: 0,
    upstreamBytesFetched: 0,
    clientBytesSent: 0,
  };

  constructor(youtube: YouTubeService, config: Config) {
    this.#youtube = youtube;
    this.#config = config;
    this.#cache = new BoundedTtlCache<string, ResolvedAudio>({
      maxEntries: config.streamCacheMaxEntries,
      ttlMs: config.streamCacheTtlMs,
    });
    this.#maintenanceTimer = setInterval(() => {
      this.#cache.prune();
    }, 60_000);
    this.#maintenanceTimer.unref?.();
  }

  stats(): StreamStats {
    return {
      cacheEntries: this.#cache.size,
      cacheMaxEntries: this.#config.streamCacheMaxEntries,
      activeResolves: this.#resolveInFlight.size,
      activeTranscodeJobs: this.#transcodeJobs.size,
      activeProgressiveJobs: this.#progressiveJobs.size,
      ...this.#stats,
    };
  }

  pruneCache() {
    return pruneCacheDir(this.#config.cacheDir, {
      maxBytes: this.#config.cacheMaxBytes,
      maxAgeMs: this.#config.cacheMaxAgeMs,
    });
  }

  close(): void {
    clearInterval(this.#maintenanceTimer);
    this.#shutdown.abort();
    for (const job of this.#transcodeJobs.values()) {
      try {
        job.controller.abort(
          new AppError(503, 'Server is shutting down', 'SHUTTING_DOWN'),
        );
      } catch {
        // ignore
      }
    }
    for (const child of this.#activeChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    this.#activeChildren.clear();
    for (const job of this.#progressiveJobs.values()) {
      try {
        job.abort(new AppError(503, 'Server is shutting down', 'SHUTTING_DOWN'));
      } catch {
        // ignore
      }
    }
  }

  async resolve(
    videoId: string,
    force = false,
    options: ResolveOptions = {},
  ): Promise<ResolvedAudio> {
    throwIfAborted(options.signal);
    if (force) this.#cache.delete(videoId);

    if (!force) {
      const cached = this.#cache.get(videoId);
      if (
        cached &&
        Date.now() - cached.resolvedAt < this.#config.streamCacheTtlMs
      ) {
        this.#stats.resolveCacheHits += 1;
        return cached;
      }
      if (cached) this.#cache.delete(videoId);
    }

    const existing = this.#resolveInFlight.get(videoId);
    if (existing) return this.#waitForFlight(existing, options.signal);

    const flight = {
      refs: 0,
      abandoned: false,
    } as ResolveFlight;
    const promise = this.#resolveFresh(videoId, () => flight.abandoned).finally(
      () => {
        if (this.#resolveInFlight.get(videoId) === flight) {
          this.#resolveInFlight.delete(videoId);
        }
      },
    );
    promise.catch(() => undefined);
    flight.promise = promise;
    this.#resolveInFlight.set(videoId, flight);
    return this.#waitForFlight(flight, options.signal);
  }

  /** Resolve metadata and the stream URL for a likely next track only. */
  prepare(videoId: string, signal?: AbortSignal): Promise<ResolvedAudio> {
    return this.resolve(videoId, false, { signal, prefetch: true });
  }

  async #waitForFlight(
    flight: ResolveFlight,
    signal?: AbortSignal,
  ): Promise<ResolvedAudio> {
    if (signal?.aborted) {
      if (flight.refs === 0) flight.abandoned = true;
      throw abortError();
    }

    flight.refs += 1;
    if (!signal) {
      try {
        return await flight.promise;
      } finally {
        flight.refs -= 1;
      }
    }

    return await new Promise<ResolvedAudio>((resolve, reject) => {
      let done = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const finish = () => {
        cleanup();
        flight.refs -= 1;
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        finish();
        if (flight.refs === 0) flight.abandoned = true;
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(
        (value) => {
          if (done) return;
          done = true;
          finish();
          resolve(value);
        },
        (error: unknown) => {
          if (done) return;
          done = true;
          finish();
          reject(error);
        },
      );
    });
  }

  async #resolveFresh(
    videoId: string,
    isAbandoned?: () => boolean,
  ): Promise<ResolvedAudio> {
    const startedAt = performance.now();
    const { yt } = await this.#youtube.ready();
    if (isAbandoned?.()) throw abortError('Track preparation cancelled');

    // The per-video playback PoToken is independent of track info, so mint it
    // alongside the metadata request instead of after the format selection.
    const tokenStarted = performance.now();
    const tokenPromise = (async (): Promise<{
      token?: string;
      ms: number;
      error?: unknown;
    }> => {
      try {
        const token = await this.#youtube.playerToken(videoId);
        return { token, ms: performance.now() - tokenStarted };
      } catch (error) {
        return { error, ms: performance.now() - tokenStarted };
      }
    })();

    const infoStarted = performance.now();
    let info;
    try {
      info = await yt.music.getInfo(videoId);
    } catch (error) {
      throw mapYouTubeError(
        error,
        'YT_INFO_FAILED',
        'Could not fetch track info',
      );
    }
    const infoMs = performance.now() - infoStarted;
    rememberBasicInfo(
      yt as object,
      videoId,
      (info as { basic_info?: Parameters<typeof rememberBasicInfo>[2] })
        .basic_info,
    );
    if (isAbandoned?.()) throw abortError('Track preparation cancelled');

    const unplayable = playabilityError(info.playability_status);
    if (unplayable) throw unplayable;

    const streaming = info.streaming_data;
    const formats = streaming
      ? [...(streaming.formats ?? []), ...(streaming.adaptive_formats ?? [])]
      : [];

    let selection;
    try {
      selection = selectAudioFormat(formats, this.#config.audioPreference);
    } catch (error) {
      throw new AppError(
        422,
        errorMessage(error),
        'NO_AUDIO_FORMAT',
        { cause: error },
      );
    }

    const { format, requiresTranscode } = selection;

    const tokenResult = await tokenPromise;
    if (tokenResult.error !== undefined) {
      logger.warn('Could not mint playback PoToken', {
        videoId,
        error: errorMessage(tokenResult.error),
      });
    }
    const playerToken = tokenResult.token;
    if (isAbandoned?.()) throw abortError('Track preparation cancelled');

    const decipherStarted = performance.now();
    let sourceUrl: string;
    try {
      const player = scopedPlayer(yt.session.player, playerToken);
      sourceUrl = await format.decipher(player);
    } catch (error) {
      throw new AppError(
        502,
        `Could not decipher audio stream URL: ${errorMessage(error)}`,
        'DECIPHER_FAILED',
        { cause: error },
      );
    }
    const decipherMs = performance.now() - decipherStarted;
    if (isAbandoned?.()) throw abortError('Track preparation cancelled');

    if (!sourceUrl) {
      throw new AppError(
        502,
        'Could not decipher audio stream URL',
        'DECIPHER_FAILED',
      );
    }

    const resolved: ResolvedAudio = {
      videoId,
      sourceUrl,
      mimeType: format.mime_type || 'audio/webm',
      requiresTranscode,
      itag: format.itag,
      bitrate: format.bitrate,
      contentLength: format.content_length,
      resolvedAt: Date.now(),
      userAgent: yt.session.context.client.userAgent || DEFAULT_USER_AGENT,
    };

    const timing: PreparationTiming = {
      infoMs: roundMs(infoMs),
      tokenMs: roundMs(tokenResult.ms),
      decipherMs: roundMs(decipherMs),
      totalMs: roundMs(performance.now() - startedAt),
      requiresTranscode,
      itag: format.itag,
    };
    logger.info('stream_prepare', { videoId, ...timing });

    if (isAbandoned?.()) throw abortError('Track preparation cancelled');
    this.#stats.prepares += 1;
    this.#cache.set(videoId, resolved);
    return resolved;
  }

  async #fetchSource(
    resolved: ResolvedAudio,
    rangeHeader?: string,
    options: { signal?: AbortSignal; phase?: string } = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = this.#config.upstreamTimeoutMs;

    const onShutdown = () =>
      controller.abort(new Error('Server is shutting down'));
    const onExternalAbort = () =>
      controller.abort(options.signal?.reason ?? new Error('Request aborted'));

    if (this.#shutdown.signal.aborted) onShutdown();
    else
      this.#shutdown.signal.addEventListener('abort', onShutdown, {
        once: true,
      });

    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else
        options.signal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
    }

    const timer = setTimeout(() => {
      controller.abort(new Error('Upstream request timed out'));
    }, timeoutMs);
    timer.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      this.#shutdown.signal.removeEventListener('abort', onShutdown);
      options.signal?.removeEventListener('abort', onExternalAbort);
    };

    const headers: Record<string, string> = {
      'User-Agent': resolved.userAgent,
      Accept: '*/*',
      Referer: 'https://music.youtube.com/',
      Origin: 'https://music.youtube.com',
    };
    if (rangeHeader !== undefined) headers.Range = rangeHeader;

    const startedAt = performance.now();
    let response: Response;
    try {
      response = await fetch(resolved.sourceUrl, {
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (error) {
      cleanup();
      if (this.#shutdown.signal.aborted) {
        throw new AppError(
          503,
          'Server is shutting down',
          'SHUTTING_DOWN',
          { cause: error },
        );
      }
      if (options.signal?.aborted) {
        throw abortError();
      }
      if (controller.signal.aborted) {
        throw new AppError(
          504,
          'Upstream audio request timed out',
          'UPSTREAM_TIMEOUT',
          { cause: error },
        );
      }
      throw error;
    }

    // The header timeout only covers reaching headers; the body is aborted by
    // shutdown/client signal or when the consumer cancels the response.
    clearTimeout(timer);
    this.#stats.upstreamResponses += 1;
    logger.info('stream_upstream', {
      videoId: resolved.videoId,
      phase: options.phase ?? 'direct',
      status: response.status,
      durationMs: roundMs(performance.now() - startedAt),
    });

    if (!response.body) {
      cleanup();
      return response;
    }
    return this.#wrapUpstreamResponse(response, cleanup);
  }

  #wrapUpstreamResponse(response: Response, cleanup: () => void): Response {
    const reader = response.body!.getReader();
    let cleaned = false;
    const finish = () => {
      if (cleaned) return;
      cleaned = true;
      cleanup();
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish();
            controller.close();
            return;
          }
          this.#stats.upstreamBytesFetched += value.byteLength;
          controller.enqueue(value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      cancel: async (reason) => {
        finish();
        try {
          await reader.cancel(reason);
        } catch {
          // ignore cancellation races
        }
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  #countClientResponse(response: Response): Response {
    if (!response.body) return response;
    const reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          this.#stats.clientBytesSent += value.byteLength;
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: async (reason) => {
        try {
          await reader.cancel(reason);
        } catch {
          // ignore cancellation races
        }
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  async #fetchWithRefresh(
    videoId: string,
    range: RangeSpec | undefined,
    signal?: AbortSignal,
    phase = 'direct',
  ): Promise<{ resolved: ResolvedAudio; response: Response }> {
    let resolved = await this.resolve(videoId, false, { signal });
    resolved = await this.#ensureContentLength(videoId, resolved, signal);
    let response = await this.#fetchSource(
      resolved,
      this.#upstreamRange(resolved, range),
      { signal, phase },
    );

    if ([401, 403, 404, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      this.#cache.delete(videoId);
      resolved = await this.#ensureContentLength(
        videoId,
        await this.resolve(videoId, true, { signal }),
        signal,
      );
      response = await this.#fetchSource(
        resolved,
        this.#upstreamRange(resolved, range),
        { signal, phase: `${phase}:refresh` },
      );
    }

    return { resolved, response };
  }

  /**
   * googlevideo rejects open-ended/oversized Range requests with 403. Clamp
   * client ranges to the format's known content length.
   */
  #upstreamRange(
    resolved: ResolvedAudio,
    range: RangeSpec | undefined,
  ): string | undefined {
    const size =
      resolved.contentLength && resolved.contentLength > 0
        ? resolved.contentLength
        : undefined;

    if (!range) {
      return size ? `bytes=0-${size - 1}` : undefined;
    }

    if (size) {
      try {
        const resolvedRange = resolveRange(range, size);
        return `bytes=${resolvedRange.start}-${resolvedRange.end}`;
      } catch {
        // Let upstream answer 416 for unsatisfiable ranges.
        return formatRangeHeader(range);
      }
    }

    return formatRangeHeader(range);
  }

  async #ensureContentLength(
    videoId: string,
    resolved: ResolvedAudio,
    signal?: AbortSignal,
  ): Promise<ResolvedAudio> {
    if (resolved.contentLength && resolved.contentLength > 0) return resolved;

    const startedAt = performance.now();
    const probe = await this.#fetchSource(resolved, 'bytes=0-1023', {
      signal,
      phase: 'probe',
    });
    let foundLength: number | undefined;
    try {
      let total: number | undefined;
      const contentRange = probe.headers.get('content-range');
      if (probe.status === 206 && contentRange) {
        total = parseContentRangeTotal(contentRange);
      } else if (probe.status === 200) {
        const parsed = Number(probe.headers.get('content-length'));
        if (Number.isFinite(parsed) && parsed > 0) total = parsed;
      } else if (probe.status === 416 && contentRange) {
        total = parseContentRangeTotal(contentRange);
      }

      if (total) {
        foundLength = total;
        const updated: ResolvedAudio = { ...resolved, contentLength: total };
        const current = this.#cache.get(videoId);
        if (
          current &&
          current.sourceUrl === resolved.sourceUrl &&
          current.resolvedAt === resolved.resolvedAt
        ) {
          this.#cache.set(videoId, updated);
        }
        return updated;
      }
      return resolved;
    } finally {
      logger.info('stream_length_probe', {
        videoId,
        durationMs: roundMs(performance.now() - startedAt),
        foundLength: foundLength ?? null,
      });
      await probe.body?.cancel().catch(() => undefined);
    }
  }

  async open(
    videoId: string,
    rangeHeader?: string,
    options: StreamOpenOptions = {},
  ): Promise<Response> {
    let range: RangeSpec | undefined;
    if (rangeHeader !== undefined) {
      try {
        const parsed = parseRangeHeader(rangeHeader);
        if (!parsed) throw new RangeError('Invalid Range header');
        range = parsed;
      } catch {
        return new Response(null, {
          status: 416,
          headers: { 'Accept-Ranges': 'bytes' },
        });
      }
    }

    const request: StreamRequest = {
      videoId,
      range,
      method: options.method ?? 'GET',
      signal: options.signal,
    };
    const startedAt = performance.now();
    try {
      const resolved = await this.resolve(videoId, false, {
        signal: options.signal,
      });

      const response = resolved.requiresTranscode
        ? await this.#openTranscode(request)
        : await this.#openDirect(request);
      logger.info('stream_open', {
        videoId,
        mode: resolved.requiresTranscode ? 'transcode' : 'direct',
        requestedRange: range !== undefined,
        durationMs: roundMs(performance.now() - startedAt),
      });
      return this.#countClientResponse(response);
    } catch (error) {
      logger.info('stream_open_failed', {
        videoId,
        durationMs: roundMs(performance.now() - startedAt),
        ...(error instanceof AppError ? { errorCode: error.code } : {}),
      });
      throw error;
    }
  }

  async #openDirect(request: StreamRequest): Promise<Response> {
    const { videoId, range, method, signal } = request;
    const requestedRange = range !== undefined;
    let resolved = await this.resolve(videoId, false, { signal });
    resolved = await this.#ensureContentLength(videoId, resolved, signal);

    let byteRange: ByteRange | null = null;
    if (range && resolved.contentLength) {
      try {
        byteRange = resolveRange(range, resolved.contentLength);
      } catch {
        return new Response(null, {
          status: 416,
          headers: {
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes */${resolved.contentLength}`,
          },
        });
      }
    }

    if (method === 'HEAD') {
      return this.#headDirectResponse(resolved, byteRange, requestedRange);
    }

    const { resolved: streamInfo, response } = await this.#fetchWithRefresh(
      videoId,
      range,
      signal,
      'direct',
    );

    if (response.status === 416) {
      const headers = new Headers({ 'Accept-Ranges': 'bytes' });
      const contentRange = response.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);
      else if (streamInfo.contentLength) {
        headers.set('Content-Range', `bytes */${streamInfo.contentLength}`);
      }
      await response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 416, headers });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AppError(
        502,
        `Upstream audio request failed (HTTP ${response.status})`,
        'UPSTREAM_FAILED',
      );
    }

    if (!response.body) {
      throw new AppError(
        502,
        'Upstream returned an empty audio stream',
        'UPSTREAM_EMPTY',
      );
    }

    const headers = buildStreamHeaders({
      contentType: streamInfo.mimeType,
      requestedRange,
      range: byteRange,
      totalSize: streamInfo.contentLength,
      upstreamContentLength: response.headers.get('content-length'),
      upstreamContentRange: response.headers.get('content-range'),
      audioMode: 'direct',
    });
    const status = requestedRange && response.status === 206 ? 206 : 200;
    return new Response(response.body, { status, headers });
  }

  #headDirectResponse(
    resolved: ResolvedAudio,
    byteRange: ByteRange | null,
    requestedRange: boolean,
  ): Response {
    const headers = buildStreamHeaders({
      contentType: resolved.mimeType,
      requestedRange,
      range: byteRange,
      totalSize: resolved.contentLength,
      audioMode: 'direct',
    });
    return new Response(null, {
      status: byteRange ? 206 : 200,
      headers,
    });
  }

  #cacheFilePath(videoId: string) {
    return join(this.#config.cacheDir, `${videoId}.mp3`);
  }

  #cacheHit(videoId: string): string | null {
    const filePath = this.#cacheFilePath(videoId);
    try {
      if (existsSync(filePath) && statSync(filePath).size > 14) {
        return filePath;
      }
    } catch {
      // ignore stat races
    }
    return null;
  }

  async #fallbackToFullTranscode(request: StreamRequest): Promise<Response> {
    throwIfAborted(request.signal);
    const filePath = await this.#ensureTranscoded(request.videoId, request.signal);
    return await this.#serveFile(request, filePath);
  }

  async #openTranscode(request: StreamRequest): Promise<Response> {
    const { videoId, method, signal } = request;
    const cachedPath = this.#cacheHit(videoId);
    if (cachedPath) {
      return await this.#serveFile(request, cachedPath);
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: buildStreamHeaders({
          contentType: 'audio/mpeg',
          requestedRange: false,
          range: null,
          audioMode: 'transcode',
        }),
      });
    }

    const canStreamProgressively =
      !request.range ||
      (request.range.type !== 'suffix' && request.range.start === 0);

    if (!canStreamProgressively) {
      return await this.#fallbackToFullTranscode(request);
    }

    const existing = this.#progressiveJobs.get(videoId);
    if (existing) {
      try {
        const filePath = await awaitWithAbort(existing.promise, signal);
        return await this.#serveFile(request, filePath);
      } catch (error) {
        if (signal?.aborted) {
          throw abortError();
        }
        logger.warn('Waiting progressive transcode failed, falling back', {
          videoId,
          error: errorMessage(error),
        });
        return await this.#fallbackToFullTranscode(request);
      }
    }

    const job = this.#startProgressive(request);
    try {
      await job.firstByte;
    } catch (error) {
      if (signal?.aborted) {
        throw abortError();
      }
      logger.warn('Progressive transcode failed before first byte, falling back', {
        videoId,
        error: errorMessage(error),
      });
      return await this.#fallbackToFullTranscode(request);
    }

    return new Response(
      Readable.toWeb(job.stream) as unknown as ReadableStream<Uint8Array>,
      {
        status: 200,
        headers: buildStreamHeaders({
          contentType: 'audio/mpeg',
          requestedRange: false,
          range: null,
          audioMode: 'transcode',
        }),
      },
    );
  }

  #spawnFfmpeg(
    input: string,
    output: string,
    pipeInput: boolean,
  ): ChildProcess {
    const child = spawn(
      this.#config.ffmpegPath,
      ffmpegArgs(input, output),
      {
        stdio: pipeInput
          ? ['pipe', 'pipe', 'pipe']
          : ['ignore', 'ignore', 'pipe'],
      },
    );
    this.#activeChildren.add(child);
    return child;
  }

  #startProgressive(request: StreamRequest): ProgressiveJob {
    const { videoId, signal } = request;
    const filePath = this.#cacheFilePath(videoId);
    mkdirSync(this.#config.cacheDir, { recursive: true });
    const tmpPath = tempPathFor(filePath, 'part');
    const output = new PassThrough();
    output.on('error', () => undefined);
    const fetchController = new AbortController();
    let writeStream = createWriteStream(tmpPath);
    let child: ChildProcess | null = null;
    let settled = false;
    let gotOutput = false;
    let resolveFirst!: () => void;
    let rejectFirst!: (error: Error) => void;
    let resolveJob!: (path: string) => void;
    let rejectJob!: (error: Error) => void;

    const firstByte = new Promise<void>((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });
    firstByte.catch(() => undefined);
    const promise = new Promise<string>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    promise.catch(() => undefined);

    const onAbort = () => {
      fail(new AppError(499, 'Client closed request', 'REQUEST_ABORTED'));
    };

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        output.destroy(error);
      } catch {
        // ignore
      }
      if (child) {
        this.#activeChildren.delete(child);
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      try {
        fetchController.abort(error);
      } catch {
        // ignore
      }
      try {
        writeStream.destroy();
      } catch {
        // ignore
      }
      rmSync(tmpPath, { force: true });
      rejectFirst(error);
      rejectJob(error);
    };

    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => onAbort());
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const run = (async () => {
      const { response } = await this.#fetchWithRefresh(
        videoId,
        undefined,
        fetchController.signal,
        'transcode',
      );

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(
          502,
          `Upstream audio request failed (HTTP ${response.status})`,
          'UPSTREAM_FAILED',
        );
      }

      const activeChild = this.#spawnFfmpeg('pipe:0', 'pipe:1', true);
      child = activeChild;

      let stderr = '';
      activeChild.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });

      const ffmpegExit = new Promise<void>((resolve, reject) => {
        let exitSettled = false;
        const finish = (error?: Error) => {
          if (exitSettled) return;
          exitSettled = true;
          this.#activeChildren.delete(activeChild);
          if (error) reject(error);
          else resolve();
        };
        activeChild.once('error', (error) => {
          finish(ffmpegStartError(this.#config.ffmpegPath, error));
        });
        activeChild.once('close', (code) => {
          if (code === 0) finish();
          else finish(ffmpegExitError(code, stderr));
        });
      });

      const writeDone = new Promise<void>((resolve, reject) => {
        writeStream.once('finish', resolve);
        writeStream.once('error', reject);
      });

      activeChild.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (!gotOutput) {
          gotOutput = true;
          resolveFirst();
        }
        if (!output.write(chunk)) activeChild.stdout?.pause();
        if (!writeStream.write(chunk)) activeChild.stdout?.pause();
      });
      output.on('drain', () => activeChild.stdout?.resume());
      writeStream.on('drain', () => activeChild.stdout?.resume());
      activeChild.stdout?.on('end', () => {
        output.end();
        writeStream.end();
      });
      // Swallow EPIPE from ffmpeg exiting early; pipeline/ffmpegExit report it.
      activeChild.stdin?.on('error', () => undefined);

      try {
        await Promise.all([
          pipeline(
            Readable.fromWeb(response.body as never),
            activeChild.stdin!,
          ),
          ffmpegExit,
          writeDone,
        ]);
      } catch (error) {
        this.#activeChildren.delete(activeChild);
        throw error;
      }

      if (settled) throw new Error('Transcode aborted');
      renameSync(tmpPath, filePath);
      this.pruneCache();
      settled = true;
      cleanup();

      // Resolve the job before returning; output.end() was called when stdout
      // ended, so the client stream drains naturally.
      resolveJob(filePath);
      return filePath;
    })();

    run.catch((error: unknown) => {
      fail(
        error instanceof AppError
          ? error
          : new AppError(
              502,
              `Audio conversion failed: ${errorMessage(error)}`,
              'TRANSCODE_FAILED',
              { cause: error },
            ),
      );
    });

    const job: ProgressiveJob = {
      promise,
      stream: output,
      firstByte,
      abort: (error?: Error) =>
        fail(error ?? new AppError(503, 'Transcode aborted', 'TRANSCODE_FAILED')),
    };

    this.#progressiveJobs.set(videoId, job);
    const removeJob = () => {
      if (this.#progressiveJobs.get(videoId) === job) {
        this.#progressiveJobs.delete(videoId);
      }
    };
    promise.then(removeJob, removeJob);

    return job;
  }

  async #ensureTranscoded(
    videoId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    throwIfAborted(signal);
    const cached = this.#cacheHit(videoId);
    if (cached) return cached;

    const progressive = this.#progressiveJobs.get(videoId);
    if (progressive) {
      try {
        const filePath = await awaitWithAbort(progressive.promise, signal);
        if (existsSync(filePath) && statSync(filePath).size > 14) {
          return filePath;
        }
      } catch {
        if (signal?.aborted) throw abortError();
        // fall through to the download-then-transcode path
      }
    }

    let job = this.#transcodeJobs.get(videoId);
    if (!job) {
      const controller = new AbortController();
      const onShutdown = () =>
        controller.abort(
          new AppError(503, 'Server is shutting down', 'SHUTTING_DOWN'),
        );
      if (this.#shutdown.signal.aborted) onShutdown();
      else {
        this.#shutdown.signal.addEventListener('abort', onShutdown, {
          once: true,
        });
      }
      const filePath = this.#cacheFilePath(videoId);
      const created: TranscodeJob = {
        promise: Promise.resolve(filePath),
        controller,
        waiters: 0,
        settled: false,
      };
      const promise = this.#transcodeJob(videoId, filePath, controller.signal)
        .finally(() => {
          created.settled = true;
          this.#shutdown.signal.removeEventListener('abort', onShutdown);
          if (this.#transcodeJobs.get(videoId) === created) {
            this.#transcodeJobs.delete(videoId);
          }
        });
      promise.catch(() => undefined);
      created.promise = promise;
      this.#transcodeJobs.set(videoId, created);
      job = created;
    }

    job.waiters += 1;
    try {
      return await awaitWithAbort(job.promise, signal);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error;
    } finally {
      job.waiters -= 1;
      if (
        !job.settled &&
        job.waiters === 0 &&
        signal?.aborted &&
        !job.controller.signal.aborted
      ) {
        job.controller.abort(abortError());
      }
    }
  }

  async #transcodeJob(
    videoId: string,
    filePath: string,
    signal: AbortSignal,
  ): Promise<string> {
    mkdirSync(this.#config.cacheDir, { recursive: true });
    const tmpPath = tempPathFor(filePath, 'part');
    const inputPath = tempPathFor(filePath, 'input');

    try {
      throwIfAborted(signal);
      const { response } = await this.#fetchWithRefresh(
        videoId,
        undefined,
        signal,
        'transcode',
      );

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(
          502,
          `Upstream audio request failed (HTTP ${response.status})`,
          'UPSTREAM_FAILED',
        );
      }

      // Write the complete source first so ffmpeg can seek in MP4/M4A inputs.
      await pipeline(
        Readable.fromWeb(response.body as never),
        createWriteStream(inputPath),
      );
      throwIfAborted(signal);
      await this.#runFfmpeg(inputPath, tmpPath, signal);
      throwIfAborted(signal);
      renameSync(tmpPath, filePath);
      this.pruneCache();
      return filePath;
    } catch (error) {
      rmSync(tmpPath, { force: true });
      if (signal.aborted) throw abortError();
      if (error instanceof AppError) throw error;
      throw new AppError(
        502,
        `Audio conversion failed: ${errorMessage(error)}`,
        'TRANSCODE_FAILED',
        { cause: error },
      );
    } finally {
      rmSync(inputPath, { force: true });
    }
  }

  async #runFfmpeg(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw abortError();
    await new Promise<void>((resolve, reject) => {
      const child = this.#spawnFfmpeg(inputPath, outputPath, false);

      let stderr = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.#activeChildren.delete(child);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish(abortError());
      };

      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.once('error', (error) => {
        finish(ffmpegStartError(this.#config.ffmpegPath, error));
      });
      child.once('close', (code) => {
        if (code === 0) finish();
        else finish(ffmpegExitError(code, stderr));
      });
    });
  }

  async #serveFile(
    request: StreamRequest,
    filePath: string,
  ): Promise<Response> {
    const { size } = statSync(filePath);
    const requestedRange = request.range !== undefined;
    let range: ByteRange | null = null;
    if (request.range) {
      try {
        range = resolveRange(request.range, size);
      } catch {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${size}`,
            'Accept-Ranges': 'bytes',
          },
        });
      }
    }

    const headers = buildStreamHeaders({
      contentType: 'audio/mpeg',
      requestedRange,
      range,
      totalSize: size,
      audioMode: 'transcode',
    });
    const status = range ? 206 : 200;

    if (request.method === 'HEAD' || size === 0) {
      return new Response(null, { status, headers });
    }

    const start = range?.start ?? 0;
    const end = range?.end ?? Math.max(0, size - 1);
    const stream = createReadStream(filePath, { start, end });
    if (request.signal) {
      const onAbort = () => stream.destroy();
      if (request.signal.aborted) stream.destroy();
      else {
        request.signal.addEventListener('abort', onAbort, { once: true });
        stream.once('close', () =>
          request.signal?.removeEventListener('abort', onAbort),
        );
      }
    }
    return new Response(
      Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
      { status, headers },
    );
  }
}
