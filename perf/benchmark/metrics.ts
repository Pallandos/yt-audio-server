import {
  round,
  summarize,
  type OperationRecord,
  type SamplerSummary,
} from './lib.js';

export type MetricKind = 'timing' | 'resource' | 'errors' | 'count';

export interface WorkloadRun {
  repeat: number;
  name: string;
  durationMs: number;
  operations: OperationRecord[];
  operationSummary: Record<
    string,
    { count: number; medianMs: number; maxMs: number; errors: number }
  >;
  samples: SamplerSummary | null;
  serverLogs: Record<string, unknown> | null;
  health: Record<string, unknown> | null;
  extra: Record<string, unknown>;
  errors: number;
}

export interface MetricStats {
  kind: MetricKind;
  n: number;
  min: number;
  median: number;
  max: number;
}

export interface BenchmarkSummary {
  metrics: Record<string, MetricStats>;
}

export interface BenchmarkResult {
  schemaVersion: number;
  kind: string;
  generatedAt: string;
  label?: string;
  host: Record<string, unknown>;
  git: Record<string, unknown> | null;
  args: Record<string, unknown>;
  serverConfig: Record<string, unknown> | null;
  server: Record<string, unknown>;
  workloadNames: string[];
  repeats: number;
  workloads: WorkloadRun[];
  summary: BenchmarkSummary;
}

export interface MetricSeries {
  kind: MetricKind;
  values: Array<number | null>;
}

function kindForSuffix(prefix: string, suffix: string): MetricKind {
  if (prefix === 'op') return 'timing';
  if (prefix === 'server') return 'timing';
  if (prefix === 'errors') return 'errors';
  if (prefix === 'resource' || prefix === 'health' || prefix === 'extra') {
    return 'resource';
  }
  if (prefix === 'count') return 'count';
  return suffix.includes('Ms') ? 'timing' : 'resource';
}

function readMedian(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const median = (value as { median?: unknown }).median;
  return typeof median === 'number' && Number.isFinite(median) ? median : null;
}

function toMiB(bytes: unknown): number | null {
  return typeof bytes === 'number' && Number.isFinite(bytes)
    ? round(bytes / (1024 * 1024), 2)
    : null;
}

function workloadMetrics(
  workload: WorkloadRun,
): Record<string, { value: number; kind: MetricKind }> {
  const metrics: Record<string, { value: number; kind: MetricKind }> = {};
  const put = (
    prefix: string,
    key: string,
    value: number | null | undefined,
    kind?: MetricKind,
  ) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    const fullKey = `${prefix}:${key}`;
    metrics[fullKey] = {
      value,
      kind: kind ?? kindForSuffix(prefix, key),
    };
  };

  for (const [name, summary] of Object.entries(workload.operationSummary)) {
    put('op', name, summary.medianMs, 'timing');
  }
  for (const key of [
    'prepareMs',
    'infoMs',
    'tokenMs',
    'decipherMs',
    'openMs',
    'upstreamMs',
  ]) {
    put('server', key, readMedian(workload.serverLogs?.[key]), 'timing');
  }
  put('errors', 'total', workload.errors, 'errors');

  const samples = workload.samples;
  if (samples) {
    put('resource', 'rssStartMiB', toMiB(samples.rssStartBytes));
    put('resource', 'rssEndMiB', toMiB(samples.rssEndBytes));
    put('resource', 'rssDeltaMiB', toMiB(samples.rssDeltaBytes));
    put('resource', 'rssMaxMiB', toMiB(samples.rssMaxBytes));
    put('resource', 'rssMedianMiB', toMiB(samples.rssMedianBytes));
    put('resource', 'cpuPercentMedian', samples.cpuPercentMedian);
    put('resource', 'cpuPercentMax', samples.cpuPercentMax);
    put(
      'resource',
      'cacheBytesStartMiB',
      toMiB(samples.cacheBytesStart),
    );
    put('resource', 'cacheBytesEndMiB', toMiB(samples.cacheBytesEnd));
    put('resource', 'cacheBytesMaxMiB', toMiB(samples.cacheBytesMax));
    put('resource', 'cacheFilesStart', samples.cacheFilesStart);
    put('resource', 'cacheFilesEnd', samples.cacheFilesEnd);
    put('resource', 'peakCacheFiles', samples.peakCacheFiles);
  }

  const stream = workload.health?.stream as
    | { stats?: Record<string, unknown> }
    | undefined;
  const stats = stream?.stats;
  if (stats) {
    for (const key of [
      'cacheEntries',
      'activeResolves',
      'activeTranscodeJobs',
      'activeProgressiveJobs',
      'upstreamBytesFetched',
      'clientBytesSent',
    ]) {
      put('health', key, stats[key] as number | undefined);
    }
  }

  return metrics;
}

