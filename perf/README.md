# Benchmarks and baselines

`perf/` is the opt-in benchmark suite for the real audio server. Its purpose is
to measure the running application against real YouTube and keep a comparable
baseline, so future changes can be shown to improve or worsen performance.

There are **no pass/fail performance thresholds** in this directory. Correctness
assertions live in `tests/` and CI (`npm run check`); benchmark results are
measurements, deltas and direction consistency.

```text
perf/
  README.md                     this file
  BASELINE.md                   local baseline / real-use record template
  benchmark/
    lib.ts                      statistics, process sampling, server spawn, API helpers
    workloads.ts                real-service workloads (startup, controls, idle, ...)
    metrics.ts                  metric extraction, summaries and Markdown reports
    run.ts                      benchmark runner + baseline snapshot saving
    compare.ts                  baseline vs candidate comparison report
    paired.ts                   alternating A/B checkout comparison runner
  baselines/                    saved baseline snapshots (JSON + Markdown)
  results/                      other generated benchmark/comparison JSON (gitignored)
```

## Benchmark workloads

Every workload runs against the real server and real YouTube. The runner spawns
a fresh server from the chosen checkout with a new temporary `DATA_DIR`, waits
until `/api/health` reports YouTube ready, drives the API/stream endpoints, and
samples the server process and cache directory. `--base-url` can attach to an
already running server for a single workload (without process sampling).

- **`startup`**: search, add the track, play, and request the first audio bytes.
  Records `search`, `queue_add`, `player_play`, `time_to_first_audio` and
  `startup_to_first_audio`.
- **`controls`**: search first/repeated/again, add multiple results, play,
  seek to the middle, replay, reorder the queue, pause/resume, skip next and
  request the next track's first audio.
- **`disconnect`**: prepare and play a track, open the stream, read a first
  chunk, disconnect, wait, then sample `/api/health` stream stats to see
  whether active jobs/buffers were released.
- **`idle`**: sample an idle server's RSS, CPU and cache over a configurable
  duration.
- **`long-session`**: run repeated listening cycles (first audio, seek, periodic
  search, skip/next) for a configurable duration while sampling process
  resources.
- **`all`**: runs `startup`, `controls`, `disconnect`, `idle`, `long-session`.
  Each workload gets a fresh server/data directory.

Recorded measurements include:

- client-observed operation latencies and time to first audio/seek/replay;
- server preparation breakdown from structured logs (`stream_prepare` phases,
  upstream response and length probe, stream open);
- process RSS start/end/max/median, CPU %, disk cache bytes/files, and health
  stream counters (cache entries, active jobs, upstream bytes fetched vs
  client bytes sent);
- error counts and raw per-operation samples.

No remote telemetry is added to the server; all measurement is local.

## Running a benchmark

```bash
# Quick single workload
npm run perf:benchmark -- --workload startup

# Repeat workloads (fresh server per repeat) and keep raw results
npm run perf:benchmark -- --workload startup,controls --repeats 3
```

Useful options:

- `--workload startup|controls|disconnect|idle|long-session|all` or a comma
  separated list.
- `--repeats <n>` repeats the workload list with fresh servers.
- `--query`, `--video-id`, `--video-ids a,b,c` pin the actual YouTube inputs so
  later runs exercise the same work.
- `--server-dir <checkout>` benchmarks another checkout than the current one.
- `--data-dir <path>` keeps each run's data/cache under subdirectories.
- `--samples-interval-ms`, `--idle-ms`, `--long-session-ms`,
  `--long-session-cycle-ms`, `--disconnect-settle-ms`, `--wait-ready-ms`
  configure durations and sampling.
- `--out <path|->`, `--report <path>`, `--json` control output files/stdout.

By default result JSON goes to `perf/results/` with the exact command arguments
(tokens/cookies redacted), host/Node/CPU/RAM metadata, git commit, server
configuration and the measured values.

## Saving a baseline

A baseline is a benchmark snapshot you keep for future comparison. Save one on
the deployment hardware once the server is configured as you actually use it
(cookies/PoToken setup, audio preference, storage):

```bash
npm run perf:baseline -- --name deployment-2026-01 --repeats 3 \
  --query "Daft Punk Veridis Quo" \
  --idle-ms 60000 --long-session-ms 300000 --long-session-cycle-ms 30000
```

`npm run perf:baseline` runs the full workload list (`--workload all`) and
writes:

- `perf/baselines/<name>.json`: raw benchmark result, metrics, metadata and
  environment/commit/config;
- `perf/baselines/<name>.md`: readable summary report (measurements only).

Baseline snapshots are meant to be kept (commit them or store them with your
deployment notes). `perf/results/` is for intermediate/new runs and is
gitignored. The name defaults to a timestamp if `--name` is omitted.

## Comparing a later run against a baseline

```bash
# Save a new measurement run, then compare
npm run perf:benchmark -- --workload startup,controls --repeats 3 \
  --out perf/results/after-change.json
npm run perf:compare -- \
  --baseline perf/baselines/deployment-2026-01.json \
  --candidate perf/results/after-change.json \
  --report perf/results/after-change.md
```

The comparison reports each metric's baseline/candidate medians, paired deltas,
percent change, lower/tie/higher repeat counts and direction consistency. No
automatic verdict is applied; read the deltas alongside run-to-run variation and
the collected resource/error counters. The comparison JSON goes to
`perf/results/` unless `--out` is given; `--report` writes a Markdown table.

For checking a code change against a baseline checkout close together in time,
use the alternating paired runner:

```bash
npm run perf:paired -- \
  --baseline-dir /path/to/baseline-checkout \
  --candidate-dir /path/to/candidate-checkout \
  --workload startup --runs 5
```

Both checkouts need dependencies installed. The runner alternates order
(`baseline -> candidate`, then `candidate -> baseline`, ...), uses fresh temp
`DATA_DIR`s, and reports paired medians, deltas and direction consistency. It
also notes failed operations and materially higher RSS without applying
pass/fail thresholds.

## Local record of real use

Keep short dated notes in `perf/BASELINE.md` for real single-user sessions on
the deployment machine: noticeable waits, stalls, retries, cancelled searches,
unclear errors, whether the UI explained transcode waits/failures, and the
baseline/change summaries you compared. Measurements should be taken on the
machine where the server actually runs.

## Reproducibility notes

- Workload definitions, fixed query/video-id pins, sampling logic and result
  schema are code in this directory; baseline snapshots record arguments, host
  metadata, commit and server configuration.
- Every spawned workload uses a fresh temporary `DATA_DIR`, except when you
  explicitly pass `--data-dir`.
- Live timings vary with YouTube/network conditions: compare runs close together
  (paired runner) or use repeated benchmark runs and look at medians and
  direction consistency rather than single absolute numbers.
- Generated baseline files are stable JSON; keep them with the deployment
  environment they were measured on.
