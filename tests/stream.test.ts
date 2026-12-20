import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { Config } from '../src/config.js';
import { AppError } from '../src/errors.js';
import type { YouTubeService } from '../src/youtube/client.js';
import { StreamService } from '../src/youtube/stream.js';

interface UpstreamRequestRecord {
  url: string;
  headers: IncomingMessage['headers'];
}

interface FakeUpstream {
  url: string;
  requests: UpstreamRequestRecord[];
  close(): Promise<void>;
}

async function startUpstream(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
  ) => void,
): Promise<FakeUpstream> {
  const requests: UpstreamRequestRecord[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push({ url, headers: req.headers });
    handler(req, res, url);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function serveRange(
  req: IncomingMessage,
  res: ServerResponse,
  data: Buffer,
  status = 200,
): void {
  if (status !== 200) {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end('upstream error');
    return;
  }
  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(data.length),
      'Accept-Ranges': 'bytes',
    });
    res.end(data);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader));
  if (!match) {
    res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
    res.end();
    return;
  }
  const [, rawStart, rawEnd] = match;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    start = Math.max(data.length - suffix, 0);
    end = data.length - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(Number(rawEnd), data.length - 1) : data.length - 1;
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= data.length ||
    end < start
  ) {
    res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
    res.end();
    return;
  }
  const chunk = data.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Type': 'audio/mp4',
    'Content-Length': String(chunk.length),
    'Content-Range': `bytes ${start}-${end}/${data.length}`,
    'Accept-Ranges': 'bytes',
  });
  res.end(chunk);
}

interface StreamFixture {
  stream: StreamService;
  config: Config;
  getInfoCalls: () => number;
  close: () => void;
}

function createFixture(options: {
  sourceUrl: (resolveCall: number) => string;
  format?: Partial<{
    mime_type: string;
    has_video: boolean;
    has_audio: boolean;
    content_length: number | undefined;
  }>;
  requiresTranscode?: boolean;
  config?: Partial<Config>;
  playerToken?: (videoId: string) => Promise<string | undefined>;
}): StreamFixture {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-stream-'));
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    cacheDir: join(dir, 'cache'),
    stateFile: join(dir, 'state.json'),
    disablePoToken: true,
    poTokenAttempts: 1,
    audioPreference: 'aac',
    ffmpegPath: 'ffmpeg',
    streamCacheTtlMs: 5000,
    upstreamTimeoutMs: 2000,
    cacheMaxBytes: 512 * 1024 * 1024,
    cacheMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    ...options.config,
  };
  let infoCalls = 0;
  const format = {
    itag: 140,
    mime_type: options.format?.mime_type ?? 'audio/mp4',
    has_audio: options.format?.has_audio ?? true,
    has_video: options.format?.has_video ?? false,
    bitrate: 128_000,
    is_original: true,
    content_length: options.format?.content_length,
    async decipher() {
      return options.sourceUrl(infoCalls);
    },
  };
  const yt = {
    music: {
      async getInfo() {
        infoCalls += 1;
        return {
          playability_status: { status: 'OK' },
          streaming_data: { formats: [], adaptive_formats: [format] },
        };
      },
    },
    session: {
      player: { po_token: 'session-token' },
      context: { client: { userAgent: 'test-agent' } },
    },
  };
  const youtube = {
    ready: async () => ({ yt }),
    playerToken: options.playerToken ?? (async () => 'tok'),
  } as unknown as YouTubeService;
  const stream = new StreamService(youtube, config);
  return {
    stream,
    config,
    getInfoCalls: () => infoCalls,
    close: () => {
      stream.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const DATA = Buffer.from('0123456789');

test('direct stream supports full GET, Range, suffix Range, HEAD and 416', async () => {
  const upstream = await startUpstream((req, res) => serveRange(req, res, DATA));
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: DATA.length },
  });
  try {
    const full = await fixture.stream.open('aaaaaaaaaaa');
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-length'), '10');
    assert.equal(full.headers.get('content-type'), 'audio/mp4');
    assert.equal(Buffer.from(await full.arrayBuffer()).toString(), '0123456789');

    const partial = await fixture.stream.open('aaaaaaaaaaa', 'bytes=2-5');
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(partial.headers.get('content-length'), '4');
    assert.equal(Buffer.from(await partial.arrayBuffer()).toString(), '2345');

    const suffix = await fixture.stream.open('aaaaaaaaaaa', 'bytes=-3');
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
    assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), '789');
    const lastRequest = upstream.requests.at(-1)!;
    assert.equal(lastRequest.headers.range, 'bytes=7-9');

    const head = await fixture.stream.open('aaaaaaaaaaa', undefined, {
      method: 'HEAD',
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(head.body, null);

    const headRange = await fixture.stream.open('aaaaaaaaaaa', 'bytes=0-3', {
      method: 'HEAD',
    });
    assert.equal(headRange.status, 206);
    assert.equal(headRange.headers.get('content-range'), 'bytes 0-3/10');
    assert.equal(headRange.headers.get('content-length'), '4');
    assert.equal(headRange.body, null);

    const unsatisfiable = await fixture.stream.open(
      'aaaaaaaaaaa',
      'bytes=20-30',
    );
    assert.equal(unsatisfiable.status, 416);
    assert.equal(
      unsatisfiable.headers.get('content-range'),
      'bytes */10',
    );

    const malformed = await fixture.stream.open('aaaaaaaaaaa', 'bytes=0-1,3-4');
    assert.equal(malformed.status, 416);

    const zeroSuffix = await fixture.stream.open('aaaaaaaaaaa', 'bytes=-0');
    assert.equal(zeroSuffix.status, 416);
  } finally {
    fixture.close();
    await upstream.close();
  }
});