export function extractMetricSeries(
  workloads: WorkloadRun[],
): Record<string, MetricSeries> {
  const byName = new Map<string, Map<number, Record<string, { value: number; kind: MetricKind }>>>();
  for (const workload of workloads) {
    let repeats = byName.get(workload.name);
    if (!repeats) {
      repeats = new Map();
      byName.set(workload.name, repeats);
    }
    repeats.set(workload.repeat, workloadMetrics(workload));
  }

  const series: Record<string, MetricSeries> = {};
  for (const [workloadName, repeats] of byName) {
    const repeatIndices = [...repeats.keys()].sort((a, b) => a - b);
    if (repeatIndices.length === 0) continue;
    const maxRepeat = repeatIndices[repeatIndices.length - 1]!;
    const allKeys = new Set<string>();
    for (const metrics of repeats.values()) {
      for (const key of Object.keys(metrics)) allKeys.add(key);
    }
    for (const key of allKeys) {
      const values: Array<number | null> = new Array(maxRepeat + 1).fill(null);
      let kind: MetricKind = 'timing';
      for (const repeat of repeatIndices) {
        const entry = repeats.get(repeat)![key];
        if (!entry) continue;
        values[repeat] = entry.value;
        kind = entry.kind;
      }
      series[`${workloadName}:${key}`] = { kind, values };
    }
  }
  return series;
}

export function buildBenchmarkSummary(
  workloads: WorkloadRun[],
): BenchmarkSummary {
  const series = extractMetricSeries(workloads);
  const metrics: Record<string, MetricStats> = {};
  for (const key of Object.keys(series).sort()) {
    const entry = series[key]!;
    const finite = entry.values.filter(
      (value): value is number => typeof value === 'number',
    );
    const stats = summarize(finite);
    if (!stats) continue;
    metrics[key] = {
      kind: entry.kind,
      n: stats.n,
      min: round(stats.min, 2),
      median: round(stats.median, 2),
      max: round(stats.max, 2),
    };
  }
  return { metrics };
}

export function attachBenchmarkSummary<T extends { workloads: WorkloadRun[] }>(
  result: T,
): T & { summary: BenchmarkSummary } {
  return { ...result, summary: buildBenchmarkSummary(result.workloads) };
}

export interface MetricComparison {
  metric: string;
  kind: MetricKind;
  lowerIsBetter: boolean;
  baselineValues: Array<number | null>;
  candidateValues: Array<number | null>;
  baselineMedian: number | null;
  candidateMedian: number | null;
  medianDelta: number | null;
  medianPercentChange: number | null;
  pairedDeltas: Array<number | null>;
  lowerCount: number;
  higherCount: number;
  tieCount: number;
  directionConsistency: number;
  directionConsistent: boolean;
  change: 'lower' | 'higher' | 'same' | 'n/a';
}

export function compareBenchmarkResults(
  baseline: { workloads: WorkloadRun[] },
  candidate: { workloads: WorkloadRun[] },
): MetricComparison[] {
  const baseSeries = extractMetricSeries(baseline.workloads);
  const candSeries = extractMetricSeries(candidate.workloads);
  const keys = [
    ...new Set([...Object.keys(baseSeries), ...Object.keys(candSeries)]),
  ].sort();
  const comparisons: MetricComparison[] = [];
  for (const metric of keys) {
    const base = baseSeries[metric];
    const cand = candSeries[metric];
    const kind = base?.kind ?? cand?.kind ?? 'timing';
    const baseValues = base?.values ?? [];
    const candValues = cand?.values ?? [];
    const maxLength = Math.max(baseValues.length, candValues.length);
    const paddedBase = Array.from(
      { length: maxLength },
      (_, index) => baseValues[index] ?? null,
    );
    const paddedCand = Array.from(
      { length: maxLength },
      (_, index) => candValues[index] ?? null,
    );
    const pairedDeltas = Array.from({ length: maxLength }, (_, index) => {
      const a = paddedBase[index];
      const b = paddedCand[index];
      return typeof a === 'number' && typeof b === 'number'
        ? round(b - a, 2)
        : null;
    });
    const validDeltas = pairedDeltas.filter(
      (value): value is number => value !== null,
    );
    const baseFinite = paddedBase.filter(
      (value): value is number => typeof value === 'number',
    );
    const candFinite = paddedCand.filter(
      (value): value is number => typeof value === 'number',
    );
    const baselineMedianRaw = summarize(baseFinite)?.median ?? null;
    const candidateMedianRaw = summarize(candFinite)?.median ?? null;
    const medianDeltaRaw = summarize(validDeltas)?.median ?? null;
    const baselineMedian =
      baselineMedianRaw === null ? null : round(baselineMedianRaw, 2);
    const candidateMedian =
      candidateMedianRaw === null ? null : round(candidateMedianRaw, 2);
    const medianDelta =
      medianDeltaRaw === null ? null : round(medianDeltaRaw, 2);
    const medianPercentChange =
      medianDeltaRaw !== null &&
      baselineMedianRaw !== null &&
      baselineMedianRaw !== 0
        ? round((medianDeltaRaw / baselineMedianRaw) * 100, 1)
        : null;
    const lowerCount = validDeltas.filter((delta) => delta < 0).length;
    const higherCount = validDeltas.filter((delta) => delta > 0).length;
    const tieCount = validDeltas.filter((delta) => delta === 0).length;
    const directionSign =
      medianDeltaRaw === null
        ? 0
        : medianDeltaRaw < 0
          ? -1
          : medianDeltaRaw > 0
            ? 1
            : 0;
    const directionConsistency =
      directionSign === 0
        ? validDeltas.length
        : validDeltas.filter((delta) =>
            directionSign < 0 ? delta < 0 : delta > 0,
          ).length;
    const directionConsistent =
      validDeltas.length === 0 ||
      directionConsistency === validDeltas.length ||
      (validDeltas.length >= 3 &&
        directionConsistency >= Math.ceil(validDeltas.length * 0.8));
    comparisons.push({
      metric,
      kind,
      lowerIsBetter: kind !== 'resource',
      baselineValues: paddedBase,
      candidateValues: paddedCand,
      baselineMedian,
      candidateMedian,
      medianDelta,
      medianPercentChange,
      pairedDeltas,
      lowerCount,
      higherCount,
      tieCount,
      directionConsistency,
      directionConsistent,
      change:
        medianDelta === null
          ? 'n/a'
          : medianDelta < 0
            ? 'lower'
            : medianDelta > 0
              ? 'higher'
              : 'same',
    });
  }
  return comparisons;
}

