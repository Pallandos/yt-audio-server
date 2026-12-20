import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OperationRecorder,
  ProcessSampler,
  apiRequest,
  authHeaders,
  booleanArg,
  fetchFirstAudio,
  gitInfo,
  hostInfo,
  numberArg,
  parseArgs,
  round,
  sanitizeArgs,
  sanitizeHealth,
  startServer,
  stringArg,
  summarizeSamples,
  summarizeServerLogs,
  waitForHealth,
  withToken,
  type LogEntry,
  type OperationRecord,
  type SamplerSummary,
} from './lib.js';

export interface LiveTrack {
  videoId: string;
  title: string;
  artists: string[];
  album?: string | null;
  duration: number;
  thumbnail?: string | null;
}

export interface WorkloadContext {
  baseUrl: string;
  token?: string;
  query: string;
  videoId?: string;
  videoIds?: string[];
  recorder: OperationRecorder;
  log: (message: string) => void;
}

export interface StatePayload {
  queue: LiveTrack[];
  currentIndex: number;
  isPlaying: boolean;
  updatedAt: string;
  currentTrack: LiveTrack | null;
}

function pickTrack(
  results: LiveTrack[],
  forcedVideoId?: string,
): LiveTrack {
  if (forcedVideoId) {
    const match = results.find((track) => track.videoId === forcedVideoId);
    if (match) return match;
    return {
      videoId: forcedVideoId,
      title: `Perf track ${forcedVideoId}`,
      artists: ['Perf'],
      album: null,
      duration: 0,
      thumbnail: null,
    };
  }
  const first = results[0];
  if (!first) {
    throw new Error(
      'YouTube search returned no playable results; pass --video-id or a different --query',
    );
  }
  return first;
}

export async function searchOperation(
  ctx: WorkloadContext,
  name: string,
  query = ctx.query,
): Promise<LiveTrack[]> {
  const result = await ctx.recorder.api<{ results?: LiveTrack[] }>(
    ctx.baseUrl,
    ctx.token,
    name,
    `/api/search?q=${encodeURIComponent(query)}`,
  );
  if (!result.ok) {
    throw new Error(
      `Search failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`,
    );
  }
  return result.data.results ?? [];
}

export async function addTrackOperation(
  ctx: WorkloadContext,
  track: LiveTrack,
): Promise<StatePayload> {
  const result = await ctx.recorder.api<StatePayload>(
    ctx.baseUrl,
    ctx.token,
    'queue_add',
    '/api/queue',
    { method: 'POST', body: { track } },
  );
  if (!result.ok) {
    throw new Error(
      `Queue add failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`,
    );
  }
  return result.data;
}

export async function playIndexOperation(
  ctx: WorkloadContext,
  name: string,
  index: number | undefined,
): Promise<StatePayload> {
  const result = await ctx.recorder.api<StatePayload>(
    ctx.baseUrl,
    ctx.token,
    name,
    '/api/player/play',
    {
      method: 'POST',
      ...(index !== undefined ? { body: { index } } : {}),
    },
  );
  if (!result.ok) {
    throw new Error(
      `Play failed (HTTP ${result.status}): ${JSON.stringify(result.data)}`,
    );
  }
  return result.data;
}

async function streamTotalSize(
  ctx: WorkloadContext,
  videoId: string,
): Promise<number | null> {
  const startedAt = performance.now();
  let status = 0;
  let total: number | null = null;
  try {
    const response = await fetch(
      withToken(`${ctx.baseUrl}/api/stream/${videoId}`, ctx.token),
      {
        method: 'HEAD',
        headers: { ...authHeaders(ctx.token), Accept: '*/*' },
      },
    );
    status = response.status;
    const length = Number(response.headers.get('content-length'));
    if (response.ok && Number.isFinite(length) && length > 0) total = length;
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // recorded as failed head
  }
  const durationMs = round(performance.now() - startedAt, 2);
  ctx.recorder.record(
    'stream_head',
    durationMs,
    status >= 200 && status < 300,
    status || undefined,
    { contentLength: total },
  );
  return total;
}

