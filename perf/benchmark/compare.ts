import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  booleanArg,
  parseArgs,
  round,
  stringArg,
  writeResult,
  type CliArgs,
} from './lib.js';
import {
  compareBenchmarkResults,
  type BenchmarkResult,
  type MetricComparison,
} from './metrics.js';

function printUsage(): void {
  console.log(`Usage: npm run perf:compare -- --baseline <baseline.json> --candidate <new-run.json> [options]

Compares benchmark JSON files produced by perf:benchmark / perf:baseline.
Reports medians, paired deltas, percent change and repeat direction consistency.
No pass/fail thresholds are applied.

Options:
  --baseline <path>      Baseline JSON file (required)
  --candidate <path>     Candidate/new-run JSON file (required)
  --out <path|->         Comparison JSON output path, or "-" for no JSON file
                         (default: perf/results/<timestamp>-comparison.json)
  --report <path|->      Write a Markdown comparison report
  --json                 Print the comparison JSON to stdout
`);
}

function readBenchmarkFile(filePath: string, label: string): BenchmarkResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(filePath), 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not read ${label} benchmark file ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { workloads?: unknown }).workloads)
  ) {
    throw new Error(
      `${label} file ${filePath} does not look like a perf:benchmark result`,
    );
  }
  return parsed as BenchmarkResult;
}

function fileInfo(filePath: string, result: BenchmarkResult) {
  return {
    path: resolve(filePath),
    generatedAt: result.generatedAt ?? null,
    label: result.label ?? null,
    git: result.git ?? null,
    host: result.host ?? null,
    workloadNames: result.workloadNames ?? [],
    repeats: result.repeats ?? null,
  };
}

function comparisonRow(
  comparison: MetricComparison,
  formatValue: (value: number | null, width: number) => string,
): string {
  const validDeltas = comparison.pairedDeltas.filter(
    (delta) => delta !== null,
  ).length;
  return [
    comparison.metric.padEnd(48),
    comparison.kind.padStart(9),
    formatValue(comparison.baselineMedian, 12),
    formatValue(comparison.candidateMedian, 12),
    formatValue(comparison.medianDelta, 12),
    formatValue(
      comparison.medianPercentChange === null
        ? null
        : `${comparison.medianPercentChange}%`,
      10,
    ),
    `${comparison.lowerCount}/${comparison.tieCount}/${comparison.higherCount}`.padStart(10),
    `${comparison.directionConsistency}/${validDeltas}${comparison.directionConsistent ? ' yes' : ''}`.padStart(12),
  ].join(' ');
}

