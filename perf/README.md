# Performance checks and live measurements

Every opt-in performance check and live measurement tool lives under `perf/`.
Correctness tests remain in `tests/`, and CI continues to run only
`npm run check` (typecheck, unit tests, build). Nothing in `perf/` runs in CI.

The rules for this work are in the project plan: measure first, use the real
service against real YouTube for performance evidence, compare paired runs
close together with alternating order, and prefer relative improvements over
absolute latency targets. Resource limits are judged on the deployment
hardware.

## Layout

```text
perf/
  README.md                     this file
  BASELINE.md                   local baseline/usage record template and notes
  checks/                       reproducible local guardrail checks (no YouTube)
    queue-dom.test.ts
    assets.test.ts
    timing.test.ts
    cache-search-prefetch.test.ts
    stream-resources.test.ts
    helpers.ts
  live/
    lib.ts                      shared statistics, process sampling, server spawn
    scenarios.ts                live YouTube scenarios against the real service
    paired.ts                   alternating baseline/candidate comparison runner
  results/                      generated JSON results (gitignored except .gitkeep)
```

## 1. Reproducible local guardrail checks

```bash
npm run perf:checks
# equivalent: tsx --test perf/checks/*.test.ts
```

These checks are deterministic and never call YouTube. They verify the local
behaviour that the performance plan changes, with fixed sizes and no
wall-clock speed thresholds that would flake across machines:

- `queue-dom.test.ts`: a 300-row queue update (remove + move + selection) reuses
  the existing row and image DOM nodes, sizes thumbnails to display size, and
  reports the update duration.
- `assets.test.ts`: versioned static assets get immutable cache headers,
  ETag/304 validation and gzip compression; unversioned requests revalidate;
  audio streaming responses are never recompressed.
- `timing.test.ts`: `stream_prepare`, `stream_upstream`, `stream_length_probe`
  and `stream_open` log an attributable timing breakdown; info/playback
  preparation overlap; tokens and URLs are not logged.
- `cache-search-prefetch.test.ts`: bounded caches enforce caps and TTL, repeated
  and concurrent searches share work, search metadata is reused for queue
  insertion without changing the runtime, next-track preparation runs only
  while playing, never fetches audio bytes, and cancels on change.
- `stream-resources.test.ts`: a slow reader stays bounded, disconnecting stops
  the upstream download, an abandoned full transcode stops and removes temp
  files, and disconnecting a progressive transcode kills ffmpeg and stops its
  source.

To keep a copy of the check output for a comparison:

```bash
npm run perf:checks | tee perf/results/$(date +%s)-checks.tap
```

## 2. Live scenarios against the real service

```bash
npm run perf:scenario -- --scenario startup
npm run perf:scenario -- --scenario listening --runs 1
npm run perf:scenario -- --scenario idle --idle-ms 60000
npm run perf:scenario -- --scenario long-session \
  --long-session-ms 1800000 --long-session-cycle-ms 30000
```

By default the runner spawns the server from this checkout with a fresh
temporary `DATA_DIR` and `HOST=127.0.0.1`, waits until `/api/health` reports
YouTube ready, drives the real REST/stream API (search, queue, play, seek,
replay, move, next, repeated searches), samples the server process from
`/proc` (RSS, CPU ticks, cache disk size/files) and writes a JSON result with
the command arguments, host/Node info and git commit to `perf/results/`.

Useful options:

- `--base-url http://127.0.0.1:26539 --token ...` attaches to an already
  running server instead of spawning one (no process sampling in that mode).
- `--server-dir <checkout>` chooses which checkout to spawn.
- `--data-dir <dir>` keeps the server's data/cache directory for inspection.
- `--query`, `--video-id`, `--video-ids a,b,c` pin the workload so repeated
  runs exercise the same searches/tracks when YouTube allows it.
- `--out <path|->` writes elsewhere or only prints; `--json` prints the full
  result JSON.
- `--samples-interval-ms`, `--idle-ms`, `--long-session-ms`,
  `--long-session-cycle-ms`, `--wait-ready-ms` tune duration and sampling.

For scenarios that use AUTH_TOKEN, set `AUTH_TOKEN` in the environment or
pass `--token`; secrets are not written to result JSON. Use a dedicated
server/data directory because the scenario adds tracks to the queue.

## 3. Paired baseline vs candidate comparison

Create a baseline checkout (for example a git worktree) with dependencies
installed, then run alternating paired trials close together:

```bash
# in the baseline checkout: npm ci
npm run perf:paired -- \
  --baseline-dir /path/to/baseline-checkout \
  --candidate-dir /path/to/candidate-checkout \
  --scenario startup --runs 5
```

The runner alternates order (`baseline -> candidate`, then
`candidate -> baseline`, ...), launches each checkout with its own temp
`DATA_DIR`, records per-run operation timings, server preparation/log timings
and process resource samples, then writes a JSON report with:

- medians for every metric in baseline and candidate,
- paired deltas, median percent change, count of runs where candidate was
  better/worse/tied,
- direction consistency (`consistent/better`, etc.),
- guardrail warnings (failed operations, materially higher RSS).

The plan's rule for accepting a change: the improvement must be larger than
normal run-to-run variation with a consistent direction, and guardrails
(upstream requests, memory, abandoned work, errors) must not worsen. If the
comparison is inconclusive, leave the code out.

## 4. Local record of real use

Keep short notes in `perf/BASELINE.md` for real single-user sessions on the
deployment hardware: noticeable waits, stalls, retries, cancelled searches,
unclear errors, and whether the UI explained failures. No remote telemetry is
added to the server.

## Reproducibility notes

- Local checks use fixed data sizes/payloads and structural assertions, so the
  same command produces the same pass/fail result on any machine.
- Live results are stored with the exact command arguments (tokens redacted),
  host/Node metadata, git commit and server log summary. Live timings depend on
  YouTube and network conditions, so compare results produced close together
  with the paired runner rather than absolute numbers from different days.
- Generated results go to `perf/results/` (JSON files are gitignored; the
  directory itself is kept with `.gitkeep`). Copy any result you want to keep
  into notes or a commit deliberately.
