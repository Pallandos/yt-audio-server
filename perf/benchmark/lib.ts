import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { cpus, freemem, hostname, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface CliArgs {
  [key: string]: string | boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

export function stringArg(
  args: CliArgs,
  key: string,
  fallback?: string,
): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : fallback;
}

export function numberArg(
  args: CliArgs,
  key: string,
  fallback: number,
): number {
  const value = args[key];
  if (typeof value !== 'string') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function listArg(args: CliArgs, key: string): string[] {
  const value = args[key];
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function booleanArg(
  args: CliArgs,
  key: string,
  fallback = false,
): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'no'].includes(value.toLowerCase());
}

export function sanitizeArgs(args: CliArgs): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (/token|password|secret|cookie/i.test(key)) {
      clean[key] = value ? '[redacted]' : '';
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export interface SummaryStats {
  n: number;
  min: number;
  median: number;
  mean: number;
  max: number;
}

export function summarize(values: number[]): SummaryStats | null {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? (sorted[middle - 1]! + sorted[middle]!) / 2
      : sorted[middle]!;
  return {
    n: sorted.length,
    min: sorted[0]!,
    median,
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    max: sorted[sorted.length - 1]!,
  };
}

export function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function gitInfo(dir: string): Record<string, unknown> | null {
  const run = (args: string[]) =>
    spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  try {
    const commit = run(['rev-parse', 'HEAD']).stdout?.trim();
    const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']).stdout?.trim();
    const status = run(['status', '--porcelain']).stdout?.trim();
    return {
      commit: commit || null,
      branch: branch || null,
      dirty: Boolean(status),
    };
  } catch {
    return null;
  }
}

export function hostInfo(): Record<string, unknown> {
  const cpuList = cpus();
  return {
    hostname: hostname(),
    platform: platform(),
    release: release(),
    arch: process.arch,
    node: process.version,
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    totalMemBytes: totalmem(),
    freeMemBytes: freemem(),
    clockTicksPerSecond: 100,
  };
}

export async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address !== 'object') {
        server.close();
        reject(new Error('Could not allocate a local port'));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

export function directoryBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const walk = (current: string) => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      try {
        const stat = statSync(full);
        if (stat.isDirectory()) walk(full);
        else total += stat.size;
      } catch {
        // ignore races
      }
    }
  };
  walk(dir);
  return total;
}

export function fileCount(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  const walk = (current: string) => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      try {
        if (statSync(full).isDirectory()) walk(full);
        else count += 1;
      } catch {
        // ignore
      }
    }
  };
  walk(dir);
  return count;
}

export interface ProcessSample {
  atMs: number;
  rssBytes: number;
  cpuTicks: number;
  cpuPercent: number;
  cacheBytes?: number;
  cacheFiles?: number;
}

function readProcessSample(
  pid: number,
): { rssBytes: number; cpuTicks: number } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // Field 14 utime and 15 stime after the comm field (fields[0] is state).
    const utime = Number(fields[11] ?? 0);
    const stime = Number(fields[12] ?? 0);
    let rssBytes = 0;
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      if (match) rssBytes = Number(match[1]) * 1024;
    } catch {
      // ignore
    }
    return { rssBytes, cpuTicks: utime + stime };
  } catch {
    return null;
  }
}

export class ProcessSampler {
  readonly #pid: number;
  readonly #intervalMs: number;
  readonly #cacheDir?: string;
  readonly #startedAt = Date.now();
  readonly #samples: ProcessSample[] = [];
  #timer: NodeJS.Timeout | null = null;
  #lastTicks: number | null = null;
  #lastAt = this.#startedAt;

  constructor(pid: number, intervalMs = 1000, cacheDir?: string) {
    this.#pid = pid;
    this.#intervalMs = intervalMs;
    this.#cacheDir = cacheDir;
  }

  start(): void {
    this.sample();
    this.#timer = setInterval(() => this.sample(), this.#intervalMs);
    this.#timer.unref?.();
  }

