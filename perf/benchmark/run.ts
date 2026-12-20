import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OperationRecorder,
  ProcessSampler,
  apiRequest,
  booleanArg,
  extractServerConfig,
  gitInfo,
  hostInfo,
  listArg,
  numberArg,
  parseArgs,
  sanitizeArgs,
  sanitizeHealth,
  startServer,
  stringArg,
  summarizeSamples,
  summarizeServerLogs,
  waitForHealth,
  writeResult,
  type LogEntry,
  type SamplerSummary,
} from './lib.js';
import {
  attachBenchmarkSummary,
  renderMarkdownReport,
  type BenchmarkResult,
  type WorkloadRun,
} from './metrics.js';
import {
  executeWorkload,
  type WorkloadContext,
  type WorkloadOptions,
} from './workloads.js';

const ALL_WORKLOADS = [
  'startup',
  'controls',
  'disconnect',
  'idle',
  'long-session',
] as const;

const KNOWN_WORKLOADS = new Set<string>([...ALL_WORKLOADS, 'listening']);

interface ParsedOptions {
  workloadNames: string[];
  repeats: number;
  query: string;
  videoId?: string;
  videoIds?: string[];
  token?: string;
  serverDir: string;
  baseUrl?: string;
  dataDir?: string;
  samplesIntervalMs: number;
  waitReadyMs: number;
  workloadOptions: WorkloadOptions;
  outArg?: string;
  reportArg?: string;
  printJson: boolean;
  saveBaseline: boolean;
  baselineName?: string;
  generatedAt: string;
}

function printUsage(): void {
  console.log(`Usage: npm run perf:benchmark -- [options]
       npm run perf:baseline -- [--name <label>] [options]

Runs benchmark workloads against the real service and real YouTube, records
latency samples and process/disk resources, and writes a measurement-only JSON
result. No pass/fail thresholds are applied.

Options:
  --workload <list>              startup, controls, disconnect, idle, long-session,
                                 all, or comma-separated names (default: startup)
  --repeats <n>                  Repeat the workload list with fresh servers (default: 1)
  --query "artist song"          Search query (default: "Daft Punk Veridis Quo")
  --video-id <id>                Force an 11-char video id for single-track workloads
  --video-ids a,b,c              Force track ids for controls/long-session
  --server-dir <path>            Server checkout to spawn (default: repo root)
  --base-url <url>               Attach to a running server instead of spawning
                                 (single workload, repeats=1, no baseline save)
  --token <token>                AUTH_TOKEN (defaults to $AUTH_TOKEN)
  --data-dir <path>              Base DATA_DIR; each run gets a subdirectory
  --samples-interval-ms <ms>     Process sample interval (default: 1000)
  --idle-ms <ms>                 Idle workload duration (default: 30000)
  --long-session-ms <ms>         Long-session duration (default: 60000)
  --long-session-cycle-ms <ms>   Pause between long-session cycles (default: 5000)
  --disconnect-settle-ms <ms>    Wait after stream disconnect before sampling (default: 2000)
  --wait-ready-ms <ms>           Max wait for YouTube readiness (default: 60000)
  --save-baseline [label]        Save a baseline snapshot JSON + summary Markdown
                                 under perf/baselines/ (or use --name with perf:baseline)
  --name <label>                 Baseline name / result label
  --out <path|->                 Result JSON path, or "-" for stdout only
  --report <path>                Also write a Markdown summary report
  --json                         Print the full result JSON to stdout
`);
}

function expandWorkloads(raw: string): string[] {
  const names = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (names.length === 0) return ['startup'];
  const expanded: string[] = [];
  for (const name of names) {
    if (name === 'all') {
      expanded.push(...ALL_WORKLOADS);
    } else {
      const normalized = name === 'listening' ? 'controls' : name;
      if (!KNOWN_WORKLOADS.has(normalized)) {
        throw new Error(
          `Unknown workload "${name}". Use startup, controls, disconnect, idle, long-session, or all.`,
        );
      }
      expanded.push(normalized);
    }
  }
  return [...new Set(expanded)];
}

