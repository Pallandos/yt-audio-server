# Performance

Performance benchmarking lives under `perf/` and is opt-in; CI runs only
correctness checks (`npm run check`). See [perf/README.md](../perf/README.md)
for workload details and [perf/BASELINE.md](../perf/BASELINE.md) for the
baseline/local-use record template.

The goal is measurement, not pass/fail performance thresholds: capture a
baseline against real YouTube on the deployment hardware, then compare later
runs or alternating baseline/candidate checkouts to see whether a change
improves or worsens performance.

## Commands

```bash
npm run perf:benchmark -- --workload startup         # quick benchmark run
npm run perf:baseline -- --name deployment-2026-01   # full suite -> perf/baselines/
npm run perf:compare -- --baseline perf/baselines/deployment-2026-01.json \
  --candidate perf/results/after-change.json
npm run perf:paired -- --baseline-dir <checkout> --runs 5
```

Workloads: `startup`, `controls`, `disconnect`, `idle`, `long-session`, and
`all`. Each spawned run uses a fresh temporary `DATA_DIR`; result JSON records
sanitized arguments, host/CPU/RAM/Node metadata, git commit, server
configuration, operation latencies, server preparation timings, process
resource samples, cache/disk growth, byte counters and errors. Baseline
snapshots are saved as JSON plus a Markdown report under `perf/baselines/`.

## Instrumentation

The server logs structured timings without tokens or stream URLs:

- `http_request`: per-request method, path, status and `durationMs`.
- `stream_prepare`: `infoMs` (track info), `tokenMs` (playback PoToken mint),
  `decipherMs` (URL decipher), `totalMs`, `requiresTranscode`, `itag`.
  Track info and PoToken minting are independent and run concurrently.
- `stream_upstream`: upstream response header timing and HTTP status per phase.
- `stream_length_probe`: missing content-length probe duration and result.
- `stream_open` / `stream_open_failed`: time from stream request to response
  headers/first byte, `mode: direct | transcode`, range flag and error code.
- `/api/health` includes `stream.stats` counters for cache entries, active
  jobs, preparations/cache hits, upstream bytes fetched and client bytes sent.

The benchmark runner turns these plus client-observed operation timings and
`/proc`/disk sampling into the reported metrics and per-workload logs summary.

## Implemented waste-removal and responsiveness changes

- The web client reconciles queue rows by key and updates only changed fields,
  preserving row/image nodes and handlers across state updates.
- New searches abort the previous in-flight search request and ignore late
  results; stale aborts do not show offline/error feedback.
- Polling checks `document.hidden` and pauses while hidden; `visibilitychange`
  refreshes health/state and reconnects events on return.
- Static text assets are versioned from the document with content hashes,
  served with ETag/304 validation, immutable cache headers for matching
  versions and gzip for text. Audio responses are never compressed.
- Thumbnails request display-sized variants where the host supports it and
  carry explicit dimensions/aspect ratio to avoid layout shifts.
- In-memory stream resolution cache, search result cache, metadata cache and
  token caches are bounded/TTL-pruned; periodic unref timers clean expired
  entries and are stopped on shutdown.
- Playback preparation overlaps track info and PoToken minting.
- While playback is active, only the next queue item is prepared (metadata and
  stream URL, no audio bytes) via `src/player/prefetch.ts`; it is cancelled on
  any queue/playback change and never prepares for paused/empty queues.
- Search results, in-flight searches and track metadata are reused briefly
  per YouTube runtime; playback/expiry rules still use the stream cache TTL.
- Add/remove/move/play/pause/next/previous/clear controls update optimistically
  and reconcile with the server response or roll back on error.
- Transcode preparation shows a clear long-wait status and a Retry audio
  control; `X-Audio-Mode: direct|transcode` identifies the stream mode.
- Client disconnects abort in-flight direct requests, progressive transcodes
  (killing ffmpeg) and full download/transcode jobs (shared duplicate waiters
  keep the job alive while any client still waits), cleaning temporary files.

Correctness tests for these behaviours live in `tests/` and run in CI.