  sample(): void {
    const raw = readProcessSample(this.#pid);
    if (!raw) return;
    const now = Date.now();
    let cpuPercent = 0;
    if (this.#lastTicks !== null) {
      const deltaTicks = raw.cpuTicks - this.#lastTicks;
      const deltaSec = Math.max(0.001, (now - this.#lastAt) / 1000);
      cpuPercent = (deltaTicks / 100 / deltaSec) * 100;
    }
    this.#lastTicks = raw.cpuTicks;
    this.#lastAt = now;
    this.#samples.push({
      atMs: now - this.#startedAt,
      rssBytes: raw.rssBytes,
      cpuTicks: raw.cpuTicks,
      cpuPercent,
      ...(this.#cacheDir
        ? {
            cacheBytes: directoryBytes(this.#cacheDir),
            cacheFiles: fileCount(this.#cacheDir),
          }
        : {}),
    });
  }

  stop(): ProcessSample[] {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.sample();
    return [...this.#samples];
  }
}

export interface SamplerSummary {
  samples: number;
  durationMs: number;
  rssStartBytes: number | null;
  rssEndBytes: number | null;
  rssDeltaBytes: number | null;
  rssMaxBytes: number | null;
  rssMedianBytes: number | null;
  cpuPercentMedian: number | null;
  cpuPercentMax: number | null;
  cacheBytesStart: number | null;
  cacheBytesEnd: number | null;
  cacheBytesMax: number | null;
  cacheFilesStart: number | null;
  cacheFilesEnd: number | null;
  peakCacheFiles: number | null;
}

export function summarizeSamples(samples: ProcessSample[]): SamplerSummary {
  if (samples.length === 0) {
    return {
      samples: 0,
      durationMs: 0,
      rssStartBytes: null,
      rssEndBytes: null,
      rssDeltaBytes: null,
      rssMaxBytes: null,
      rssMedianBytes: null,
      cpuPercentMedian: null,
      cpuPercentMax: null,
      cacheBytesStart: null,
      cacheBytesEnd: null,
      cacheBytesMax: null,
      cacheFilesStart: null,
      cacheFilesEnd: null,
      peakCacheFiles: null,
    };
  }
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const rssValues = samples.map((sample) => sample.rssBytes);
  const cpuValues = samples.map((sample) => sample.cpuPercent);
  const cacheSamples = samples.filter(
    (sample) => sample.cacheBytes !== undefined,
  );
  return {
    samples: samples.length,
    durationMs: last.atMs,
    rssStartBytes: first.rssBytes,
    rssEndBytes: last.rssBytes,
    rssDeltaBytes: last.rssBytes - first.rssBytes,
    rssMaxBytes: Math.max(...rssValues),
    rssMedianBytes: summarize(rssValues)?.median ?? null,
    cpuPercentMedian: summarize(cpuValues)?.median ?? null,
    cpuPercentMax: summarize(cpuValues)?.max ?? null,
    cacheBytesStart: cacheSamples[0]?.cacheBytes ?? null,
    cacheBytesEnd: cacheSamples.at(-1)?.cacheBytes ?? null,
    cacheBytesMax:
      cacheSamples.length > 0
        ? Math.max(...cacheSamples.map((sample) => sample.cacheBytes ?? 0))
        : null,
    cacheFilesStart: cacheSamples[0]?.cacheFiles ?? null,
    cacheFilesEnd: cacheSamples.at(-1)?.cacheFiles ?? null,
    peakCacheFiles:
      cacheSamples.length > 0
        ? Math.max(...cacheSamples.map((sample) => sample.cacheFiles ?? 0))
        : null,
  };
}

export interface LogEntry {
  time?: string;
  level?: string;
  msg?: string;
  [key: string]: unknown;
}

export interface SpawnServerOptions {
  repoDir: string;
  port?: number;
  dataDir?: string;
  cacheDirOverride?: string;
  token?: string;
  waitReadyMs?: number;
  env?: Record<string, string | undefined>;
}

export interface SpawnedServer {
  repoDir: string;
  port: number;
  baseUrl: string;
  pid: number;
  dataDir: string;
  cacheDir: string;
  logs: LogEntry[];
  rawStderr: string[];
  process: ChildProcess;
  stop: () => Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
}

export function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function withToken(url: string, token?: string): string {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

export async function waitForHealth(
  baseUrl: string,
  token: string | undefined,
  timeoutMs = 60_000,
  requireYouTubeReady = true,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        headers: authHeaders(token),
      });
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        const youtube = body.youtube as { state?: string; message?: string };
        if (
          !requireYouTubeReady ||
          youtube?.state === 'ready'
        ) {
          return body;
        }
        if (youtube?.state === 'error') {
          throw new Error(
            `YouTube initialization failed: ${youtube.message ?? 'unknown error'}`,
          );
        }
        lastError = new Error(
          `YouTube still ${youtube?.state ?? 'unknown'}`,
        );
      } else {
        lastError = new Error(`health returned HTTP ${response.status}`);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('YouTube initialization failed')
      ) {
        throw error;
      }
      lastError = error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(
    `Server did not become ready within ${timeoutMs}ms: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

export async function startServer(
  options: SpawnServerOptions,
): Promise<SpawnedServer> {
  const repoDir = resolve(options.repoDir);
  const port = options.port ?? (await getFreePort());
  const dataDir =
    options.dataDir ??
    mkdtempSync(join(tmpdir(), 'yt-audio-perf-data-'));
  const cacheDir = options.cacheDirOverride ?? join(dataDir, 'cache');
  mkdirSync(dataDir, { recursive: true });

  const localTsx = join(repoDir, 'node_modules', '.bin', 'tsx');
  const fallbackTsx = join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const tsxPath = existsSync(localTsx)
    ? localTsx
    : existsSync(fallbackTsx)
      ? fallbackTsx
      : 'tsx';

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    LOG_LEVEL: process.env.PERF_SERVER_LOG_LEVEL ?? 'info',
    ...(options.token ? { AUTH_TOKEN: options.token } : {}),
    ...options.env,
  };

  const child = spawn(tsxPath, [join(repoDir, 'src', 'index.ts')], {
    cwd: repoDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logs: LogEntry[] = [];
  const rawStderr: string[] = [];
  const parseLines = (chunk: Buffer, intoLogs: boolean) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!intoLogs) {
        rawStderr.push(trimmed);
        continue;
      }
      try {
        logs.push(JSON.parse(trimmed) as LogEntry);
      } catch {
        rawStderr.push(trimmed);
      }
    }
  };
  child.stderr?.on('data', (chunk: Buffer) => parseLines(chunk, true));
  child.stdout?.on('data', (chunk: Buffer) => parseLines(chunk, true));

  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null =
    null;
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveExit) => {
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      resolveExit(exitInfo);
    });
  });
  child.once('error', (error) => {
    rawStderr.push(`spawn error: ${error.message}`);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await Promise.race([
      waitForHealth(
        baseUrl,
        options.token ?? env.AUTH_TOKEN,
        options.waitReadyMs ?? 60_000,
        true,
      ),
      exited.then((info) => {
        throw new Error(
          `Server exited before becoming ready (code=${info.code} signal=${info.signal}): ${
            rawStderr.slice(-5).join(' | ') || 'no stderr'
          }`,
        );
      }),
    ]);
  } catch (error) {
    if (exitInfo === null) {
      child.kill('SIGKILL');
      await exited.catch(() => undefined);
    }
    if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }

  return {
    repoDir,
    port,
    baseUrl,
    pid: child.pid ?? -1,
    dataDir,
    cacheDir,
    logs,
    rawStderr,
    process: child,
    async stop() {
      if (exitInfo === null) {
        child.kill('SIGTERM');
        const forced = setTimeout(() => {
          if (exitInfo === null) child.kill('SIGKILL');
        }, 3000);
        forced.unref?.();
        exitInfo = await exited;
        clearTimeout(forced);
      }
      return { exitCode: exitInfo.code, signal: exitInfo.signal };
    },
  };
}

export interface ApiResult<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
  durationMs: number;
}

export async function apiRequest<T = Record<string, unknown>>(
  baseUrl: string,
  token: string | undefined,
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<ApiResult<T>> {
  const startedAt = performance.now();
  const response = await fetch(withToken(`${baseUrl}${path}`, token), {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...authHeaders(token),
    },
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    signal: options.signal,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    data: data as T,
    durationMs: round(performance.now() - startedAt, 2),
  };
}

export interface FirstAudioResult {
  status: number;
  ok: boolean;
  contentType: string | null;
  audioMode: string | null;
  contentLength: string | null;
  headersMs: number;
  firstByteMs: number;
  bytesRead: number;
  error?: string;
}

export async function fetchFirstAudio(
  baseUrl: string,
  token: string | undefined,
  videoId: string,
  options: {
    range?: string;
    bytesToRead?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<FirstAudioResult> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('first-audio timeout')),
    options.timeoutMs ?? 60_000,
  );
  timeout.unref?.();
  const onParentAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const headers: Record<string, string> = {
      ...authHeaders(token),
      Accept: '*/*',
    };
    if (options.range) headers.Range = options.range;
    const response = await fetch(
      withToken(`${baseUrl}/api/stream/${videoId}`, token),
      { headers, signal: controller.signal, redirect: 'follow' },
    );
    const headersMs = round(performance.now() - startedAt, 2);
    const result: FirstAudioResult = {
      status: response.status,
      ok: response.ok,
      contentType: response.headers.get('content-type'),
      audioMode: response.headers.get('x-audio-mode'),
      contentLength: response.headers.get('content-length'),
      headersMs,
      firstByteMs: headersMs,
      bytesRead: 0,
    };
    if (!response.body) {
      await response.text().catch(() => undefined);
      return result;
    }
    const reader = response.body.getReader();
    const targetBytes = options.bytesToRead ?? 64 * 1024;
    try {
      while (result.bytesRead < targetBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        result.bytesRead += value.byteLength;
        if (result.firstByteMs === headersMs) {
          result.firstByteMs = round(performance.now() - startedAt, 2);
        }
      }
    } finally {
      await reader.cancel('perf scenario finished reading').catch(() => undefined);
    }
    if (!result.ok) {
      result.error = `HTTP ${result.status}`;
    }
    return result;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return {
      status: 0,
      ok: false,
      contentType: null,
      audioMode: null,
      contentLength: null,
      headersMs: round(performance.now() - startedAt, 2),
      firstByteMs: round(performance.now() - startedAt, 2),
      bytesRead: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function disconnectAfterDelay(
  baseUrl: string,
  token: string | undefined,
  videoId: string,
  delayMs: number,
  range?: string,
): Promise<{ elapsedMs: number; status: number | null }> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), delayMs);
  timer.unref?.();
  let status: number | null = null;
  try {
    const response = await fetch(
      withToken(`${baseUrl}/api/stream/${videoId}`, token),
      {
        headers: {
          ...authHeaders(token),
          Accept: '*/*',
          ...(range ? { Range: range } : {}),
        },
        signal: controller.signal,
      },
    );
    status = response.status;
    const reader = response.body?.getReader();
    if (reader && !controller.signal.aborted) {
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    // expected abort on disconnect
  } finally {
    clearTimeout(timer);
  }
  return { elapsedMs: round(performance.now() - startedAt, 2), status };
}

export function sanitizeHealth(
  health: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!health) return null;
  const youtube = health.youtube as Record<string, unknown> | undefined;
  const stream = health.stream as Record<string, unknown> | undefined;
  return {
    ok: health.ok,
    version: health.version,
    authEnabled: health.authEnabled,
    ffmpeg: health.ffmpeg,
    youtube: youtube
      ? {
          state: youtube.state,
          cookieConfigured: youtube.cookieConfigured,
          cookieCount: youtube.cookieCount,
          poTokenConfigured: youtube.poTokenConfigured,
          ...(youtube.poTokenError
            ? { poTokenError: youtube.poTokenError }
            : {}),
          ...(youtube.message ? { message: youtube.message } : {}),
        }
      : null,
    stream,
    uptimeSec: health.uptimeSec,
    readiness: health.readiness,
  };
}

export interface OperationRecord {
  name: string;
  durationMs: number;
  status?: number;
  ok: boolean;
  details?: Record<string, unknown>;
}

export class OperationRecorder {
  readonly operations: OperationRecord[] = [];

  record(
    name: string,
    durationMs: number,
    ok: boolean,
    status?: number,
    details?: Record<string, unknown>,
  ): OperationRecord {
    const entry: OperationRecord = {
      name,
      durationMs: round(durationMs, 2),
      ok,
      ...(status !== undefined ? { status } : {}),
      ...(details ? { details } : {}),
    };
    this.operations.push(entry);
    return entry;
  }

  async api<T = Record<string, unknown>>(
    baseUrl: string,
    token: string | undefined,
    name: string,
    path: string,
    options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<ApiResult<T>> {
    const result = await apiRequest<T>(baseUrl, token, path, options);
    this.record(name, result.durationMs, result.ok, result.status, {
      path,
    });
    return result;
  }

  async firstAudio(
    baseUrl: string,
    token: string | undefined,
    name: string,
    videoId: string,
    options?: Parameters<typeof fetchFirstAudio>[3],
  ): Promise<FirstAudioResult> {
    const result = await fetchFirstAudio(baseUrl, token, videoId, options);
    this.record(name, result.firstByteMs, result.ok, result.status, {
      headersMs: result.headersMs,
      firstByteMs: result.firstByteMs,
      bytesRead: result.bytesRead,
      audioMode: result.audioMode,
      ...(result.error ? { error: result.error } : {}),
    });
    return result;
  }

  summary(): Record<string, { count: number; medianMs: number; maxMs: number; errors: number }> {
    const grouped = new Map<string, number[]>();
    const errors = new Map<string, number>();
    for (const operation of this.operations) {
      const list = grouped.get(operation.name) ?? [];
      list.push(operation.durationMs);
      grouped.set(operation.name, list);
      if (!operation.ok) errors.set(operation.name, (errors.get(operation.name) ?? 0) + 1);
    }
    const summary: Record<
      string,
      { count: number; medianMs: number; maxMs: number; errors: number }
    > = {};
    for (const [name, values] of grouped) {
      const stats = summarize(values)!;
      summary[name] = {
        count: stats.n,
        medianMs: round(stats.median, 2),
        maxMs: round(stats.max, 2),
        errors: errors.get(name) ?? 0,
      };
    }
    return summary;
  }
}

export function extractServerConfig(
  logs: LogEntry[],
): Record<string, unknown> | null {
  for (const entry of logs) {
    if (
      entry.msg === 'Startup diagnostics' &&
      entry.config &&
      typeof entry.config === 'object'
    ) {
      return entry.config as Record<string, unknown>;
    }
  }
  return null;
}

export function summarizeServerLogs(logs: LogEntry[]): Record<string, unknown> {
  const prepare = logs.filter((entry) => entry.msg === 'stream_prepare');
  const open = logs.filter((entry) => entry.msg === 'stream_open');
  const upstream = logs.filter((entry) => entry.msg === 'stream_upstream');
  const prepareMs = prepare
    .map((entry) => Number(entry.totalMs))
    .filter((value) => Number.isFinite(value));
  const infoMs = prepare
    .map((entry) => Number(entry.infoMs))
    .filter((value) => Number.isFinite(value));
  const tokenMs = prepare
    .map((entry) => Number(entry.tokenMs))
    .filter((value) => Number.isFinite(value));
  const decipherMs = prepare
    .map((entry) => Number(entry.decipherMs))
    .filter((value) => Number.isFinite(value));
  const openMs = open
    .map((entry) => Number(entry.durationMs))
    .filter((value) => Number.isFinite(value));
  const upstreamMs = upstream
    .map((entry) => Number(entry.durationMs))
    .filter((value) => Number.isFinite(value));
  const errors = logs
    .filter((entry) => entry.msg === 'stream_open_failed')
    .map((entry) => String(entry.errorCode ?? 'UNKNOWN'));
  return {
    prepareCount: prepare.length,
    prepareMs: summarize(prepareMs),
    infoMs: summarize(infoMs),
    tokenMs: summarize(tokenMs),
    decipherMs: summarize(decipherMs),
    openMs: summarize(openMs),
    upstreamMs: summarize(upstreamMs),
    failures: errors.length,
    failureCodes: errors,
  };
}

export function writeResult(filePath: string, payload: unknown): string {
  const full = resolve(filePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return full;
}