function parseOptions(): ParsedOptions {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    printUsage();
    process.exit(0);
  }
  const workloadNames = expandWorkloads(stringArg(args, 'workload', 'startup')!);
  const repeats = Math.max(1, Math.floor(numberArg(args, 'repeats', 1)));
  const generatedAt = new Date().toISOString();
  const saveBaselineArg = args['save-baseline'];
  const saveBaseline = saveBaselineArg !== undefined;
  let baselineName = stringArg(args, 'name');
  if (typeof saveBaselineArg === 'string' && !baselineName) {
    baselineName = saveBaselineArg;
  }
  return {
    workloadNames,
    repeats,
    query: stringArg(args, 'query', 'Daft Punk Veridis Quo')!,
    videoId: stringArg(args, 'video-id'),
    videoIds: listArg(args, 'video-ids'),
    token: stringArg(args, 'token', process.env.AUTH_TOKEN),
    serverDir: stringArg(args, 'server-dir', process.cwd())!,
    baseUrl: stringArg(args, 'base-url'),
    dataDir: stringArg(args, 'data-dir'),
    samplesIntervalMs: numberArg(args, 'samples-interval-ms', 1000),
    waitReadyMs: numberArg(args, 'wait-ready-ms', 60_000),
    workloadOptions: {
      idleMs: numberArg(args, 'idle-ms', 30_000),
      longSessionMs: numberArg(args, 'long-session-ms', 60_000),
      longSessionCycleMs: numberArg(args, 'long-session-cycle-ms', 5000),
      disconnectSettleMs: numberArg(args, 'disconnect-settle-ms', 2000),
    },
    outArg: stringArg(args, 'out'),
    reportArg: stringArg(args, 'report'),
    printJson: booleanArg(args, 'json', false),
    saveBaseline,
    baselineName,
    generatedAt,
  };
}

function baselinePathFor(name: string): string {
  if (name.includes('/') || name.includes('\\') || name.endsWith('.json')) {
    return name.endsWith('.json') ? resolve(name) : resolve(name, 'baseline.json');
  }
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-');
  return resolve('perf', 'baselines', `${safe}.json`);
}

function reportPathForBaseline(jsonPath: string): string {
  return jsonPath.endsWith('.json')
    ? `${jsonPath.slice(0, -'.json'.length)}.md`
    : `${jsonPath}.md`;
}

async function runWorkloadOnce(options: {
  workload: string;
  repeat: number;
  parsed: ParsedOptions;
  log: (message: string) => void;
}): Promise<{ workload: WorkloadRun; logs: LogEntry[] }> {
  const { workload, repeat, parsed, log } = options;
  let spawned: Awaited<ReturnType<typeof startServer>> | null = null;
  let sampler: ProcessSampler | undefined;
  let logStart = 0;

  try {
    let baseUrl = parsed.baseUrl;
    let cacheDir: string | undefined;
    if (!baseUrl) {
      let dataDir: string | undefined;
      if (parsed.dataDir) {
        const safeWorkload = workload.replace(/[^A-Za-z0-9._-]+/g, '-');
        dataDir = join(parsed.dataDir, `run-${repeat + 1}-${safeWorkload}`);
        mkdirSync(dataDir, { recursive: true });
      }
      log(
        `Spawning server (workload=${workload}, repeat=${repeat + 1}/${parsed.repeats})...`,
      );
      spawned = await startServer({
        repoDir: parsed.serverDir,
        token: parsed.token,
        dataDir,
        waitReadyMs: parsed.waitReadyMs,
      });
      baseUrl = spawned.baseUrl;
      cacheDir = spawned.cacheDir;
      log(`Server ready at ${baseUrl} (pid ${spawned.pid}).`);
    } else {
      log(`Attaching to ${baseUrl} (workload=${workload}).`);
      await waitForHealth(baseUrl, parsed.token, parsed.waitReadyMs, true);
    }

    if (spawned && spawned.pid > 0) {
      sampler = new ProcessSampler(
        spawned.pid,
        parsed.samplesIntervalMs,
        cacheDir,
      );
      sampler.start();
    }
    if (spawned) logStart = spawned.logs.length;

    const recorder = new OperationRecorder();
    const ctx: WorkloadContext = {
      baseUrl,
      token: parsed.token,
      query: parsed.query,
      videoId: parsed.videoId,
      videoIds: parsed.videoIds,
      recorder,
      log,
    };
    const startedAt = performance.now();
    const output = await executeWorkload(workload, ctx, parsed.workloadOptions);
    const durationMs = performance.now() - startedAt;
    sampler?.sample();
    const samples: SamplerSummary | null = sampler
      ? summarizeSamples(sampler.stop())
      : null;
    sampler = undefined;

    const health = await apiRequest<Record<string, unknown>>(
      baseUrl,
      parsed.token,
      '/api/health',
    )
      .then((result) => (result.ok ? sanitizeHealth(result.data) : null))
      .catch(() => null);
    const logsSlice = spawned ? spawned.logs.slice(logStart) : [];
    const operationSummary = recorder.summary();
    const errors = recorder.operations.filter((operation) => !operation.ok).length;
    const workloadRun: WorkloadRun = {
      repeat,
      name: workload,
      durationMs: Math.round(durationMs * 10) / 10,
      operations: recorder.operations,
      operationSummary,
      samples,
      serverLogs:
        logsSlice.length > 0 ? summarizeServerLogs(logsSlice) : null,
      health,
      extra: output.extra,
      errors,
    };
    return { workload: workloadRun, logs: logsSlice };
  } finally {
    sampler?.stop();
    if (spawned) {
      await spawned.stop();
      if (!parsed.dataDir) {
        rmSync(spawned.dataDir, { recursive: true, force: true });
      }
    }
  }
}

