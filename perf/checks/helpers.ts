import assert from 'node:assert/strict';
import {
  chmodSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';

import type { Config } from '../../src/config.js';
import type { YouTubeService } from '../../src/youtube/client.js';
import { StreamService } from '../../src/youtube/stream.js';
import { testConfig } from '../../tests/test-config.js';

export interface UpstreamRecord {
  url: string;
  headers: IncomingMessage['headers'];
  closed: boolean;
}

export interface FakeUpstream {
  url: string;
  requests: UpstreamRecord[];
  bytesWritten: () => number;
  close: () => Promise<void>;
}

export async function startUpstream(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
    record: UpstreamRecord,
  ) => void,
): Promise<FakeUpstream> {
  const requests: UpstreamRecord[] = [];
  const sockets = new Set<Socket>();
  let written = 0;
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const record: UpstreamRecord = {
      url,
      headers: req.headers,
      closed: false,
    };
    requests.push(record);
    res.on('close', () => {
      record.closed = true;
    });
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    (res as { write: typeof res.write }).write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk) written += Buffer.byteLength(chunk as never);
      return originalWrite(chunk as never, ...(args as never[]));
    }) as typeof res.write;
    (res as { end: typeof res.end }).end = ((chunk?: unknown, ...args: unknown[]) => {
      if (typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        written += Buffer.byteLength(chunk as never);
      }
      return originalEnd(chunk as never, ...(args as never[]));
    }) as typeof res.end;
    handler(req, res, url, record);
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
    bytesWritten: () => written,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function createFakeFfmpeg(scriptPath: string): void {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const pidIndex = args.indexOf('--pid-file');
const pidFile = pidIndex >= 0 ? args[pidIndex + 1] : null;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const isPipe = args.includes('pipe:0') && args[args.length - 1] === 'pipe:1';
const prefix = Buffer.from('MP3:');
if (isPipe) {
  process.stdin.on('data', (chunk) => {
    process.stdout.write(Buffer.concat([prefix, chunk]));
  });
  process.stdin.on('end', () => process.stdout.end());
} else {
  const input = args[args.indexOf('-i') + 1];
  const output = args[args.length - 1];
  fs.writeFileSync(output, Buffer.concat([prefix, fs.readFileSync(input)]));
}
`;
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
}

export function createSlowFfmpeg(scriptPath: string, pidFile: string): void {
  const script = `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.on('data', (chunk) => {
  process.stdout.write(Buffer.concat([Buffer.from('MP3:'), chunk]));
});
process.stdin.on('end', () => process.stdout.end());
setInterval(() => {}, 1000);
`;
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
}

export interface StreamFixture {
  stream: StreamService;
  config: Config;
  getInfoCalls: () => number;
  close: () => void;
}

export function createStreamFixture(options: {
  sourceUrl: (resolveCall: number, videoId: string) => string;
  format?: Partial<{
    mime_type: string;
    has_video: boolean;
    has_audio: boolean;
    content_length: number | undefined;
  }>;
  config?: Partial<Config>;
  onGetInfo?: (videoId: string) => Promise<void> | void;
  onDecipher?: (videoId: string) => Promise<void> | void;
  playerToken?: (videoId: string) => Promise<string | undefined>;
}): StreamFixture {
  const config = testConfig({
    streamCacheTtlMs: 5000,
    upstreamTimeoutMs: 5000,
    ...options.config,
  });
  let infoCalls = 0;
  const makeFormat = (videoId: string, call: number) => ({
    itag: 140,
    mime_type: options.format?.mime_type ?? 'audio/mp4',
    has_audio: options.format?.has_audio ?? true,
    has_video: options.format?.has_video ?? false,
    bitrate: 128_000,
    is_original: true,
    content_length: options.format?.content_length,
    async decipher() {
      await options.onDecipher?.(videoId);
      return options.sourceUrl(call, videoId);
    },
  });
  const yt = {
    music: {
      async getInfo(videoId: string) {
        await options.onGetInfo?.(videoId);
        infoCalls += 1;
        return {
          playability_status: { status: 'OK' },
          streaming_data: {
            formats: [],
            adaptive_formats: [makeFormat(videoId, infoCalls)],
          },
        };
      },
    },
    session: {
      player: { po_token: 'session-token' },
      context: { client: { userAgent: 'perf-check-agent' } },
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
    },
  };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