export async function startupWorkload(
  ctx: WorkloadContext,
): Promise<{ tracks: LiveTrack[]; track: LiveTrack }> {
  ctx.log(`Searching live YouTube Music for "${ctx.query}"...`);
  const results = await searchOperation(ctx, 'search');
  ctx.log(`Search returned ${results.length} results; adding and playing...`);
  const track = pickTrack(results, ctx.videoId);
  await addTrackOperation(ctx, track);
  await playIndexOperation(ctx, 'player_play', 0);
  const audio = await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'time_to_first_audio',
    track.videoId,
    { range: 'bytes=0-65535', timeoutMs: 120_000 },
  );
  ctx.log(
    `Time to first audio: ${audio.firstByteMs}ms (mode=${audio.audioMode ?? 'unknown'}, status=${audio.status})`,
  );
  return { tracks: results, track };
}

export async function listeningWorkload(
  ctx: WorkloadContext,
): Promise<{ tracks: LiveTrack[]; selected: LiveTrack }> {
  const results = await searchOperation(ctx, 'search_first');
  if (results.length === 0) {
    throw new Error('Search returned no results for listening scenario');
  }
  await searchOperation(ctx, 'search_repeat');

  const candidates = ctx.videoIds?.length
    ? ctx.videoIds.map((videoId) => pickTrack(results, videoId))
    : results.slice(0, 3);
  const tracks =
    candidates.length > 0 ? candidates : [pickTrack(results, ctx.videoId)];
  for (const track of tracks) {
    await addTrackOperation(ctx, track);
  }

  let state = await playIndexOperation(ctx, 'player_play', 0);
  const selected = state.currentTrack ?? tracks[0]!;
  const first = await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'time_to_first_audio',
    selected.videoId,
    { range: 'bytes=0-65535', timeoutMs: 120_000 },
  );

  const total = await streamTotalSize(ctx, selected.videoId);
  const seekStart = total
    ? Math.min(Math.max(1, Math.floor(total * 0.5)), Math.max(1, total - 1))
    : 1048576;
  const seekEnd = total
    ? Math.min(total - 1, seekStart + 65535)
    : seekStart + 65535;
  const seek = await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'seek_time_to_first_audio',
    selected.videoId,
    { range: `bytes=${seekStart}-${seekEnd}`, timeoutMs: 120_000 },
  );

  const replay = await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'replay_time_to_first_audio',
    selected.videoId,
    { range: 'bytes=0-65535', timeoutMs: 120_000 },
  );

  if (tracks.length >= 3) {
    const move = await ctx.recorder.api<StatePayload>(
      ctx.baseUrl,
      ctx.token,
      'queue_move',
      '/api/queue/move',
      { method: 'POST', body: { from: 2, to: 0 } },
    );
    if (move.ok) state = move.data;
  } else {
    ctx.log('Skipping queue_move timing: fewer than 3 known tracks.');
  }

  const pause = await ctx.recorder.api<StatePayload>(
    ctx.baseUrl,
    ctx.token,
    'player_pause',
    '/api/player/pause',
    { method: 'POST' },
  );
  if (pause.ok) state = pause.data;
  const resume = await ctx.recorder.api<StatePayload>(
    ctx.baseUrl,
    ctx.token,
    'player_resume',
    '/api/player/play',
    { method: 'POST' },
  );
  if (resume.ok) state = resume.data;

  const next = await ctx.recorder.api<StatePayload>(
    ctx.baseUrl,
    ctx.token,
    'player_next',
    '/api/player/next',
    { method: 'POST' },
  );
  if (next.ok) state = next.data;
  const nextTrack = state.currentTrack ?? tracks[1] ?? selected;
  await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'time_to_next_first_audio',
    nextTrack.videoId,
    { range: 'bytes=0-65535', timeoutMs: 120_000 },
  );

  await searchOperation(ctx, 'search_again');

  ctx.log(
    `Listening timings: first=${first.firstByteMs}ms seek=${seek.firstByteMs}ms replay=${replay.firstByteMs}ms`,
  );
  return { tracks, selected };
}