function printSummaryTable(result: BenchmarkResult): void {
  const fmt = (value: number, width: number) => String(value).padStart(width);
  console.log(
    [
      'Metric'.padEnd(44),
      'kind'.padStart(9),
      'n'.padStart(3),
      'min'.padStart(10),
      'median'.padStart(11),
      'max'.padStart(11),
    ].join(' '),
  );
  for (const [metric, stats] of Object.entries(result.summary.metrics)) {
    console.log(
      [
        metric.padEnd(44),
        stats.kind.padStart(9),
        String(stats.n).padStart(3),
        fmt(stats.min, 10),
        fmt(stats.median, 11),
        fmt(stats.max, 11),
      ].join(' '),
    );
  }
}

async function main(): Promise<void> {
  const parsed = parseOptions();
  if (parsed.baseUrl) {
    if (parsed.saveBaseline) {
      throw new Error(
        '--save-baseline must spawn a local server; do not combine it with --base-url.',
      );
    }
    if (parsed.repeats > 1 || parsed.workloadNames.length > 1) {
      throw new Error(
        '--base-url attaches to one server, so use a single workload and --repeats 1.',
      );
    }
  }
  const log = (message: string) => {
    if (!parsed.printJson) console.error(`[perf] ${message}`);
  };

  const workloads: WorkloadRun[] = [];
  const allLogs: LogEntry[] = [];
  for (let repeat = 0; repeat < parsed.repeats; repeat += 1) {
    for (const workloadName of parsed.workloadNames) {
      const { workload, logs } = await runWorkloadOnce({
        workload: workloadName,
        repeat,
        parsed,
        log,
      });
      workloads.push(workload);
      allLogs.push(...logs);
    }
  }

  const label = parsed.baselineName;
  const baseResult: Omit<BenchmarkResult, 'summary'> = {
    schemaVersion: 2,
    kind: 'benchmark-run',
    generatedAt: parsed.generatedAt,
    ...(label ? { label } : {}),
    host: hostInfo(),
    git: gitInfo(parsed.serverDir),
    args: sanitizeArgs(parseArgs(process.argv.slice(2))),
    serverConfig: extractServerConfig(allLogs),
    server: {
      spawned: !parsed.baseUrl,
      dir: parsed.baseUrl ? null : parsed.serverDir,
      baseUrl: parsed.baseUrl ?? null,
      isolatedPerWorkload: !parsed.baseUrl,
    },
    workloadNames: parsed.workloadNames,
    repeats: parsed.repeats,
    workloads,
  };
  const result = attachBenchmarkSummary(baseResult);

  const stamp = parsed.generatedAt.replace(/[:.]/g, '-');
  let baselineJsonPath: string | null = null;
  let baselineMdPath: string | null = null;
  let resultPath: string | null = null;

  if (parsed.saveBaseline) {
    const name =
      parsed.baselineName ??
      `baseline-${stamp}`;
    baselineJsonPath = baselinePathFor(name);
    baselineMdPath = reportPathForBaseline(baselineJsonPath);
    writeResult(baselineJsonPath, result);
    mkdirSync(dirname(baselineMdPath), { recursive: true });
    writeFileSync(
      baselineMdPath,
      renderMarkdownReport(result),
      'utf8',
    );
    if (parsed.outArg && parsed.outArg !== '-' && resolve(parsed.outArg) !== baselineJsonPath) {
      resultPath = writeResult(parsed.outArg, result);
    }
  } else if (parsed.outArg) {
    if (parsed.outArg !== '-') resultPath = writeResult(parsed.outArg, result);
  } else {
    resultPath = writeResult(
      join('perf', 'results', `${stamp}-benchmark-${parsed.workloadNames.join('-')}.json`),
      result,
    );
  }

  if (parsed.reportArg && parsed.reportArg !== '-') {
    mkdirSync(dirname(resolve(parsed.reportArg)), { recursive: true });
    writeFileSync(
      resolve(parsed.reportArg),
      renderMarkdownReport(result),
      'utf8',
    );
  }

  if (parsed.printJson || parsed.outArg === '-') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Benchmark run: workloads=${parsed.workloadNames.join(',')} repeats=${parsed.repeats} generated=${parsed.generatedAt}`,
    );
    printSummaryTable(result);
    if (baselineJsonPath) console.log(`Baseline JSON: ${baselineJsonPath}`);
    if (baselineMdPath) console.log(`Baseline report: ${baselineMdPath}`);
    if (resultPath) console.log(`Result JSON: ${resultPath}`);
    if (parsed.reportArg && parsed.reportArg !== '-') {
      console.log(`Report: ${resolve(parsed.reportArg)}`);
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(
      '[perf] Benchmark failed:',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  });
}
