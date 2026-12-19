import { spawn } from 'node:child_process';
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
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { Config } from '../config.js';
import { AppError, errorMessage } from '../errors.js';
import { parseByteRange } from '../http/range.js';

import type { YouTubeService } from './client.js';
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

export class StreamService {
  readonly #youtube: YouTubeService;
  readonly #config: Config;
  readonly #cache = new Map<string, ResolvedAudio>();
  readonly #transcodeJobs = new Map<string, Promise<string>>();

  constructor(youtube: YouTubeService, config: Config) {
    this.#youtube = youtube;
    this.#config = config;
  }

  async resolve(videoId: string, force = false): Promise<ResolvedAudio> {
    const now = Date.now();
    const cached = this.#cache.get(videoId);
    if (
      !force &&
      cached &&
      now - cached.resolvedAt < this.#config.streamCacheTtlMs
    ) {
      return cached;
    }

    const { yt } = await this.#youtube.ready();

    let info;
    try {
      info = await yt.music.getInfo(videoId);
    } catch (error) {
      throw new AppError(
        502,
        `Could not fetch track info: ${errorMessage(error)}`,
        'YT_INFO_FAILED',
        { cause: error },
      );
    }

    const playability = info.playability_status;
    if (playability && playability.status !== 'OK') {
      const reason = playability.reason || playability.status;
      throw new AppError(
        422,
        `Track is not playable (${playability.status}: ${reason})`,
        'TRACK_NOT_PLAYABLE',
      );
    }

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

    if (yt.session.player) {
      try {
        const playerToken = await this.#youtube.playerToken(videoId);
        if (playerToken) {
          yt.session.player.po_token = playerToken;
        }
      } catch (error) {
        console.warn(
          `[youtube] Could not mint playback PoToken: ${errorMessage(error)}`,
        );
      }
    }

    let sourceUrl: string;
    try {
      sourceUrl = await format.decipher(yt.session.player);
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
      resolvedAt: now,
      userAgent: yt.session.context.client.userAgent || DEFAULT_USER_AGENT,
    };

    this.#cache.set(videoId, resolved);
    return resolved;
  }

