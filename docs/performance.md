# Performance

Performance checks and live measurement tooling live under `perf/` and are
opt-in; CI runs only correctness checks (`npm run check`). See
[perf/README.md](../perf/README.md) for the full procedure and
[perf/BASELINE.md](../perf/BASELINE.md) for the local record template.

## Commands

```bash
npm run perf:checks      # deterministic local guardrail checks, no YouTube
npm run perf:scenario -- --scenario startup     # live YouTube scenario
npm run perf:paired -- --baseline-dir <checkout> --runs 5
```

All generated JSON goes to `perf/results/` (gitignored) with the command
arguments (secrets redacted), host/Node info and git commit.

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

Use `stream_*` breakdowns with paired runs to attribute waits to our
preparation or to upstream, and use process/disk sampling plus `stream.stats`
to check memory, cache and abandoned-work guardrails.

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
