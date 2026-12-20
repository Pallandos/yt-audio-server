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
  isValidRangeSyntax,
  parseByteRange,
  type ByteRange,
} from '../http/range.js';
import { logger } from '../util/logger.js';
import { pruneCacheDir } from '../util/cache.js';

import { scopedPlayer, type YouTubeService } from './client.js';
import { mapYouTubeError, playabilityError } from './errors.js';
import { selectAudioFormat } from './formats.js';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const DEFAULT_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

interface ProgressiveJob {
  promise: Promise<string>;
  stream: PassThrough;
  firstByte: Promise<void>;
  abort: (error?: Error) => void;
}

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const raw = header.split('/')[1]?.trim();
  if (!raw || raw === '*') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export class StreamService {
  readonly #youtube: YouTubeService;
  readonly #config: Config;
  readonly #cache = new Map<string, ResolvedAudio>();
  readonly #resolveInFlight = new Map<string, Promise<ResolvedAudio>>();
  readonly #transcodeJobs = new Map<string, Promise<string>>();
  readonly #progressiveJobs = new Map<string, ProgressiveJob>();
  readonly #activeChildren = new Set<ChildProcess>();
  readonly #shutdown = new AbortController();

  constructor(youtube: YouTubeService, config: Config) {
    this.#youtube = youtube;
    this.#config = config;
  }

  pruneCache() {
    return pruneCacheDir(this.#config.cacheDir, {
      maxBytes: this.#config.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES,
      maxAgeMs: this.#config.cacheMaxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS,
    });
  }

  close(): void {
    this.#shutdown.abort();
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

  async resolve(videoId: string, force = false): Promise<ResolvedAudio> {
    if (force) this.#cache.delete(videoId);

    const now = Date.now();
    if (!force) {
      const cached = this.#cache.get(videoId);
      if (
        cached &&
        now - cached.resolvedAt < this.#config.streamCacheTtlMs
      ) {
        return cached;
      }
    }

    const existing = this.#resolveInFlight.get(videoId);
    if (existing) return existing;

    const promise = this.#resolveFresh(videoId);
    this.#resolveInFlight.set(videoId, promise);
    try {
      return await promise;
    } finally {
      if (this.#resolveInFlight.get(videoId) === promise) {
        this.#resolveInFlight.delete(videoId);
      }
    }
  }

  async #resolveFresh(videoId: string): Promise<ResolvedAudio> {
    const { yt } = await this.#youtube.ready();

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

    let playerToken: string | undefined;
    try {
      playerToken = await this.#youtube.playerToken(videoId);
    } catch (error) {
      logger.warn('Could not mint playback PoToken', {
        videoId,
        error: errorMessage(error),
      });
    }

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

    this.#cache.set(videoId, resolved);
    return resolved;
  }

  async #fetchSource(
    resolved: ResolvedAudio,
    rangeHeader?: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = this.#config.upstreamTimeoutMs ?? 30_000;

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

    const headers: Record<string, string> = {
      'User-Agent': resolved.userAgent,
      Accept: '*/*',
      Referer: 'https://music.youtube.com/',
      Origin: 'https://music.youtube.com',
    };
    if (rangeHeader !== undefined) headers.Range = rangeHeader;

    try {
      return await fetch(resolved.sourceUrl, {
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (this.#shutdown.signal.aborted) {
        throw new AppError(
          503,
          'Server is shutting down',
          'SHUTTING_DOWN',
          { cause: error },
        );
      }
      if (options.signal?.aborted) {
        throw new AppError(
          499,
          'Client closed request',
          'REQUEST_ABORTED',
          { cause: error },
        );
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
    } finally {
      clearTimeout(timer);
    }
  }

  async #fetchWithRefresh(
    videoId: string,
    rangeHeader?: string,
    signal?: AbortSignal,
  ): Promise<{ resolved: ResolvedAudio; response: Response }> {
    let resolved = await this.resolve(videoId);
    resolved = await this.#ensureContentLength(videoId, resolved, signal);
    let response = await this.#fetchSource(
      resolved,
      this.#upstreamRange(resolved, rangeHeader),
      { signal },
    );

    if ([401, 403, 404, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      this.#cache.delete(videoId);
      resolved = await this.#ensureContentLength(
        videoId,
        await this.resolve(videoId, true),
        signal,
      );
      response = await this.#fetchSource(
        resolved,
        this.#upstreamRange(resolved, rangeHeader),
        { signal },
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
    rangeHeader?: string,
  ): string | undefined {
    const size =
      resolved.contentLength && resolved.contentLength > 0
        ? resolved.contentLength
        : undefined;

    if (!rangeHeader) {
      return size ? `bytes=0-${size - 1}` : undefined;
    }

    if (size) {
      try {
        const range = parseByteRange(rangeHeader, size);
        if (range) return `bytes=${range.start}-${range.end}`;
      } catch {
        // Let upstream answer 416 for unsatisfiable ranges.
        return rangeHeader.trim();
      }
    }

    return rangeHeader.trim();
  }

  async #ensureContentLength(
    videoId: string,
    resolved: ResolvedAudio,
    signal?: AbortSignal,
  ): Promise<ResolvedAudio> {
    if (resolved.contentLength && resolved.contentLength > 0) return resolved;

    const probe = await this.#fetchSource(resolved, 'bytes=0-1023', {
      signal,
    });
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
      await probe.body?.cancel().catch(() => undefined);
    }
  }

  async open(
    videoId: string,
    rangeHeader?: string,
    options: StreamOpenOptions = {},
  ): Promise<Response> {
    const method = options.method ?? 'GET';
    const signal = options.signal;
    const normalizedRange = rangeHeader?.trim();

    if (normalizedRange !== undefined) {
      if (!normalizedRange || !isValidRangeSyntax(normalizedRange)) {
        return new Response(null, {
          status: 416,
          headers: { 'Accept-Ranges': 'bytes' },
        });
      }
    }

    const resolved = await this.resolve(videoId);

    if (resolved.requiresTranscode) {
      return await this.#openTranscode(
        videoId,
        resolved,
        normalizedRange,
        method,
        signal,
      );
    }

    return await this.#openDirect(
      videoId,
      normalizedRange,
      method,
      signal,
    );
  }

  async #openDirect(
    videoId: string,
    rangeHeader: string | undefined,
    method: 'GET' | 'HEAD',
    signal?: AbortSignal,
  ): Promise<Response> {
    let resolved = await this.resolve(videoId);
    resolved = await this.#ensureContentLength(videoId, resolved, signal);

    let parsedRange: ByteRange | null = null;
    if (rangeHeader !== undefined && resolved.contentLength) {
      try {
        parsedRange = parseByteRange(rangeHeader, resolved.contentLength);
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
      return this.#headDirectResponse(resolved, parsedRange, rangeHeader);
    }

    const { resolved: latest, response } = await this.#fetchWithRefresh(
      videoId,
      rangeHeader,
      signal,
    );

    if (response.status === 416) {
      const headers = new Headers({ 'Accept-Ranges': 'bytes' });
      const contentRange = response.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);
      else if (latest.contentLength) {
        headers.set('Content-Range', `bytes */${latest.contentLength}`);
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

    const headers = new Headers();
    headers.set('Content-Type', latest.mimeType);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', 'no-store');

    const contentLength = response.headers.get('content-length');
    let contentRange = response.headers.get('content-range');

    if (rangeHeader !== undefined) {
      if (!contentRange && parsedRange && latest.contentLength) {
        contentRange = `bytes ${parsedRange.start}-${parsedRange.end}/${latest.contentLength}`;
      }
      if (contentRange) headers.set('Content-Range', contentRange);
      if (contentLength) {
        headers.set('Content-Length', contentLength);
      } else if (parsedRange) {
        headers.set(
          'Content-Length',
          String(parsedRange.end - parsedRange.start + 1),
        );
      }
      return new Response(response.body, {
        status: response.status === 206 ? 206 : 200,
        headers,
      });
    }

    // The upstream request covered the full known track; expose it to the
    // client as a normal 200 even though googlevideo answered with 206.
    const total =
      latest.contentLength ?? parseContentRangeTotal(contentRange);
    if (total) {
      headers.set('Content-Length', String(total));
    } else if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    return new Response(response.body, { status: 200, headers });
  }

  #headDirectResponse(
    resolved: ResolvedAudio,
    parsedRange: ByteRange | null,
    rangeHeader: string | undefined,
  ): Response {
    const headers = new Headers({
      'Content-Type': resolved.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    if (rangeHeader !== undefined) {
      if (parsedRange && resolved.contentLength) {
        headers.set(
          'Content-Range',
          `bytes ${parsedRange.start}-${parsedRange.end}/${resolved.contentLength}`,
        );
        headers.set(
          'Content-Length',
          String(parsedRange.end - parsedRange.start + 1),
        );
        return new Response(null, { status: 206, headers });
      }
      return new Response(null, { status: 200, headers });
    }
    if (resolved.contentLength) {
      headers.set('Content-Length', String(resolved.contentLength));
    }
    return new Response(null, { status: 200, headers });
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

  async #openTranscode(
    videoId: string,
    resolved: ResolvedAudio,
    rangeHeader: string | undefined,
    method: 'GET' | 'HEAD',
    signal?: AbortSignal,
  ): Promise<Response> {
    const cachedPath = this.#cacheHit(videoId);
    if (cachedPath) {
      return await this.#serveFile(cachedPath, rangeHeader, method, signal);
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }

    const canStreamProgressively =
      rangeHeader === undefined || /^bytes=0-/i.test(rangeHeader);

    if (!canStreamProgressively) {
      const filePath = await this.#ensureTranscoded(videoId, resolved);
      return await this.#serveFile(filePath, rangeHeader, method, signal);
    }

    const existing = this.#progressiveJobs.get(videoId);
    if (existing) {
      try {
        const filePath = await existing.promise;
        return await this.#serveFile(filePath, rangeHeader, method, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw new AppError(499, 'Client closed request', 'REQUEST_ABORTED');
        }
        logger.warn('Waiting progressive transcode failed, falling back', {
          videoId,
          error: errorMessage(error),
        });
        const filePath = await this.#ensureTranscoded(videoId, resolved);
        return await this.#serveFile(filePath, rangeHeader, method, signal);
      }
    }

    const job = this.#startProgressive(videoId, resolved, signal);
    try {
      await job.firstByte;
    } catch (error) {
      if (signal?.aborted) {
        throw new AppError(499, 'Client closed request', 'REQUEST_ABORTED');
      }
      logger.warn('Progressive transcode failed before first byte, falling back', {
        videoId,
        error: errorMessage(error),
      });
      const filePath = await this.#ensureTranscoded(videoId, resolved);
      return await this.#serveFile(filePath, rangeHeader, method, signal);
    }

    const headers = new Headers({
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    return new Response(
      Readable.toWeb(job.stream) as unknown as ReadableStream<Uint8Array>,
      { status: 200, headers },
    );
  }

  #startProgressive(
    videoId: string,
    initialResolved: ResolvedAudio,
    signal?: AbortSignal,
  ): ProgressiveJob {
    const filePath = this.#cacheFilePath(videoId);
    mkdirSync(this.#config.cacheDir, { recursive: true });
    const suffix = `${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const tmpPath = `${filePath}.${suffix}.part`;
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
      await this.#ensureContentLength(videoId, initialResolved, fetchController.signal);
      const { response } = await this.#fetchWithRefresh(
        videoId,
        undefined,
        fetchController.signal,
      );

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(
          502,
          `Upstream audio request failed (HTTP ${response.status})`,
          'UPSTREAM_FAILED',
        );
      }

      const activeChild = spawn(
        this.#config.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-vn',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '4',
          '-f',
          'mp3',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      child = activeChild;
      this.#activeChildren.add(activeChild);

      let stderr = '';
      activeChild.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });

      const ffmpegExit = new Promise<void>((resolve, reject) => {
        activeChild.once('error', (error) => {
          this.#activeChildren.delete(activeChild);
          reject(
            new AppError(
              502,
              `ffmpeg could not start (${this.#config.ffmpegPath}): ${error.message}`,
              'TRANSCODE_FAILED',
              { cause: error },
            ),
          );
        });
        activeChild.once('close', (code) => {
          this.#activeChildren.delete(activeChild);
          if (code === 0) resolve();
          else {
            reject(
              new AppError(
                502,
                `ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 500)}`,
                'TRANSCODE_FAILED',
              ),
            );
          }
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
    promise.then(
      () => {
        if (this.#progressiveJobs.get(videoId) === job) {
          this.#progressiveJobs.delete(videoId);
        }
      },
      () => {
        if (this.#progressiveJobs.get(videoId) === job) {
          this.#progressiveJobs.delete(videoId);
        }
      },
    );

    return job;
  }

  async #ensureTranscoded(
    videoId: string,
    initialResolved: ResolvedAudio,
  ): Promise<string> {
    const cached = this.#cacheHit(videoId);
    if (cached) return cached;

    const progressive = this.#progressiveJobs.get(videoId);
    if (progressive) {
      try {
        const filePath = await progressive.promise;
        if (existsSync(filePath) && statSync(filePath).size > 14) {
          return filePath;
        }
      } catch {
        // fall through to the download-then-transcode path
      }
    }

    const existing = this.#transcodeJobs.get(videoId);
    if (existing) return await existing;

    const filePath = this.#cacheFilePath(videoId);
    const job = this.#transcodeJob(videoId, initialResolved, filePath);
    const tracked = job.finally(() => {
      if (this.#transcodeJobs.get(videoId) === tracked) {
        this.#transcodeJobs.delete(videoId);
      }
    });
    this.#transcodeJobs.set(videoId, tracked);
    return await tracked;
  }

  async #transcodeJob(
    videoId: string,
    initialResolved: ResolvedAudio,
    filePath: string,
  ): Promise<string> {
    mkdirSync(this.#config.cacheDir, { recursive: true });
    const suffix = `${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const tmpPath = `${filePath}.${suffix}.part`;
    const inputPath = `${filePath}.${suffix}.input`;

    try {
      let resolved = await this.#ensureContentLength(videoId, initialResolved);
      let response = await this.#fetchSource(
        resolved,
        this.#upstreamRange(resolved),
        { signal: this.#shutdown.signal },
      );

      if ([401, 403, 404, 410].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        this.#cache.delete(videoId);
        resolved = await this.#ensureContentLength(
          videoId,
          await this.resolve(videoId, true),
        );
        response = await this.#fetchSource(
          resolved,
          this.#upstreamRange(resolved),
          { signal: this.#shutdown.signal },
        );
      }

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
      await this.#runFfmpeg(inputPath, tmpPath);
      renameSync(tmpPath, filePath);
      this.pruneCache();
      return filePath;
    } catch (error) {
      rmSync(tmpPath, { force: true });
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

  async #runFfmpeg(inputPath: string, outputPath: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.#config.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          inputPath,
          '-vn',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '4',
          '-f',
          'mp3',
          outputPath,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      this.#activeChildren.add(child);

      let stderr = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.#activeChildren.delete(child);
        if (error) reject(error);
        else resolve();
      };

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.once('error', (error) => {
        finish(
          new Error(
            `ffmpeg could not start (${this.#config.ffmpegPath}): ${error.message}`,
          ),
        );
      });
      child.once('close', (code) => {
        if (code === 0) {
          finish();
        } else {
          finish(
            new AppError(
              502,
              `ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 500)}`,
              'TRANSCODE_FAILED',
            ),
          );
        }
      });
    });
  }

  async #serveFile(
    filePath: string,
    rangeHeader: string | undefined,
    method: 'GET' | 'HEAD',
    signal?: AbortSignal,
  ): Promise<Response> {
    const { size } = statSync(filePath);
    let range: ByteRange | null = null;
    if (rangeHeader !== undefined) {
      try {
        range = parseByteRange(rangeHeader, size);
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

    const start = range?.start ?? 0;
    const end = range?.end ?? Math.max(0, size - 1);
    const length = size === 0 ? 0 : end - start + 1;
    const headers = new Headers({
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(length),
      'Cache-Control': 'no-store',
    });

    if (range) {
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    }

    if (method === 'HEAD' || size === 0) {
      return new Response(null, {
        status: range ? 206 : 200,
        headers,
      });
    }

    const stream = createReadStream(filePath, { start, end });
    if (signal) {
      const onAbort = () => stream.destroy();
      if (signal.aborted) stream.destroy();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        stream.once('close', () => signal.removeEventListener('abort', onAbort));
      }
    }
    return new Response(
      Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
      {
        status: range ? 206 : 200,
        headers,
      },
    );
  }
}