test('HEAD does not perform an upstream body fetch when length is known', async () => {
  const upstream = await startUpstream((req, res) => serveRange(req, res, DATA));
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: DATA.length },
  });
  try {
    const head = await fixture.stream.open('aaaaaaaaaaa', undefined, {
      method: 'HEAD',
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(upstream.requests.length, 0);
  } finally {
    fixture.close();
    await upstream.close();
  }
});

test('unknown content length is probed and exposed correctly', async () => {
  const upstream = await startUpstream((req, res) => serveRange(req, res, DATA));
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: undefined },
  });
  try {
    const response = await fixture.stream.open('aaaaaaaaaaa');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), '10');
    assert.equal(Buffer.from(await response.arrayBuffer()).toString(), '0123456789');
    assert.equal(upstream.requests.length, 2);
    assert.equal(upstream.requests[0]!.headers.range, 'bytes=0-1023');
    assert.equal(upstream.requests[1]!.headers.range, 'bytes=0-9');
  } finally {
    fixture.close();
    await upstream.close();
  }
});

test('stale upstream URL refreshes once on 403', async () => {
  const upstream = await startUpstream((req, res, url) => {
    if (url.startsWith('/first')) {
      serveRange(req, res, DATA, 403);
    } else {
      serveRange(req, res, DATA);
    }
  });
  const fixture = createFixture({
    sourceUrl: (call) => `${upstream.url}/${call === 1 ? 'first' : 'second'}`,
    format: { content_length: DATA.length },
  });
  try {
    const response = await fixture.stream.open('aaaaaaaaaaa', 'bytes=0-4');
    assert.equal(response.status, 206);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString(), '01234');
    assert.equal(fixture.getInfoCalls(), 2);
    assert.deepEqual(
      upstream.requests.map((item) => item.url),
      ['/first', '/second'],
    );
    assert.equal(upstream.requests[0]!.headers.range, 'bytes=0-4');
    assert.equal(upstream.requests[1]!.headers.range, 'bytes=0-4');
  } finally {
    fixture.close();
    await upstream.close();
  }
});

test('client abort propagates to the upstream request', async () => {
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  let requestClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    requestClosed = resolve;
  });
  const upstream = await startUpstream((req, res) => {
    requestStarted();
    req.on('close', () => requestClosed());
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Length': '10',
      'Content-Range': 'bytes 0-9/10',
    });
    res.write(DATA.subarray(0, 2));
    // Keep the response open until aborted.
  });
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: DATA.length },
  });
  try {
    const controller = new AbortController();
    const openPromise = fixture.stream.open('aaaaaaaaaaa', undefined, {
      signal: controller.signal,
    });
    await started;
    controller.abort();
    await assert.rejects(
      () => openPromise,
      (error: unknown) =>
        error instanceof AppError && error.code === 'REQUEST_ABORTED',
    );
    const aborted = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(aborted, true);
  } finally {
    fixture.close();
    await upstream.close();
  }
});