export async function longSessionWorkload(
  ctx: WorkloadContext,
  options: {
    durationMs: number;
    cycleDelayMs: number;
    searchEveryCycles: number;
  },
): Promise<{ cycles: number; tracks: LiveTrack[] }> {
  const results = await searchOperation(ctx, 'long_search_initial');
  const trackList: LiveTrack[] = [];
  if (ctx.videoIds?.length) {
    for (const videoId of ctx.videoIds) {
      trackList.push(pickTrack(results, videoId));
    }
  } else {
    for (const track of results.slice(0, 10)) trackList.push(track);
  }
  if (trackList.length === 0) {
    trackList.push(pickTrack(results, ctx.videoId));
  }
  for (const track of trackList) {
    await addTrackOperation(ctx, track);
  }
  await playIndexOperation(ctx, 'long_player_play', 0);
  const sizes = new Map<string, number | null>();
  const startedAt = Date.now();
  let cycles = 0;
  while (Date.now() - startedAt < options.durationMs) {
    cycles += 1;
    const queueState = await ctx.recorder.api<StatePayload>(
      ctx.baseUrl,
      ctx.token,
      'long_state',
      '/api/state',
    );
    const current =
      queueState.ok && queueState.data.currentTrack
        ? queueState.data.currentTrack
        : trackList[0]!;
    await ctx.recorder.firstAudio(
      ctx.baseUrl,
      ctx.token,
      'long_time_to_first_audio',
      current.videoId,
      { range: 'bytes=0-65535', timeoutMs: 120_000 },
    );
    if (!sizes.has(current.videoId)) {
      sizes.set(current.videoId, await streamTotalSize(ctx, current.videoId));
    }
    const total = sizes.get(current.videoId) ?? null;
    const seekStart = total
      ? Math.min(Math.max(1, Math.floor(total * 0.5)), Math.max(1, total - 1))
      : 1048576;
    const seekEnd = total
      ? Math.min(total - 1, seekStart + 65535)
      : seekStart + 65535;
    await ctx.recorder.firstAudio(
      ctx.baseUrl,
      ctx.token,
      'long_seek_time_to_first_audio',
      current.videoId,
      { range: `bytes=${seekStart}-${seekEnd}`, timeoutMs: 120_000 },
    );

    if (options.searchEveryCycles > 0 && cycles % options.searchEveryCycles === 0) {
      await searchOperation(ctx, 'long_search_repeat');
    }

    const queueLength =
      queueState.ok && Array.isArray(queueState.data.queue)
        ? queueState.data.queue.length
        : trackList.length;
    const currentIndex =
      queueState.ok && Number.isInteger(queueState.data.currentIndex)
        ? queueState.data.currentIndex
        : 0;
    if (currentIndex >= queueLength - 1) {
      await playIndexOperation(ctx, 'long_wrap_play', 0);
    } else {
      await ctx.recorder.api<StatePayload>(
        ctx.baseUrl,
        ctx.token,
        'long_player_next',
        '/api/player/next',
        { method: 'POST' },
      );
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed < options.durationMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(options.cycleDelayMs, options.durationMs - elapsed)),
      );
    }
  }
  ctx.log(`Long session completed ${cycles} cycles in ${Date.now() - startedAt}ms.`);
  return { cycles, tracks: trackList };
}

interface ScenarioOutput {
  scenario: string;
  operations: OperationRecord[];
  operationSummary: Record<
    string,
    { count: number; medianMs: number; maxMs: number; errors: number }
  >;
  extra: Record<string, unknown>;
}

