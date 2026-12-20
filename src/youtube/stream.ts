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
import { pruneCacheDir } from '../util/cache.js';
import { logger } from '../util/logger.js';

import { scopedPlayer, type YouTubeService } from './client.js';
import { mapYouTubeError, playabilityError } from './errors.js';
import { selectAudioFormat } from './formats.js';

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

interface StreamHeaderInput {
  contentType: string;
  requestedRange: boolean;
  range: ByteRange | null;
  totalSize?: number;
  upstreamContentLength?: string | null;
  upstreamContentRange?: string | null;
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
      maxBytes: this.#config.cacheMaxBytes,
      maxAgeMs: this.#config.cacheMaxAgeMs,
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
    range: RangeSpec | undefined,
    signal?: AbortSignal,
  ): Promise<{ resolved: ResolvedAudio; response: Response }> {
    let resolved = await this.resolve(videoId);
    resolved = await this.#ensureContentLength(videoId, resolved, signal);
    let response = await this.#fetchSource(
      resolved,
      this.#upstreamRange(resolved, range),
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
        this.#upstreamRange(resolved, range),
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
    const resolved = await this.resolve(videoId);

    if (resolved.requiresTranscode) {
      return await this.#openTranscode(request);
    }
    return await this.#openDirect(request);
  }

  async #openDirect(request: StreamRequest): Promise<Response> {
    const { videoId, range, method, signal } = request;
    const requestedRange = range !== undefined;
    let resolved = await this.resolve(videoId);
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
    const filePath = await this.#ensureTranscoded(request.videoId);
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
        const filePath = await existing.promise;
        return await this.#serveFile(request, filePath);
      } catch (error) {
        if (signal?.aborted) {
          throw new AppError(499, 'Client closed request', 'REQUEST_ABORTED');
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
        throw new AppError(499, 'Client closed request', 'REQUEST_ABORTED');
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

  async #ensureTranscoded(videoId: string): Promise<string> {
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
    const job = this.#transcodeJob(videoId, filePath);
    const tracked = job.finally(() => {
      if (this.#transcodeJobs.get(videoId) === tracked) {
        this.#transcodeJobs.delete(videoId);
      }
    });
    this.#transcodeJobs.set(videoId, tracked);
    return await tracked;
  }

  async #transcodeJob(videoId: string, filePath: string): Promise<string> {
    mkdirSync(this.#config.cacheDir, { recursive: true });
    const tmpPath = tempPathFor(filePath, 'part');
    const inputPath = tempPathFor(filePath, 'input');

    try {
      const { response } = await this.#fetchWithRefresh(
        videoId,
        undefined,
        this.#shutdown.signal,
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
      const child = this.#spawnFfmpeg(inputPath, outputPath, false);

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
