import {
  OperationRecorder,
  apiRequest,
  authHeaders,
  fetchFirstAudio,
  round,
  withToken,
  type ApiResult,
  type OperationRecord,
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

export interface WorkloadOptions {
  idleMs: number;
  longSessionMs: number;
  longSessionCycleMs: number;
  disconnectSettleMs: number;
}

export interface WorkloadOutput {
  operations: OperationRecord[];
  operationSummary: Record<
    string,
    { count: number; medianMs: number; maxMs: number; errors: number }
  >;
  extra: Record<string, unknown>;
}

function pickTrack(results: LiveTrack[], forcedVideoId?: string): LiveTrack {
  if (forcedVideoId) {
    const match = results.find((track) => track.videoId === forcedVideoId);
    if (match) return match;
    return {
      videoId: forcedVideoId,
      title: `Benchmark track ${forcedVideoId}`,
      artists: ['Benchmark'],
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

async function fetchHealth(
  ctx: WorkloadContext,
): Promise<Record<string, unknown> | null> {
  const result = await apiRequest<Record<string, unknown>>(
    ctx.baseUrl,
    ctx.token,
    '/api/health',
  );
  return result.ok ? result.data : null;
}

function healthStreamStats(
  health: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!health) return null;
  const stream = health.stream as Record<string, unknown> | undefined;
  const stats = stream?.stats as Record<string, unknown> | undefined;
  return stats ? { ...stats } : null;
}

export async function streamTotalSize(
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
  const startedAt = performance.now();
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
  ctx.recorder.record(
    'startup_to_first_audio',
    performance.now() - startedAt,
    audio.ok,
    audio.status,
    { audioMode: audio.audioMode },
  );
  ctx.log(
    `Time to first audio: ${audio.firstByteMs}ms (mode=${audio.audioMode ?? 'unknown'}, status=${audio.status})`,
  );
  return { tracks: results, track };
}

export async function controlsWorkload(
  ctx: WorkloadContext,
): Promise<{ tracks: LiveTrack[]; selected: LiveTrack }> {
  const results = await searchOperation(ctx, 'search_first');
  if (results.length === 0) {
    throw new Error('Search returned no results for controls workload');
  }
  await searchOperation(ctx, 'search_repeat');

  const candidates = ctx.videoIds?.length
    ? ctx.videoIds.map((videoId) => pickTrack(results, videoId))
    : results.slice(0, 3);
  const tracks = candidates.length > 0 ? candidates : [pickTrack(results, ctx.videoId)];
  for (const track of tracks) {
    await addTrackOperation(ctx, track);
  }

  let state = await playIndexOperation(ctx, 'player_play', 0);
  const selected = state.currentTrack ?? tracks[0]!;
  await ctx.recorder.firstAudio(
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
  await ctx.recorder.firstAudio(
    ctx.baseUrl,
    ctx.token,
    'seek_time_to_first_audio',
    selected.videoId,
    { range: `bytes=${seekStart}-${seekEnd}`, timeoutMs: 120_000 },
  );

  await ctx.recorder.firstAudio(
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
  return { tracks, selected };
}

export async function disconnectWorkload(
  ctx: WorkloadContext,
  options: { settleMs: number },
): Promise<{ track: LiveTrack; healthBefore: unknown; healthAfter: unknown }> {
  const results = await searchOperation(ctx, 'disconnect_search');
  const track = pickTrack(results, ctx.videoId);
  const state = await addTrackOperation(ctx, track);
  const index = Math.max(0, state.queue.length - 1);
  await playIndexOperation(ctx, 'disconnect_play', index);
  const healthBefore = await fetchHealth(ctx);
  const statsBefore = healthStreamStats(healthBefore);

  const startedAt = performance.now();
  const controller = new AbortController();
  let status = 0;
  let bytesRead = 0;
  let disconnectedOk = false;
  try {
    const response = await fetch(
      withToken(`${ctx.baseUrl}/api/stream/${track.videoId}`, ctx.token),
      {
        headers: {
          ...authHeaders(ctx.token),
          Accept: '*/*',
          Range: 'bytes=0-65535',
        },
        signal: controller.signal,
      },
    );
    status = response.status;
    const reader = response.body?.getReader();
    if (reader) {
      const first = await reader.read();
      if (!first.done) bytesRead += first.value.byteLength;
      disconnectedOk = response.ok && bytesRead > 0;
      controller.abort();
      await reader.cancel('benchmark client disconnect').catch(() => undefined);
    }
  } catch {
    disconnectedOk = status >= 200 && status < 300 && bytesRead > 0;
  }
  ctx.recorder.record(
    'stream_disconnect',
    performance.now() - startedAt,
    disconnectedOk,
    status || undefined,
    { bytesRead },
  );

  await new Promise((resolve) => setTimeout(resolve, options.settleMs));
  const healthAfter = await fetchHealth(ctx);
  const statsAfter = healthStreamStats(healthAfter);
  return {
    track,
    healthBefore: {
      stats: statsBefore,
      activeResolves: statsBefore?.activeResolves ?? null,
      activeTranscodeJobs: statsBefore?.activeTranscodeJobs ?? null,
      activeProgressiveJobs: statsBefore?.activeProgressiveJobs ?? null,
    },
    healthAfter: {
      stats: statsAfter,
      activeResolves: statsAfter?.activeResolves ?? null,
      activeTranscodeJobs: statsAfter?.activeTranscodeJobs ?? null,
      activeProgressiveJobs: statsAfter?.activeProgressiveJobs ?? null,
    },
  };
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
        setTimeout(
          resolve,
          Math.min(options.cycleDelayMs, options.durationMs - elapsed),
        ),
      );
    }
  }
  ctx.log(`Long session completed ${cycles} cycles in ${Date.now() - startedAt}ms.`);
  return { cycles, tracks: trackList };
}

export async function executeWorkload(
  name: string,
  ctx: WorkloadContext,
  options: WorkloadOptions,
): Promise<WorkloadOutput> {
  const extra: Record<string, unknown> = {};
  if (name === 'startup') {
    const { track } = await startupWorkload(ctx);
    extra.startupTrack = {
      videoId: track.videoId,
      title: track.title,
      duration: track.duration,
    };
  } else if (name === 'controls' || name === 'listening') {
    const { selected } = await controlsWorkload(ctx);
    extra.controlsTrack = {
      videoId: selected.videoId,
      title: selected.title,
      duration: selected.duration,
    };
  } else if (name === 'disconnect') {
    const result = await disconnectWorkload(ctx, {
      settleMs: options.disconnectSettleMs,
    });
    extra.disconnectTrack = {
      videoId: result.track.videoId,
      title: result.track.title,
      duration: result.track.duration,
    };
    extra.disconnectHealthBefore = result.healthBefore;
    extra.disconnectHealthAfter = result.healthAfter;
  } else if (name === 'idle') {
    ctx.log(`Sampling idle server for ${options.idleMs}ms...`);
    await new Promise((resolve) => setTimeout(resolve, options.idleMs));
  } else if (name === 'long-session') {
    const { cycles, tracks } = await longSessionWorkload(ctx, {
      durationMs: options.longSessionMs,
      cycleDelayMs: options.longSessionCycleMs,
      searchEveryCycles: 5,
    });
    extra.longSessionCycles = cycles;
    extra.longSessionTracks = tracks.length;
  } else {
    throw new Error(
      `Unknown workload "${name}". Use startup, controls, disconnect, idle or long-session.`,
    );
  }
  return {
    operations: ctx.recorder.operations,
    operationSummary: ctx.recorder.summary(),
    extra,
  };
}