export async function executeScenario(
  scenario: string,
  ctx: WorkloadContext,
  options: {
    idleMs: number;
    longSessionMs: number;
    longSessionCycleMs: number;
    sampler?: ProcessSampler;
  },
): Promise<ScenarioOutput> {
  const extra: Record<string, unknown> = {};
  const sampler = options.sampler;

  const runOneStartup = async () => {
    const { track } = await startupWorkload(ctx);
    extra.startupTrack = {
      videoId: track.videoId,
      title: track.title,
      duration: track.duration,
    };
  };
  const runOneListening = async () => {
    const { selected } = await listeningWorkload(ctx);
    extra.listeningTrack = {
      videoId: selected.videoId,
      title: selected.title,
      duration: selected.duration,
    };
  };

  if (scenario === 'startup') {
    await runOneStartup();
  } else if (scenario === 'listening') {
    await runOneListening();
  } else if (scenario === 'idle') {
    ctx.log(`Sampling idle server for ${options.idleMs}ms...`);
    await new Promise((resolve) => setTimeout(resolve, options.idleMs));
  } else if (scenario === 'long-session') {
    const { cycles, tracks } = await longSessionWorkload(ctx, {
      durationMs: options.longSessionMs,
      cycleDelayMs: options.longSessionCycleMs,
      searchEveryCycles: 5,
    });
    extra.longSessionCycles = cycles;
    extra.longSessionTracks = tracks.length;
  } else if (scenario === 'all') {
    await runOneStartup();
    await runOneListening();
  } else {
    throw new Error(
      `Unknown scenario "${scenario}". Use startup, listening, idle, long-session or all.`,
    );
  }
  sampler?.sample();
  return {
    scenario,
    operations: ctx.recorder.operations,
    operationSummary: ctx.recorder.summary(),
    extra,
  };
}

function printUsage(): void {
  console.log(`Usage: npm run perf:scenario -- [options]

Runs opt-in live-YouTube scenarios against the real service and records
resource samples from the server process. Results are JSON under perf/results.

Options:
  --scenario startup|listening|idle|long-session|all   (default: startup)
  --query "artist song"          Search query (default: "Daft Punk Veridis Quo")
  --video-id <id>                Force a 11-char video id for single-track flows
  --video-ids a,b,c              Force track ids for listening/long-session
  --server-dir <path>            Server checkout to spawn (default: repo root)
  --base-url <url>               Attach to an already running server instead of spawning
  --token <token>                AUTH_TOKEN (defaults to $AUTH_TOKEN)
  --data-dir <path>              DATA_DIR for a spawned server (default: temp dir)
  --samples-interval-ms <ms>     Process sample interval (default: 1000)
  --idle-ms <ms>                 Idle scenario duration (default: 60000)
  --long-session-ms <ms>         Long session duration (default: 60000; use e.g. 1800000 for a real long run)
  --long-session-cycle-ms <ms>   Pause between long-session cycles (default: 5000)
  --wait-ready-ms <ms>           Max wait for YouTube readiness (default: 60000)
  --out <path|->                 Result JSON path, or "-" for stdout only
  --json                         Print the full result JSON to stdout
`);
}

