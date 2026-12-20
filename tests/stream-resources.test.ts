import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AppError } from '../src/errors.js';
import {
  createSlowFfmpeg,
  createStreamFixture,
  processAlive,
  startUpstream,
  waitFor,
} from './stream-test-helpers.js';

const CHUNK = Buffer.alloc(16 * 1024, 7);

test('slow reader keeps resource use bounded and disconnect stops upstream work', async () => {
  const totalChunks = 64; // 1 MiB
  let chunksWritten = 0;
  const upstream = await startUpstream((req, res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range));
    const start = match ? Number(match[1]) : 0;
    const totalBytes = totalChunks * CHUNK.length;
    const end = match ? Math.min(Number(match[2]), totalBytes - 1) : totalBytes - 1;
    const firstChunk = Math.floor(start / CHUNK.length);
    const lastChunk = Math.floor(end / CHUNK.length);
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${totalBytes}`,
      'Accept-Ranges': 'bytes',
    });
    let index = firstChunk;
    let stopped = false;
    res.on('close', () => {
      stopped = true;
    });
    const pump = () => {
      if (stopped || res.destroyed) return;
      if (index > lastChunk) {
        res.end();
        return;
      }
      chunksWritten += 1;
      const ok = res.write(CHUNK);
      index += 1;
      if (ok) setTimeout(pump, 1);
      else res.once('drain', pump);
    };
    pump();
  });
  const fixture = createStreamFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: totalChunks * CHUNK.length },
  });
  try {
    const controller = new AbortController();
    const response = await fixture.stream.open('aaaaaaaaaaa', undefined, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const before = process.memoryUsage().rss;
    let received = 0;
    // Read a few small slices slowly, pausing between reads, then disconnect.
    for (let index = 0; index < 4; index += 1) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const during = process.memoryUsage().rss;
    assert.ok(received > 0);
    assert.ok(
      during - before < 64 * 1024 * 1024,
      `RSS grew by ${(during - before) / (1024 * 1024)} MiB during slow read`,
    );
    const writtenBeforeAbort = chunksWritten;
    await reader.cancel('perf check disconnect');
    controller.abort();
    await waitFor(() => upstream.requests[0]?.closed === true, 2000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(
      chunksWritten - writtenBeforeAbort < 16,
      'upstream should stop producing chunks after disconnect',
    );
    assert.ok(
      fixture.stream.stats().activeResolves === 0,
      'no resolve work should remain in flight',
    );
  } finally {
    fixture.close();
    await upstream.close();
    rmSync(fixture.config.dataDir, { recursive: true, force: true });
  }
});

test('abandoned transcode download stops and removes temp files', async () => {
  let requestClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    requestClosed = resolve;
  });
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  const upstream = await startUpstream((req, res) => {
    requestStarted();
    req.on('close', () => requestClosed());
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(64 * CHUNK.length),
      'Content-Range': `bytes 0-${64 * CHUNK.length - 1}/${64 * CHUNK.length}`,
    });
    res.write(CHUNK);
    // Keep the source open until the client aborts.
  });
  const scriptDir = mkdtempSync(join(tmpdir(), 'yt-audio-perf-ffmpeg-'));
  const ffmpegPath = join(scriptDir, 'fake-ffmpeg.cjs');
  createSlowFfmpeg(ffmpegPath, join(scriptDir, 'ffmpeg.pid'));
  const fixture = createStreamFixture({
    sourceUrl: () => `${upstream.url}/combined`,
    format: {
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      content_length: 64 * CHUNK.length,
    },
    config: { ffmpegPath },
  });
  try {
    const controller = new AbortController();
    // A suffix range cannot stream progressively and triggers full download.
    const opening = fixture.stream.open('aaaaaaaaaaa', 'bytes=-5', {
      signal: controller.signal,
    });
    await started;
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await assert.rejects(
      () => opening,
      (error: unknown) =>
        error instanceof AppError && error.code === 'REQUEST_ABORTED',
    );
    const stopped = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(stopped, true);
    await waitFor(() => {
      if (!existsSync(fixture.config.cacheDir)) return true;
      return readdirSync(fixture.config.cacheDir).length === 0;
    });
    assert.equal(fixture.stream.stats().activeTranscodeJobs, 0);
  } finally {
    fixture.close();
    await upstream.close();
    rmSync(scriptDir, { recursive: true, force: true });
    rmSync(fixture.config.dataDir, { recursive: true, force: true });
  }
});

test('disconnecting a progressive transcode kills ffmpeg and stops its source', async () => {
  let requestClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    requestClosed = resolve;
  });
  const upstream = await startUpstream((req, res) => {
    req.on('close', () => requestClosed());
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(64 * CHUNK.length),
      'Content-Range': `bytes 0-${64 * CHUNK.length - 1}/${64 * CHUNK.length}`,
    });
    res.write(CHUNK);
    const timer = setInterval(() => {
      if (!res.destroyed) res.write(CHUNK);
    }, 20);
    timer.unref?.();
    res.on('close', () => clearInterval(timer));
  });
  const scriptDir = mkdtempSync(join(tmpdir(), 'yt-audio-perf-progressive-'));
  const ffmpegPath = join(scriptDir, 'fake-ffmpeg.cjs');
  const pidFile = join(scriptDir, 'ffmpeg.pid');
  createSlowFfmpeg(ffmpegPath, pidFile);
  const fixture = createStreamFixture({
    sourceUrl: () => `${upstream.url}/combined`,
    format: {
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      content_length: 64 * CHUNK.length,
    },
    config: { ffmpegPath },
  });
  try {
    const controller = new AbortController();
    const response = await fixture.stream.open('aaaaaaaaaaa', undefined, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-audio-mode'), 'transcode');
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.byteLength > 0);
    await waitFor(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0);
    assert.equal(processAlive(pid), true);
    controller.abort();
    await reader.cancel('perf check disconnect');
    await waitFor(() => !processAlive(pid), 3000);
    const stopped = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(stopped, true);
    await waitFor(() => {
      if (!existsSync(fixture.config.cacheDir)) return true;
      return readdirSync(fixture.config.cacheDir).length === 0;
    });
  } finally {
    fixture.close();
    await upstream.close();
    rmSync(scriptDir, { recursive: true, force: true });
    rmSync(fixture.config.dataDir, { recursive: true, force: true });
  }
});