function printTable(comparisons: MetricComparison[]): void {
  const fmt = (value: number | null, width: number) =>
    (value === null ? 'n/a' : String(value)).padStart(width);
  console.log(
    [
      'Metric'.padEnd(48),
      'kind'.padStart(9),
      'baseline'.padStart(12),
      'candidate'.padStart(12),
      'delta'.padStart(12),
      'pct'.padStart(10),
      'lo/tie/hi'.padStart(10),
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
    console.log(comparisonRow(comparison, fmt));
  }
}

function renderComparisonMarkdown(payload: {
  baseline: ReturnType<typeof fileInfo>;
  candidate: ReturnType<typeof fileInfo>;
  comparisons: MetricComparison[];
  counts: Record<string, unknown>;
}): string {
  const fmt = (value: number | null) =>
    value === null ? 'n/a' : String(value);
  const lines: string[] = [];
  lines.push('# Benchmark comparison');
  lines.push('');
  lines.push(
    `- Baseline: \`${payload.baseline.path}\` (${payload.baseline.generatedAt ?? 'unknown date'})`,
  );
  lines.push(
    `- Candidate: \`${payload.candidate.path}\` (${payload.candidate.generatedAt ?? 'unknown date'})`,
  );
  lines.push(
    '- Measurements only; no pass/fail thresholds are applied. "lower/tie/higher" counts paired repeats; direction consistency is the share of repeats moving in the median delta direction.',
  );
  lines.push('');
  lines.push(
    '| Metric | Kind | Baseline median | Candidate median | Delta | % | lower/tie/higher | Direction consistency |',
  );
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const comparison of payload.comparisons) {
    if (
      comparison.baselineMedian === null &&
      comparison.candidateMedian === null
    ) {
      continue;
    }
    const validDeltas = comparison.pairedDeltas.filter(
      (delta) => delta !== null,
    ).length;
    lines.push(
      `| \`${comparison.metric}\` | ${comparison.kind} | ${fmt(comparison.baselineMedian)} | ${fmt(comparison.candidateMedian)} | ${fmt(comparison.medianDelta)} | ${comparison.medianPercentChange === null ? 'n/a' : `${comparison.medianPercentChange}%`} | ${comparison.lowerCount}/${comparison.tieCount}/${comparison.higherCount} | ${comparison.directionConsistency}/${validDeltas}${comparison.directionConsistent ? ' consistent' : ''} |`,
    );
  }
  lines.push('');
  lines.push('## Counts');
  lines.push('```json');
  lines.push(JSON.stringify(payload.counts, null, 2));
  lines.push('```');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function main(): void {
  const args: CliArgs = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    printUsage();
    return;
  }
  const baselinePath = stringArg(args, 'baseline');
  const candidatePath = stringArg(args, 'candidate');
  if (!baselinePath || !candidatePath) {
    printUsage();
    throw new Error('--baseline and --candidate are required');
  }
  const baselineResult = readBenchmarkFile(baselinePath, 'baseline');
  const candidateResult = readBenchmarkFile(candidatePath, 'candidate');
  const comparisons = compareBenchmarkResults(baselineResult, candidateResult);
  const baselineInfo = fileInfo(baselinePath, baselineResult);
  const candidateInfo = fileInfo(candidatePath, candidateResult);

  const timingComparisons = comparisons.filter(
    (comparison) =>
      comparison.kind === 'timing' &&
      comparison.baselineMedian !== null &&
      comparison.candidateMedian !== null &&
      comparison.medianDelta !== null,
  );
  const counts = {
    metricsTotal: comparisons.filter(
      (comparison) =>
        comparison.baselineMedian !== null ||
        comparison.candidateMedian !== null,
    ).length,
    timingCompared: timingComparisons.length,
    timingLower: timingComparisons.filter(
      (comparison) => comparison.medianDelta! < 0,
    ).length,
    timingHigher: timingComparisons.filter(
      (comparison) => comparison.medianDelta! > 0,
    ).length,
    timingTied: timingComparisons.filter(
      (comparison) => comparison.medianDelta === 0,
    ).length,
    timingConsistent: timingComparisons.filter(
      (comparison) => comparison.directionConsistent,
    ).length,
    baselineErrors: baselineResult.workloads.reduce(
      (sum, workload) =>
        sum +
        (typeof workload.errors === 'number'
          ? workload.errors
          : workload.operations.filter((operation) => !operation.ok).length),
      0,
    ),
    candidateErrors: candidateResult.workloads.reduce(
      (sum, workload) =>
        sum +
        (typeof workload.errors === 'number'
          ? workload.errors
          : workload.operations.filter((operation) => !operation.ok).length),
      0,
    ),
  };

  const payload = {
    schemaVersion: 1,
    kind: 'benchmark-comparison',
    generatedAt: new Date().toISOString(),
    baseline: baselineInfo,
    candidate: candidateInfo,
    counts,
    comparisons,
  };

  const outArg = stringArg(args, 'out');
  const reportArg = stringArg(args, 'report');
  let outPath: string | null = null;
  if (outArg !== '-') {
    const path =
      outArg ??
      join(
        'perf',
        'results',
        `${payload.generatedAt.replace(/[:.]/g, '-')}-comparison.json`,
      );
    outPath = writeResult(path, payload);
  }
  if (reportArg && reportArg !== '-') {
    const full = resolve(reportArg);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(
      full,
      renderComparisonMarkdown({
        baseline: baselineInfo,
        candidate: candidateInfo,
        comparisons,
        counts,
      }),
      'utf8',
    );
  }

  const printJson = booleanArg(args, 'json', false);
  if (printJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `Baseline: ${baselinePath} (${baselineInfo.generatedAt ?? 'unknown'})`,
    );
    console.log(
      `Candidate: ${candidatePath} (${candidateInfo.generatedAt ?? 'unknown'})`,
    );
    printTable(comparisons);
    console.log(
      `Timing metrics: ${counts.timingLower} lower, ${counts.timingHigher} higher, ${counts.timingTied} tied; consistent direction ${counts.timingConsistent}/${counts.timingCompared}; errors ${counts.baselineErrors} -> ${counts.candidateErrors}`,
    );
    const timingPct = timingComparisons
      .map((comparison) => comparison.medianPercentChange)
      .filter((value): value is number => value !== null);
    if (timingPct.length > 0) {
      const sortedPct = [...timingPct].sort((a, b) => a - b);
      const medianPct = sortedPct[Math.floor(sortedPct.length / 2)] ?? 0;
      console.log(`Median timing change across metrics: ${round(medianPct, 1)}%`);
    }
    if (outPath) console.log(`Comparison JSON: ${outPath}`);
    if (reportArg && reportArg !== '-') {
      console.log(`Comparison report: ${resolve(reportArg)}`);
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error(
      '[perf:compare] Failed:',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  }
}