export function renderMarkdownReport(
  result: BenchmarkResult,
  comparisons?: MetricComparison[],
): string {
  const lines: string[] = [];
  lines.push(`# Benchmark baseline${result.label ? `: ${result.label}` : ''}`);
  lines.push('');
  lines.push(`- Generated: ${result.generatedAt}`);
  const git = result.git as
    | { commit?: string | null; branch?: string | null; dirty?: boolean }
    | null;
  if (git) {
    lines.push(
      `- Git: ${git.commit ?? 'unknown'}${git.branch ? ` (${git.branch})` : ''}${git.dirty ? ' dirty' : ''}`,
    );
  }
  const host = result.host as Record<string, unknown>;
  lines.push(
    `- Host: ${host.hostname ?? 'unknown'} · ${host.platform ?? 'unknown'} ${host.release ?? ''} · ${host.arch ?? ''} · Node ${host.node ?? ''} · CPU ${host.cpuModel ?? ''} ×${host.cpuCount ?? '?'} · RAM ${host.totalMemBytes ? round(Number(host.totalMemBytes) / 1024 ** 3, 1) : '?'} GiB`,
  );
  lines.push(`- Workloads: ${result.workloadNames.join(', ')}`);
  lines.push(`- Repeats: ${result.repeats}`);
  lines.push(`- Arguments: \`${JSON.stringify(result.args)}\``);
  lines.push(
    '- Measurements only; there are no pass/fail thresholds. Compare with `npm run perf:compare -- --baseline <this-file> --candidate <new-run.json>`.',
  );
  if (result.serverConfig) {
    lines.push('');
    lines.push('## Server configuration');
    lines.push('```json');
    lines.push(JSON.stringify(result.serverConfig, null, 2));
    lines.push('```');
  }
  lines.push('');
  lines.push('## Summary metrics');
  lines.push('');
  lines.push('| Metric | Kind | n | Min | Median | Max |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const [metric, stats] of Object.entries(result.summary.metrics)) {
    lines.push(
      `| \`${metric}\` | ${stats.kind} | ${stats.n} | ${stats.min} | ${stats.median} | ${stats.max} |`,
    );
  }
  if (comparisons && comparisons.length > 0) {
    lines.push('');
    lines.push('## Comparison');
    lines.push('');
    lines.push(
      '| Metric | Kind | Baseline median | Candidate median | Delta | % | Direction consistency |',
    );
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const comparison of comparisons) {
      const valid = comparison.pairedDeltas.filter(
        (delta) => delta !== null,
      ).length;
      lines.push(
        `| \`${comparison.metric}\` | ${comparison.kind} | ${comparison.baselineMedian ?? 'n/a'} | ${comparison.candidateMedian ?? 'n/a'} | ${comparison.medianDelta ?? 'n/a'} | ${comparison.medianPercentChange === null ? 'n/a' : `${comparison.medianPercentChange}%`} | ${comparison.directionConsistency}/${valid}${comparison.directionConsistent ? ' consistent' : ''} |`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
