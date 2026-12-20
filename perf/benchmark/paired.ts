import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OperationRecorder,
  ProcessSampler,
  apiRequest,
  booleanArg,
  gitInfo,
  hostInfo,
  numberArg,
  parseArgs,
  round,
  sanitizeArgs,
  sanitizeHealth,
  startServer,
  stringArg,
  summarize,
  summarizeSamples,
  summarizeServerLogs,
  type OperationRecord,
} from './lib.js';
import {
  controlsWorkload,
  startupWorkload,
  type WorkloadContext,
} from './workloads.js';

interface SingleRun {
  label: 'baseline' | 'candidate';
  dir: string;
  workload: string;
  metrics: Record<string, number | null>;
  operations: OperationRecord[];
  operationSummary: Record<
    string,
    { count: number; medianMs: number; maxMs: number; errors: number }
  >;
  samples: ReturnType<typeof summarizeSamples> | null;
  serverLogs: ReturnType<typeof summarizeServerLogs> | null;
  finalHealth: ReturnType<typeof sanitizeHealth>;
  errors: number;
  durationMs: number;
  git: ReturnType<typeof gitInfo>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runSingle(
  label: 'baseline' | 'candidate',
  dir: string,
  options: {
    workload: string;
    query: string;
    videoId?: string;
    videoIds?: string[];
    token?: string;
    waitReadyMs: number;
    samplesIntervalMs: number;
  },
): Promise<SingleRun> {
  const startedAt = performance.now();
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  let sampler: ProcessSampler | undefined;
  try {
    server = await startServer({
      repoDir: dir,
      token: options.token,
      waitReadyMs: options.waitReadyMs,
    });
    sampler = new ProcessSampler(
      server.pid,
      options.samplesIntervalMs,
      server.cacheDir,
    );
    sampler.start();
    const recorder = new OperationRecorder();
    const ctx: WorkloadContext = {
      baseUrl: server.baseUrl,
      token: options.token,
      query: options.query,
      videoId: options.videoId,
      videoIds: options.videoIds,
      recorder,
      log: () => undefined,
    };
    if (options.workload === 'startup') {
      await startupWorkload(ctx);
    } else if (options.workload === 'controls') {
      await controlsWorkload(ctx);
    } else {
      throw new Error(
        `Unsupported paired workload "${options.workload}". Use startup or controls.`,
      );
    }
    sampler.sample();
    const samples = summarizeSamples(sampler.stop());
    sampler = undefined;
    const finalHealth = await apiRequest<Record<string, unknown>>(
      server.baseUrl,
      options.token,
      '/api/health',
    )
      .then((result) => (result.ok ? sanitizeHealth(result.data) : null))
      .catch(() => null);
    const serverLogs = summarizeServerLogs(server.logs);
    const operationSummary = recorder.summary();
    const metrics: Record<string, number | null> = {};
    for (const [name, summary] of Object.entries(operationSummary)) {
      metrics[`op:${name}`] = summary.medianMs;
    }
    const logMetrics = serverLogs as Record<string, unknown>;
    for (const key of [
      'prepareMs',
      'infoMs',
      'tokenMs',
      'decipherMs',
      'openMs',
      'upstreamMs',
    ]) {
      const stats = logMetrics[key] as { median?: number } | null | undefined;
      metrics[`server:${key}`] = stats?.median ?? null;
    }
    metrics['resource:rssStartMiB'] =
      samples.rssStartBytes !== null
        ? round(samples.rssStartBytes / (1024 * 1024), 2)
        : null;
    metrics['resource:rssEndMiB'] =
      samples.rssEndBytes !== null
        ? round(samples.rssEndBytes / (1024 * 1024), 2)
        : null;
    metrics['resource:rssMaxMiB'] =
      samples.rssMaxBytes !== null
        ? round(samples.rssMaxBytes / (1024 * 1024), 2)
        : null;
    metrics['resource:rssDeltaMiB'] =
      samples.rssDeltaBytes !== null
        ? round(samples.rssDeltaBytes / (1024 * 1024), 2)
        : null;
    metrics['resource:cpuPercentMedian'] = samples.cpuPercentMedian;
    metrics['resource:cacheFilesEnd'] = samples.cacheFilesEnd;

    return {
      label,
      dir,
      workload: options.workload,
      metrics,
      operations: recorder.operations,
      operationSummary,
      samples,
      serverLogs,
      finalHealth,
      errors: recorder.operations.filter((operation) => !operation.ok).length,
      durationMs: round(performance.now() - startedAt, 2),
      git: gitInfo(dir),
    };
  } finally {
    sampler?.stop();
    if (server) {
      await server.stop();
      rmSync(server.dataDir, { recursive: true, force: true });
    }
  }
}

interface MetricComparison {
  metric: string;
  kind: 'timing' | 'resource';
  direction: 'lower-is-better' | 'neutral';
  baselineValues: Array<number | null>;
  candidateValues: Array<number | null>;
  pairedDeltas: Array<number | null>;
  baselineMedian: number | null;
  candidateMedian: number | null;
  medianDelta: number | null;
  medianPercentChange: number | null;
  candidateBetter: number;
  candidateWorse: number;
  ties: number;
  directionConsistency: number;
  consistent: boolean;
}

function compareMetric(
  metric: string,
  runs: Array<{ baseline: SingleRun; candidate: SingleRun }>,
): MetricComparison {
  const baselineValues = runs.map((run) => run.baseline.metrics[metric] ?? null);
  const candidateValues = runs.map((run) => run.candidate.metrics[metric] ?? null);
  const pairedDeltas = runs.map((run, index) => {
    const base = baselineValues[index];
    const candidate = candidateValues[index];
    return base !== null && candidate !== null
      ? round(candidate - base, 2)
      : null;
  });
  const baselineMedian =
    summarize(
      baselineValues.filter((value): value is number => value !== null),
    )?.median ?? null;
  const candidateMedian =
    summarize(
      candidateValues.filter((value): value is number => value !== null),
    )?.median ?? null;
  const validDeltas = pairedDeltas.filter(
    (value): value is number => value !== null,
  );
  const medianDeltaRaw = summarize(validDeltas)?.median ?? null;
  const medianDelta =
    medianDeltaRaw !== null ? round(medianDeltaRaw, 2) : null;
  const medianPercentChange =
    medianDelta !== null && baselineMedian !== null && baselineMedian !== 0
      ? round((medianDelta / baselineMedian) * 100, 1)
      : null;
  const isResource = metric.startsWith('resource:');
  const candidateBetter = validDeltas.filter((delta) => delta < 0).length;
  const candidateWorse = validDeltas.filter((delta) => delta > 0).length;
  const ties = validDeltas.filter((delta) => delta === 0).length;
  const directionSign =
    medianDelta === null ? 0 : medianDelta < 0 ? -1 : medianDelta > 0 ? 1 : 0;
  const directionConsistency =
    directionSign === 0
      ? validDeltas.length
      : validDeltas.filter((delta) =>
          directionSign < 0 ? delta < 0 : delta > 0,
        ).length;
  return {
    metric,
    kind: isResource ? 'resource' : 'timing',
    direction: isResource ? 'neutral' : 'lower-is-better',
    baselineValues,
    candidateValues,
    pairedDeltas,
    baselineMedian: baselineMedian !== null ? round(baselineMedian, 2) : null,
    candidateMedian: candidateMedian !== null ? round(candidateMedian, 2) : null,
    medianDelta,
    medianPercentChange,
    candidateBetter,
    candidateWorse,
    ties,
    directionConsistency,
    consistent:
      validDeltas.length === 0 ||
      directionConsistency === validDeltas.length ||
      (validDeltas.length >= 3 &&
        directionConsistency >= Math.ceil(validDeltas.length * 0.8)),
  };
}

function printUsage(): void {
  console.log(`Usage: npm run perf:paired -- --baseline-dir <checkout> [options]

Runs alternating paired live-YouTube trials of a baseline checkout and the
candidate checkout, then reports medians and direction consistency. Both
directories need their dependencies installed and real YouTube access.

Options:
  --baseline-dir <path>         Baseline checkout (required; e.g. a git worktree)
  --candidate-dir <path>        Candidate checkout (default: current directory)
  --workload startup|controls   Workload to pair (default: startup)
  --query "artist song"         Search query (default: "Daft Punk Veridis Quo")
  --video-id <id>               Force a video id for single-track flows
  --video-ids a,b,c             Force tracks for controls workload
  --runs <n>                    Paired runs (default: 5; runs alternate order)
  --token <token>               AUTH_TOKEN (defaults to $AUTH_TOKEN)
  --samples-interval-ms <ms>    Process sample interval (default: 1000)
  --wait-ready-ms <ms>          Max wait for YouTube readiness (default: 60000)
  --out <path|->                Result JSON path, or "-" for stdout only
  --json                        Print the full result JSON to stdout
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    printUsage();
    return;
  }
  const baselineDir = stringArg(args, 'baseline-dir');
  if (!baselineDir) {
    printUsage();
    throw new Error('--baseline-dir is required');
  }
  const candidateDir = stringArg(args, 'candidate-dir', process.cwd())!;
  const requestedWorkload = stringArg(args, 'workload') ?? stringArg(args, 'scenario', 'startup')!;
  const workload =
    requestedWorkload === 'listening' ? 'controls' : requestedWorkload;
  if (!['startup', 'controls'].includes(workload)) {
    throw new Error(`Unsupported paired workload "${requestedWorkload}". Use startup or controls.`);
  }
  const query = stringArg(args, 'query', 'Daft Punk Veridis Quo')!;
  const videoId = stringArg(args, 'video-id');
  const videoIds = stringArg(args, 'video-ids')
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const runs = Math.max(1, Math.floor(numberArg(args, 'runs', 5)));
  const token = stringArg(args, 'token', process.env.AUTH_TOKEN);
  const samplesIntervalMs = numberArg(args, 'samples-interval-ms', 1000);
  const waitReadyMs = numberArg(args, 'wait-ready-ms', 60_000);
  const outArg = stringArg(args, 'out');
  const printJson = booleanArg(args, 'json', false);
  const log = (message: string) => {
    if (!printJson) console.error(`[perf:paired] ${message}`);
  };

  const generatedAt = new Date().toISOString();
  const pairedRuns: Array<{ baseline: SingleRun; candidate: SingleRun }> = [];
  const orderLog: string[] = [];

  try {
    for (let runIndex = 0; runIndex < runs; runIndex += 1) {
      const order: Array<'baseline' | 'candidate'> =
        runIndex % 2 === 0
          ? ['baseline', 'candidate']
          : ['candidate', 'baseline'];
      orderLog.push(order.join(' -> '));
      const results: Partial<Record<'baseline' | 'candidate', SingleRun>> = {};
      for (const label of order) {
        const dir = label === 'baseline' ? baselineDir : candidateDir;
        log(`Run ${runIndex + 1}/${runs}: ${label} (${dir})...`);
        const result = await runSingle(label, dir, {
          workload,
          query,
          videoId,
          videoIds,
          token,
          waitReadyMs,
          samplesIntervalMs,
        });
        results[label] = result;
        const firstAudio = result.operationSummary.time_to_first_audio;
        log(
          `  done: errors=${result.errors} time_to_first_audio=${
            firstAudio ? `${firstAudio.medianMs}ms` : 'n/a'
          } search=${
            result.operationSummary.search
              ? `${result.operationSummary.search.medianMs}ms`
              : 'n/a'
          }`,
        );
      }
      pairedRuns.push({
        baseline: results.baseline!,
        candidate: results.candidate!,
      });
    }
  } catch (error) {
    log(`Paired run failed: ${errorMessage(error)}`);
    throw error;
  }

  const metricNames = new Set<string>();
  for (const run of pairedRuns) {
    for (const key of Object.keys(run.baseline.metrics)) metricNames.add(key);
    for (const key of Object.keys(run.candidate.metrics)) metricNames.add(key);
  }
  const comparisons = [...metricNames]
    .sort()
    .map((metric) => compareMetric(metric, pairedRuns));

  const errors = {
    baseline: pairedRuns.reduce((sum, run) => sum + run.baseline.errors, 0),
    candidate: pairedRuns.reduce((sum, run) => sum + run.candidate.errors, 0),
  };
  const rssComparison = comparisons.find(
    (comparison) => comparison.metric === 'resource:rssMaxMiB',
  );
  const observations: string[] = [];
  if (errors.candidate > errors.baseline) {
    observations.push(
      `candidate had more failed operations (${errors.candidate}) than baseline (${errors.baseline})`,
    );
  }
  if (
    rssComparison &&
    rssComparison.candidateMedian !== null &&
    rssComparison.baselineMedian !== null &&
    rssComparison.baselineMedian > 0 &&
    rssComparison.candidateMedian > rssComparison.baselineMedian * 1.25
  ) {
    observations.push(
      `candidate peak/median RSS grew materially (${rssComparison.candidateMedian} MiB vs ${rssComparison.baselineMedian} MiB)`,
    );
  }
  if (errors.baseline > 0 || errors.candidate > 0) {
    observations.push(
      'one or more live runs had failed operations; timing comparison may be incomplete',
    );
  }

  const result = {
    schemaVersion: 1,
    generatedAt,
    host: hostInfo(),
    args: sanitizeArgs(args),
    workload,
    orderLog,
    runs: pairedRuns,
    comparisons,
    observations: {
      errors,
      warnings: observations,
    },
    git: {
      baseline: gitInfo(baselineDir),
      candidate: gitInfo(candidateDir),
    },
  };

  let writtenPath: string | null = null;
  if (outArg !== '-') {
    const { writeResult } = await import('./lib.js');
    const outPath =
      outArg ??
      join(
        'perf',
        'results',
        `${generatedAt.replace(/[:.]/g, '-')}-paired-${workload}.json`,
      );
    writtenPath = writeResult(outPath, result);
  }

  if (printJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const fmt = (value: number | string | null, width: number) =>
      (value === null ? 'n/a' : String(value)).padStart(width);
    console.log(`Paired workload: ${workload} (runs=${runs}, orders: ${orderLog.join('; ')})`);
    console.log(
      [
        'Metric'.padEnd(32),
        'baseline'.padStart(12),
        'candidate'.padStart(12),
        'delta'.padStart(12),
        'pct'.padStart(10),
        'consistent'.padStart(12),
      ].join(' '),
    );
    for (const comparison of comparisons) {
      if (
        comparison.baselineMedian === null &&
        comparison.candidateMedian === null
      ) {
        continue;
      }
      const validDeltaCount = comparison.pairedDeltas.filter(
        (delta) => delta !== null,
      ).length;
      console.log(
        [
          comparison.metric.padEnd(32),
          fmt(comparison.baselineMedian, 12),
          fmt(comparison.candidateMedian, 12),
          fmt(comparison.medianDelta, 12),
          fmt(
            comparison.medianPercentChange === null
              ? null
              : `${comparison.medianPercentChange}%`,
            10,
          ),
          fmt(
            `${comparison.directionConsistency}/${validDeltaCount}${
              comparison.consistent ? ' yes' : ''
            }`,
            12,
          ),
        ].join(' '),
      );
    }
    if (observations.length > 0) {
      console.log('Observations:');
      for (const observation of observations) console.log(`  - ${observation}`);
    }
    if (writtenPath) console.log(`Wrote ${writtenPath}`);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(
      '[perf:paired] Failed:',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  });
}
