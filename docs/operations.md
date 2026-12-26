# Operations

## Security posture

- The server defaults to binding `0.0.0.0` and has no built-in TLS. When it is
  bound to a non-loopback address and `AUTH_TOKEN` is unset, startup logs a
  security warning. Use it only on a trusted LAN or VPN (for example
  Tailscale/WireGuard), or put a reverse proxy with HTTPS and authentication in
  front of it.
- Set `AUTH_TOKEN` whenever the server is reachable by others. The token is
  checked with a timing-safe comparison and accepted as
  `Authorization: Bearer <token>` or `?token=<token>`. The query form is needed
  by the web UI, SSE, `<audio>` stream/preload elements and Media Session
  artwork proxy; avoid logging URLs with tokens in a public reverse proxy if
  that matters to you.
- For iPhone Home Screen installation/background playback, serve the app over
  HTTPS with a trusted certificate through a reverse proxy or Tailscale; see
  [Phone PWA](pwa.md). The service worker caches only same-origin static shell
  assets and never intercepts `/api/*` or audio Range requests.
- Cookie files and `data/` are sensitive. The state file contains queue
  metadata, and cache files contain downloaded audio. Treat YouTube cookies as
  passwords: never commit them, and restrict file permissions on the server.
- Use this for personal listening on top of normal YouTube Music access. Do not
  expose it as a public rebroadcast service or use it to bypass YouTube
  restrictions.

The configuration summary logged at startup uses `describeConfig`, which omits
cookies and tokens and only reports whether they are configured.

## Deployment

**Docker is the recommended deployment method.** Use the published image and
Compose files as described in [Docker deployment](docker.md). The container
runs as a non-root user, bundles ffmpeg, binds the host port to `127.0.0.1`
by default and keeps state and cache in a `/data` volume.

Running from source (development or custom setups):

- Requires Node.js 22+ (tested on Node 24). Install ffmpeg only if tracks may
  lack audio-only formats; the fallback uses `libmp3lame`.
- For a production-style run:

```bash
npm install
npm run build
npm run start:prod
```

- Put `.env` next to the working directory, or provide environment variables
  directly. `DATA_DIR` defaults to `./data` relative to the working directory;
  keep it on persistent storage so queue state and the MP3 cache survive
  restarts. `data/` and `.env` are gitignored.
- `SIGINT` and `SIGTERM` trigger graceful shutdown: the HTTP server is closed
  and the process exits, with a 2-second forced-exit fallback.
- Behind a reverse proxy, set `HOST=127.0.0.1` to avoid exposing the Node
  process directly (inside the Docker container keep `HOST=0.0.0.0` and use
  `BIND_ADDR` instead). The built-in server has no rate limiting, TLS, or user
  accounts.

## Diagnostics

- `GET /api/health` reports `ok`, service/version, `authEnabled`, the YouTube
  initialization status (`idle` / `initializing` / `ready` / `error`, with
  cookie and PoToken flags), ffmpeg availability, audio preference, stream
  counters (`stream.stats`: cache entries, active jobs, preparations/cache
  hits, upstream bytes fetched, client bytes sent), and the current track. It
  remains reachable while YouTube initializes in the background. If
  `AUTH_TOKEN` is set, supply it as a bearer header or query token.
- Startup logs include `[config]` (redacted settings), `[server]` (listen
  address and auth warning), `[security]` when relevant, `[youtube]`
  initialization/PoToken progress, `[session]` state load/persist warnings, and
  `[http]` unhandled request errors. Request/stream logs include structured
  `durationMs` timing and `stream_prepare` phase breakdowns (`infoMs`,
  `tokenMs`, `decipherMs`, `totalMs`) without tokens or stream URLs.
- `npm run perf:benchmark`, `npm run perf:baseline`, `npm run perf:compare`
  and `npm run perf:paired` are opt-in benchmark tools under `perf/` (outside
  CI); see [Performance](performance.md).
- `npm run probe` (with optional `"query" videoId` arguments) performs a live
  check of YouTube access, PoToken generation, format selection, and a 1 KB
  upstream Range request. See [Development](development.md).

## Sensitive and generated data

```text
data/
  state.sqlite             SQLite queue database (state.json is read once for migration)
  cache/<videoId>.mp3      transcoded audio files for combined-only tracks
```

- Queue snapshot state is stored in SQLite (`state.sqlite`, schema version 2
  with saved playback position); on startup the queue and saved position are
  restored with playback paused and invalid entries are filtered out. In the
  container this lives in the `/data` volume.
- Transcode cache files are evicted when they exceed `CACHE_MAX_AGE_MS`
  (default 7 days) or `CACHE_MAX_BYTES` (default 512 MiB); set
  `CACHE_MAX_AGE_MS=0` to disable age eviction. Deleting `data/cache/` is safe
  when no requests are in flight.
- Resolved stream URLs and per-video PoTokens are held only in memory and are
  lost on restart.

## Operational limitations

See [Development](development.md#known-limitations-and-next-steps) for current
POC limitations: client-owned playback with one shared snapshot, best-effort
PoToken generation, iOS PWA background verification, ffmpeg transcode
completing before first byte, and expiring stream URLs refreshed on demand.