test('upstream header timeout produces UPSTREAM_TIMEOUT', async () => {
  const upstream = await startUpstream(() => {
    // Never respond.
  });
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/track`,
    format: { content_length: DATA.length },
    config: { upstreamTimeoutMs: 50 },
  });
  try {
    await assert.rejects(
      () => fixture.stream.open('aaaaaaaaaaa'),
      (error: unknown) =>
        error instanceof AppError && error.code === 'UPSTREAM_TIMEOUT',
    );
  } finally {
    fixture.close();
    await upstream.close();
  }
});

function createFakeFfmpeg(scriptPath: string, failProgressive: boolean): void {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const isPipe = args.includes('pipe:0') && args[args.length - 1] === 'pipe:1';
const prefix = Buffer.from('MP3:');
if (isPipe) {
  if (${failProgressive ? 'true' : 'false'}) {
    process.stderr.write('progressive unsupported');
    process.exit(1);
  }
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    process.stdout.write(Buffer.concat([prefix, ...chunks]));
  });
} else {
  const input = args[args.indexOf('-i') + 1];
  const output = args[args.length - 1];
  fs.writeFileSync(output, Buffer.concat([prefix, fs.readFileSync(input)]));
}
`;
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
}

async function waitForFile(path: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test('transcode streams progressively and caches the result', async () => {
  const upstream = await startUpstream((req, res) => serveRange(req, res, DATA));
  const scriptDir = mkdtempSync(join(tmpdir(), 'yt-audio-ffmpeg-'));
  const ffmpegPath = join(scriptDir, 'fake-ffmpeg.cjs');
  createFakeFfmpeg(ffmpegPath, false);
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/combined`,
    format: {
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      content_length: DATA.length,
    },
    config: { ffmpegPath },
  });
  try {
    const response = await fixture.stream.open('aaaaaaaaaaa');
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.toString(), `MP3:${DATA.toString()}`);

    const cachePath = join(fixture.config.cacheDir, 'aaaaaaaaaaa.mp3');
    await waitForFile(cachePath);

    const ranged = await fixture.stream.open('aaaaaaaaaaa', 'bytes=-5');
    assert.equal(ranged.status, 206);
    const expected = body.subarray(body.length - 5);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), expected);
  } finally {
    fixture.close();
    await upstream.close();
    rmSync(scriptDir, { recursive: true, force: true });
  }
});

test('progressive transcode falls back to download-and-transcode', async () => {
  const upstream = await startUpstream((req, res) => serveRange(req, res, DATA));
  const scriptDir = mkdtempSync(join(tmpdir(), 'yt-audio-ffmpeg-fallback-'));
  const ffmpegPath = join(scriptDir, 'fake-ffmpeg.cjs');
  createFakeFfmpeg(ffmpegPath, true);
  const fixture = createFixture({
    sourceUrl: () => `${upstream.url}/combined`,
    format: {
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      content_length: DATA.length,
    },
    config: { ffmpegPath },
  });
  try {
    const response = await fixture.stream.open('aaaaaaaaaaa');
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.toString(), `MP3:${DATA.toString()}`);
    assert.ok(upstream.requests.length >= 2);
  } finally {
    fixture.close();
    await upstream.close();
    rmSync(scriptDir, { recursive: true, force: true });
  }
});

test('fake ffmpeg helper itself responds to file mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-ffmpeg-selftest-'));
  try {
    const scriptPath = join(dir, 'fake.cjs');
    createFakeFfmpeg(scriptPath, false);
    const input = join(dir, 'in.bin');
    const output = join(dir, 'out.mp3');
    writeFileSync(input, 'abc');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(scriptPath, ['-i', input, '-f', 'mp3', output], {
        stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`code ${code}`)),
      );
    });
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(output, 'utf8'), 'MP3:abc');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