function defaultOutPath(scenario: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join('perf', 'results', `${stamp}-${scenario}.json`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    printUsage();
    return;
  }
  const scenario = stringArg(args, 'scenario', 'startup')!;
  const query = stringArg(args, 'query', 'Daft Punk Veridis Quo')!;
  const videoId = stringArg(args, 'video-id');
  const videoIds = stringArg(args, 'video-ids')
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const token = stringArg(args, 'token', process.env.AUTH_TOKEN);
  const serverDir = stringArg(args, 'server-dir', process.cwd())!;
  const baseUrlArg = stringArg(args, 'base-url');
  const dataDirArg = stringArg(args, 'data-dir');
  const samplesIntervalMs = numberArg(args, 'samples-interval-ms', 1000);
  const idleMs = numberArg(args, 'idle-ms', 60_000);
  const longSessionMs = numberArg(args, 'long-session-ms', 60_000);
  const longSessionCycleMs = numberArg(args, 'long-session-cycle-ms', 5000);
  const waitReadyMs = numberArg(args, 'wait-ready-ms', 60_000);
  const outArg = stringArg(args, 'out');
  const printJson = booleanArg(args, 'json', false);
  const log = (message: string) => {
    if (!printJson) console.error(`[perf] ${message}`);
  };

  const generatedAt = new Date().toISOString();
  const baseResult: Record<string, unknown> = {
    schemaVersion: 1,
    generatedAt,
    host: hostInfo(),
    args: sanitizeArgs(args),
  };

  let spawned: Awaited<ReturnType<typeof startServer>> | null = null;
  let serverDirResolved = serverDir;
  let baseUrl = baseUrlArg;
  let cacheDir: string | undefined;
  let ownsDataDir = false;
  let sampler: ProcessSampler | undefined;
  const recorder = new OperationRecorder();
  let finalHealth: Record<string, unknown> | null = null;
  let logs: LogEntry[] = [];

  try {
    if (!baseUrl) {
      if (dataDirArg) mkdirSync(dataDirArg, { recursive: true });
      else ownsDataDir = true;
      log(`Spawning server from ${serverDir}...`);
      spawned = await startServer({
        repoDir: serverDir,
        token,
        dataDir: dataDirArg,
        waitReadyMs,
      });
      serverDirResolved = serverDir;
      baseUrl = spawned.baseUrl;
      cacheDir = spawned.cacheDir;
      log(`Server ready at ${baseUrl} (pid ${spawned.pid}).`);
    } else {
      log(`Attaching to ${baseUrl}; process sampling is unavailable for remote servers.`);
      await waitForHealth(baseUrl, token, waitReadyMs, true);
    }

    if (spawned && spawned.pid > 0) {
      sampler = new ProcessSampler(
        spawned.pid,
        samplesIntervalMs,
        cacheDir,
      );
      sampler.start();
    }

    const ctx: WorkloadContext = {
      baseUrl,
      token,
      query,
      videoId,
      videoIds,
      recorder,
      log,
    };
    const output = await executeScenario(scenario, ctx, {
      idleMs,
      longSessionMs,
      longSessionCycleMs,
      sampler,
    });

    const sampleSummary: SamplerSummary | null = sampler
      ? summarizeSamples(sampler.stop())
      : null;
    sampler = undefined;
    finalHealth = await apiRequest<Record<string, unknown>>(
      baseUrl,
      token,
      '/api/health',
    )
      .then((result) => (result.ok ? result.data : null))
      .catch(() => null);

    if (spawned) logs = spawned.logs;
    const result = {
      ...baseResult,
      git: gitInfo(serverDirResolved),
      server: {
        spawned: Boolean(spawned),
        dir: serverDirResolved,
        pid: spawned?.pid ?? null,
        port: spawned?.port ?? null,
        dataDir: spawned?.dataDir ?? dataDirArg ?? null,
        cacheDir: cacheDir ?? null,
      },
      scenario: output.scenario,
      operations: output.operations,
      operationSummary: output.operationSummary,
      samples: sampleSummary,
      serverLogs: logs.length > 0 ? summarizeServerLogs(logs) : null,
      finalHealth: sanitizeHealth(finalHealth),
      extra: output.extra,
    };

    const outPath = outArg ?? defaultOutPath(scenario);
    let writtenPath: string | null = null;
    if (outPath !== '-') {
      const { writeResult } = await import('./lib.js');
      writtenPath = writeResult(outPath, result);
    }
    if (printJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Scenario: ${scenario}`);
      console.log('Operation summary (ms):');
      for (const [name, summary] of Object.entries(output.operationSummary)) {
        console.log(
          `  ${name.padEnd(26)} n=${summary.count} median=${summary.medianMs} max=${summary.maxMs} errors=${summary.errors}`,
        );
      }
      if (sampleSummary && sampleSummary.samples > 0) {
        console.log(
          `Process samples: n=${sampleSummary.samples} rssStart=${bytesToMiB(sampleSummary.rssStartBytes)}MiB rssEnd=${bytesToMiB(sampleSummary.rssEndBytes)}MiB rssMax=${bytesToMiB(sampleSummary.rssMaxBytes)}MiB cpuMedian=${sampleSummary.cpuPercentMedian ?? 'n/a'}% cacheFiles=${sampleSummary.cacheFilesStart ?? 'n/a'}->${sampleSummary.cacheFilesEnd ?? 'n/a'}`,
        );
      }
      if (writtenPath) console.log(`Wrote ${writtenPath}`);
    }
  } finally {
    sampler?.stop();
    if (spawned) {
      await spawned.stop();
      if (ownsDataDir && !dataDirArg) {
        rmSync(spawned.dataDir, { recursive: true, force: true });
      }
    }
  }
}

function bytesToMiB(value: number | null): string {
  return value === null ? 'n/a' : (value / (1024 * 1024)).toFixed(2);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(
      '[perf] Scenario failed:',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  });
}