  async #fetchSource(
    resolved: ResolvedAudio,
    rangeHeader?: string,
  ): Promise<Response> {
    return await fetch(resolved.sourceUrl, {
      headers: {
        'User-Agent': resolved.userAgent,
        Accept: '*/*',
        Range: rangeHeader ?? 'bytes=0-',
        Referer: 'https://music.youtube.com/',
        Origin: 'https://music.youtube.com',
      },
      redirect: 'follow',
    });
  }

  async #fetchWithRefresh(
    videoId: string,
    rangeHeader?: string,
  ): Promise<{ resolved: ResolvedAudio; response: Response }> {
    let resolved = await this.resolve(videoId);
    resolved = await this.#ensureContentLength(videoId, resolved);
    const upstreamRange = this.#upstreamRange(resolved, rangeHeader);
    let response = await this.#fetchSource(resolved, upstreamRange);

    if ([401, 403, 404, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      this.#cache.delete(videoId);
      resolved = await this.#ensureContentLength(
        videoId,
        await this.resolve(videoId, true),
      );
      response = await this.#fetchSource(
        resolved,
        this.#upstreamRange(resolved, rangeHeader),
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
  ): string {
    const size =
      resolved.contentLength && resolved.contentLength > 0
        ? resolved.contentLength
        : undefined;

    if (!rangeHeader) {
      return size ? `bytes=0-${size - 1}` : 'bytes=0-1023';
    }

    if (size) {
      try {
        const range = parseByteRange(rangeHeader, size);
        if (range) return `bytes=${range.start}-${range.end}`;
      } catch {
        // Let upstream answer 416 for unsatisfiable ranges.
        return rangeHeader;
      }
    }

    return rangeHeader;
  }

  async #ensureContentLength(
    videoId: string,
    resolved: ResolvedAudio,
  ): Promise<ResolvedAudio> {
    if (resolved.contentLength && resolved.contentLength > 0) return resolved;

    const probe = await this.#fetchSource(resolved, 'bytes=0-1023');
    try {
      let total: number | undefined;
      const contentRange = probe.headers.get('content-range');
      if (probe.status === 206 && contentRange) {
        const raw = contentRange.split('/')[1];
        const parsed = raw ? Number(raw) : NaN;
        if (Number.isFinite(parsed) && parsed > 0) total = parsed;
      } else if (probe.status === 200) {
        const parsed = Number(probe.headers.get('content-length'));
        if (Number.isFinite(parsed) && parsed > 0) total = parsed;
      }

      if (total) {
        const updated: ResolvedAudio = { ...resolved, contentLength: total };
        this.#cache.set(videoId, updated);
        return updated;
      }
      return resolved;
    } finally {
      await probe.body?.cancel().catch(() => undefined);
    }
  }

  async open(videoId: string, rangeHeader?: string): Promise<Response> {
    if (rangeHeader && !/^bytes=\d*-\d*$/.test(rangeHeader.trim())) {
      return new Response(null, {
        status: 416,
        headers: { 'Accept-Ranges': 'bytes' },
      });
    }

    const resolved = await this.resolve(videoId);

    if (resolved.requiresTranscode) {
      const filePath = await this.#ensureTranscoded(videoId, resolved);
      return this.#serveFile(filePath, rangeHeader);
    }

    return await this.#openDirect(videoId, rangeHeader);
  }

  async #openDirect(
    videoId: string,
    rangeHeader?: string,
  ): Promise<Response> {
    // Validate/normalize the client range against the known content length
    // before talking to upstream.
    let resolved = await this.resolve(videoId);
    resolved = await this.#ensureContentLength(videoId, resolved);
    if (rangeHeader && resolved.contentLength) {
      try {
        parseByteRange(rangeHeader, resolved.contentLength);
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

    const { resolved: latest, response } = await this.#fetchWithRefresh(
      videoId,
      rangeHeader,
    );

    if (response.status === 416) {
      const headers = new Headers();
      const contentRange = response.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);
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
    const contentRange = response.headers.get('content-range');

    if (rangeHeader) {
      if (contentRange) headers.set('Content-Range', contentRange);
      if (contentLength) headers.set('Content-Length', contentLength);
      return new Response(response.body, {
        status: response.status === 206 ? 206 : 200,
        headers,
      });
    }

    // The upstream request covered the full known track; expose it to the
    // client as a normal 200 even though googlevideo answered with 206.
    const total = latest.contentLength;
    if (total) {
      headers.set('Content-Length', String(total));
    } else if (response.status === 206 && contentRange) {
      const rawTotal = contentRange.split('/')[1];
      if (rawTotal && rawTotal !== '*') headers.set('Content-Length', rawTotal);
    } else if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    return new Response(response.body, { status: 200, headers });
  }

  #cacheFilePath(videoId: string) {
    return join(this.#config.cacheDir, `${videoId}.mp3`);
  }

  async #ensureTranscoded(
    videoId: string,
    initialResolved: ResolvedAudio,
  ): Promise<string> {
    const filePath = this.#cacheFilePath(videoId);
    if (existsSync(filePath) && statSync(filePath).size > 14) {
      return filePath;
    }

    const existing = this.#transcodeJobs.get(videoId);
    if (existing) return await existing;

    const job = this.#transcodeJob(videoId, initialResolved, filePath);
    const tracked = job.finally(() => {
      this.#transcodeJobs.delete(videoId);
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
    const suffix = `${process.pid}.${Date.now()}`;
    const tmpPath = `${filePath}.${suffix}.part`;
    const inputPath = `${filePath}.${suffix}.input`;

    try {
      let resolved = await this.#ensureContentLength(videoId, initialResolved);
      let response = await this.#fetchSource(
        resolved,
        this.#upstreamRange(resolved),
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

      let stderr = '';
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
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

  #serveFile(filePath: string, rangeHeader?: string): Response {
    const { size } = statSync(filePath);
    let range;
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

    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const stream = createReadStream(filePath, { start, end });
    const headers = new Headers({
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'no-store',
    });

    if (range) {
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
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
