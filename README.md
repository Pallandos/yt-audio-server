# YT Audio Server

A standalone, audio-only YouTube Music streaming server. Instead of running
the Electron desktop app on a machine and capturing its audio output, a plain
Node.js service resolves YouTube Music metadata and streams only audio bytes to
a browser (or any HTTP client) on another device.

The rest of the Pear Desktop repository is not required to run this package,
and this package does not import Electron or the desktop app's plugin system.

## Goal

- Run headlessly on a home server, VPS, or Raspberry Pi, including in Docker.
- Search YouTube Music, manage a durable server-owned queue, and play tracks on
  a phone/laptop browser with no video sent to the client.
- Keep the server small and modular: validated config/API, structured logs,
  resilient streaming with byte ranges and transcode caching, and a usable
  vanilla web client.

### Non-goals for this package

- Multi-user accounts, libraries, or playlists.
- Multi-device synchronized playback (multiple clients share queue state, but
  each client plays independently).
- Gapless playback, crossfade, or transcoding quality presets.
- A native mobile app.
- Bypassing YouTube restrictions or public/rebroadcast use.

## Architecture

```text
Browser / HTTP client                     yt-audio-server (Node.js)
─────────────────────                     ─────────────────────
 GET / (web UI)          ───────────▶   Hono HTTP server (src/http)
 GET /api/search         ───────────▶   youtube/search.ts
 POST /api/queue         ───────────▶   player/session.ts ──▶ SQLite (data/state.sqlite)
 POST /api/player/*      ───────────▶   player/session.ts
 GET /api/events (SSE)   ◀───────────   session change events
 GET/HEAD /api/stream/:id ◀──────────▶  youtube/stream.ts
   Range requests                        ├─ youtubei.js getInfo + decipher URL
   audio-only bytes                      ├─ proxy audio-only stream (AAC/Opus)
                                         ├─ progressive ffmpeg fallback + cache
                                         └─ bounded cache eviction (data/cache)
```

### Request flow

1. **YouTube client** (`src/youtube/client.ts`) creates a `youtubei.js`
   `Innertube` session, optionally using cookies from env/file (raw header or
   Netscape `cookies.txt`, skipping expired entries and handling
   `#HttpOnly_`). Initialization retries with configurable backoff and reports
   state through `/api/health`. On startup it generates a BotGuard Web PoToken
   minter (`src/youtube/po-token.ts`). The happy-dom window used by BotGuard is
   installed around the minter lifecycle, managed across refreshes, and
   restored on shutdown/failure. A session token is bound to `visitorData` for
   InnerTube requests; a separate playback token is minted bound to each
   `videoId`, cached for 15 minutes with a 500-entry cap, deduplicated while
   minting in flight, and refreshed once if minting fails. Per-request player
   tokens are applied to a scoped clone so overlapping stream resolutions never
   mutate a shared `yt.session.player`.
2. **Search** (`src/youtube/search.ts`) calls `yt.music.search(query, { type:
   'song' })` with a videos fallback and normalizes results into track
   metadata. `searchTracksPage` also stores opaque continuation handles for
   "Load more" pagination. If a client queues only a `videoId`, `getTrackInfo`
   fills in metadata from `yt.music.getInfo`.
3. **Queue/session** (`src/player/session.ts`) is a single server-owned session
   with `queue`, `currentIndex`, and `isPlaying`. Mutations are persisted
   atomically in SQLite (`data/state.sqlite`, schema version stored in `meta`)
   and broadcast to connected SSE clients. Legacy `data/state.json` snapshots
   are migrated once. On restart the queue is restored, paused. Corrupt
   databases are quarantined (`*.corrupt-*`) and recreated, and SQLite WAL is
   enabled for durability.
4. **Audio streaming** (`src/youtube/stream.ts`) resolves the best browser
   friendly audio-only format (AAC/MP4 preferred by default, then Opus/WebM)
   and proxies bytes from googlevideo to the client, translating client Range
   requests (closed, open-ended, suffix) into bounded upstream Range requests
   (googlevideo rejects open-ended/oversized ranges with 403). `GET` and `HEAD`
   are supported, 416 responses include `Content-Range`, unknown lengths are
   probed from `Content-Range`, client aborts propagate to the upstream fetch,
   and upstream header timeouts are bounded. Resolved URL lookups are
   deduplicated, expire on `STREAM_CACHE_TTL_MS`, and refresh once on
   `401/403/404/410`. If YouTube only returns combined video+audio formats, the
   stream is transcoded to MP3 progressively through ffmpeg (`pipe:0` ->
   `pipe:1`) so first byte is fast while the output is written to the cache;
   if progressive mode is unsupported, the server falls back to downloading
   and transcoding the file. Cached files are evicted by size/age limits. Only
   audio bytes ever reach the client.
5. **Web UI** (`src/web/`) is a small vanilla HTML/JS/CSS player served by the
   same process. It uses the REST API for search/queue/control, SSE for state
   updates with polling fallback and reconnect backoff when the connection
   breaks, and auth/offline guidance, seek/loading/error states, queue
   reordering, search pagination, and a responsive mobile layout. The browser
   `<audio>` element drives playback and reports play/pause/ended back to the
   server.

### Directory layout

```text
yt-audio-server/
  Dockerfile, compose.yaml, .dockerignore
  scripts/
    probe.ts                live YouTube search/format/Range/stream diagnostic
    healthcheck.mjs         container healthcheck for /api/health
    copy-web.mjs            copies src/web into dist/src/web (matches resolveWebDir)
  src/
    index.ts                entry point, startup checks, wiring, graceful shutdown
    config.ts               zod env parsing + cookie loading/validation
    validation.ts           shared zod schemas (tracks, request bodies, params)
    errors.ts               AppError with HTTP status/code
    context.ts              shared AppContext type
    lifecycle.ts            shutdown disposers (SSE clients, jobs)
    player/
      types.ts              Track / PlayerState types
      session.ts            queue state, SQLite persistence + migration, events
    youtube/
      client.ts             Innertube runtime, init retry/status, per-video tokens
      po-token.ts           BotGuard minter + managed happy-dom globals + shim
      errors.ts             playability/upstream failure classification
      search.ts             search, pagination, normalization, track info
      formats.ts            pure audio format selection logic
      stream.ts             resolve/proxy/progressive transcode, Range/cache
    http/
      server.ts             Hono app, request logging, static web files, serve()
      routes.ts             REST + SSE + stream endpoints (GET/HEAD)
      auth.ts               optional bearer/query token check
      range.ts              pure single-Range parser/syntax checks
      response.ts           JSON response helper
    web/                    index.html, app.js, style.css
    util/
      ffmpeg.ts             ffmpeg availability check
      logger.ts             structured JSON logger + redaction
      cache.ts              cache eviction planner/pruner
  tests/                    node:test unit + local-upstream integration tests
```

## Requirements

- Node.js **22+** (tested on Node 24; state storage uses the built-in
  `node:sqlite` module).
- `ffmpeg` on the server **only if** YouTube does not return an audio-only
  format for some track. The fallback encoder uses `libmp3lame`. On Debian/
  Ubuntu, the standard `ffmpeg` package includes it; the Docker image includes
  it.
- Optional: YouTube cookies for reliable personalized/authenticated streams.
- No Electron, display server, PulseAudio, or desktop environment required.

## Quick start

```bash
cd yt-audio-server
npm install        # or pnpm install
cp .env.example .env
npm run dev        # or: npm start
```

Open `http://localhost:26539` on the server, or `http://<server-ip>:26539`
from another device on your network. If you set `AUTH_TOKEN`, open
`http://<server-ip>:26539/?token=YOUR_TOKEN` so the web client can authenticate
its API and stream requests. The token is stored in `localStorage` and removed
from the address bar.

For a production-style run after building:

```bash
npm run build
npm run start:prod
```

## Docker deployment

```bash
cp .env.example .env
# Set AUTH_TOKEN (and optionally YT_COOKIE / YT_COOKIE_FILE) in .env
docker compose up -d --build
docker compose logs -f yt-audio
```

- The image installs `ffmpeg`, builds the TypeScript/web assets, and runs as a
  non-root user (`yt-audio`, UID 10001).
- State and cache live in the named `yt-audio-data` volume mounted at `/data`.
- The compose file binds to `127.0.0.1:26539` by default. Set
  `BIND_ADDR=0.0.0.0` only on a trusted LAN/VPN, or put a TLS reverse proxy in
  front.
- The container healthcheck calls `/api/health` (sending `Authorization` when
  `AUTH_TOKEN` is set), so healthchecks work with auth enabled.
- To use a cookie file inside the container, mount it read-only (for example
  `./cookies.txt:/run/secrets/cookies.txt:ro`) and set
  `YT_COOKIE_FILE=/run/secrets/cookies.txt` in `.env`. `.dockerignore` excludes
  `cookies.txt`, `cookies.*`, and `*.cookies` from the build context so cookie
  files are not copied into image layers.

### Reverse proxy / TLS

Put Caddy, nginx, or another TLS-terminating proxy in front of the server when
it is reachable beyond localhost. Example Caddyfile:

```caddy
audio.example.com {
  reverse_proxy 127.0.0.1:26539
}
```

nginx needs disabled proxy buffering and long read timeouts for SSE and
streaming:

```nginx
location / {
  proxy_pass http://127.0.0.1:26539;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

Prefer `Authorization: Bearer` or proxy-level auth where possible; the query
`?token=` fallback is accepted for `<audio>` and `EventSource`. Avoid logging
query strings in public proxies if that matters to you.

### Backup and data

The data volume contains `state.sqlite` (plus WAL sidecar files) and
`cache/*.mp3`. Back up the SQLite database with the server stopped or via
SQLite's online backup, for example:

```bash
docker compose stop yt-audio
docker run --rm -v yt-audio-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/yt-audio-data-$(date +%F).tar.gz -C /data .
docker compose start yt-audio
```

`cache/` is disposable: it can be deleted at any time and will be regenerated
on demand by ffmpeg. Cache eviction keeps it under `CACHE_MAX_BYTES` and
`CACHE_MAX_AGE_MS`.

## Configuration

Copy `.env.example` to `.env` and adjust values. `.env`, `data/`, and cookie
files are sensitive and should not be committed.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy or keep on a trusted LAN/VPN. |
| `PORT` | `26539` | HTTP port. |
| `AUTH_TOKEN` | empty | Optional shared token. When set, `/api/*` requires `Authorization: Bearer <token>` or `?token=<token>` (used by the web UI/SSE/`<audio>`). |
| `DATA_DIR` | `./data` | Directory for `state.sqlite` and the transcoded cache. |
| `YT_COOKIE` | empty | Raw YouTube cookie header string. |
| `YT_COOKIE_FILE` | empty | Path to a cookie file: raw cookie-header text or Netscape `cookies.txt`. |
| `YT_PO_TOKEN` | empty | Optional pre-generated PoToken fallback. Generated BotGuard minter is used by default. |
| `YT_VISITOR_DATA` | empty | Optional visitor data override. |
| `YT_DISABLE_PO_TOKEN` | `false` | Skip BotGuard token generation (streaming may be rejected). |
| `PO_TOKEN_ATTEMPTS` | `8` | Max BotGuard challenge attempts (the minter callback is flaky). |
| `YT_INIT_ATTEMPTS` | `3` | YouTube client initialization attempts. |
| `YT_INIT_BACKOFF_MS` | `1000` | Base backoff between initialization attempts. |
| `AUDIO_PREFERENCE` | `aac` | `aac` (MP4), `opus` (WebM), or `best`; falls back to the other audio-only format. |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg executable for the no-audio-only-format fallback. |
| `STREAM_CACHE_TTL_MS` | `120000` | How long resolved (expiring) stream URLs are reused. |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Timeout waiting for upstream audio response headers. |
| `CACHE_MAX_BYTES` | `536870912` | Max size of `data/cache`; oldest MP3s are evicted first (512 MiB). |
| `CACHE_MAX_AGE_MS` | `604800000` | Max age of cached MP3s (7 days); `0` disables age eviction. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent`. Logs are structured JSON on stderr with tokens/cookies/query secrets redacted. |

Out-of-range or malformed numeric/boolean env values safely fall back to their
defaults.

### Cookies

Cookies are optional for basic public search/streaming but reduce bot checks
and help with account-restricted tracks. To get a header value, open
`music.youtube.com` while logged in, open browser devtools → Network → any
request to `music.youtube.com`, and copy the `Cookie` request header into
`YT_COOKIE` (single line, no `Cookie:` prefix). Alternatively save a Netscape
`cookies.txt` export to a file and set `YT_COOKIE_FILE`. Expired Netscape
cookies are skipped automatically. Treat cookies as passwords: never commit
them, and restrict file permissions on the server (`chmod 600`). If YouTube
reports a bot check or authentication failure, refresh the cookies.

## API

All API responses are JSON except the stream and SSE endpoint. When
`AUTH_TOKEN` is set, pass `Authorization: Bearer <token>` or `?token=<token>`.
Errors use a stable envelope: `{ "error": { "code": "...", "message": "..." } }`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server status, version, uptime, readiness checks, YouTube init state, cookie/PoToken flags, ffmpeg availability, current track. |
| `GET` | `/api/state` | Full player state: queue, current index/track, `isPlaying`, `updatedAt`. |
| `GET` | `/api/queue` | Alias of state payload. |
| `GET` | `/api/search?q=...` | Search YouTube Music songs; returns `{ results, continuation }`. Optional `limit` (1–50) and `continuation` for pagination. |
| `POST` | `/api/queue` | Add `{ "track": Track }` or `{ "videoId": "..." }`; optional `playNext: true` inserts after the current track. |
| `DELETE` | `/api/queue/:index` | Remove a queue entry. |
| `POST` | `/api/queue/move` | Move `{ "from": n, "to": m }`; keeps the current track selected. |
| `POST` | `/api/queue/clear` | Clear the queue. |
| `POST` | `/api/player/play` | Set playing; optional JSON body `{ "index": n }` selects a track and plays it. |
| `POST` | `/api/player/pause` | Pause. |
| `POST` | `/api/player/next` | Advance to the next track and play (stops at the end). |
| `POST` | `/api/player/previous` | Go to the previous track and play. |
| `POST` | `/api/player/ended` | Called by the client when a track ends; advances the queue (stops at the end). |
| `GET` | `/api/events` | Server-Sent Events stream; sends `state` events on every change and periodic pings. |
| `GET`/`HEAD` | `/api/stream/:videoId` | Audio-only stream; supports a single `Range: bytes=...` request (closed, open-ended, suffix). |

Example:

```bash
curl -H "Authorization: Bearer $AUTH_TOKEN" \
  "http://localhost:26539/api/search?q=daft%20punk%20veridis%20quo"

curl -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"videoId":"qe8Q7mjxjig"}' \
  http://localhost:26539/api/queue

curl -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Range: bytes=0-2047" \
  -o /tmp/chunk.m4a \
  "http://localhost:26539/api/stream/qe8Q7mjxjig"
```

The stream endpoint returns `206 Partial Content` with `Content-Range` for
satisfiable range requests, `200` with the full length when no `Range` is
supplied, and `416` with `Content-Range: bytes */<size>` for malformed or
unsatisfiable ranges. `HEAD` returns the same headers without a body. Seeking
is handled by the browser's built-in range requests on the proxied or cached
audio file.

## Diagnostics and tests

Run the live probe to verify YouTube access, cookies, PoToken generation,
playback token minting, format selection, a 1 KB upstream Range request, and
the server's own HEAD/partial stream proxy:

```bash
npm run probe
# optional args: query videoId
npm run probe -- "artist song" dQw4w9WgXcQ
```

Run type checking, network-free tests, and a build check:

```bash
npm run typecheck
npm test
npm run build
# or all three:
npm run check
```

The test suite covers config/env parsing, cookie parsing, log redaction, track
and request validation, auth middleware, queue/SQLite persistence and legacy
migration/corrupt recovery, search normalization/pagination, playability and
decipher failure modes, auth/range/format utilities, cache eviction, and
integration tests against a local fake upstream HTTP server for proxy Range,
HEAD/416, unknown lengths, refresh-on-403, abort propagation, timeouts,
progressive transcode and fallback. They do not require network access.

## Security notes

- This server defaults to binding `0.0.0.0` and has no built-in TLS. Use it
  only on a trusted LAN or VPN (for example Tailscale/WireGuard), or put a
  reverse proxy with HTTPS and authentication in front of it.
- Set `AUTH_TOKEN` whenever the server is reachable by others. The token is
  accepted in the query string for `<audio>` and `EventSource`; avoid logging
  URLs in a public reverse proxy if that matters to you. Prefer the
  `Authorization` header where possible and keep proxies from caching API/SSE
  responses.
- Cookie files and `data/` are sensitive; the SQLite database contains queue
  metadata and cache files contain downloaded audio. Restrict file permissions
  and back up only to trusted locations.
- Logs are structured JSON and redact cookie/token/query-secret fields; do not
  enable debug logging of an untrusted reverse proxy that records full URLs.
- Use this for personal listening on top of normal YouTube Music access. Do
  not expose it as a public rebroadcast service.

## Known limitations / next steps

- **Single shared session.** Queue and playback transport state are owned by
  the server, but each browser client plays its own `<audio>` element. Adding
  synced multi-client playback would require server clock/leader logic and
  WebSocket command fan-out.
- **PoToken generation is best-effort.** BotGuard challenges can fail or
  change; retries, minter refresh and a static env token fallback are included,
  but YouTube may still reject requests from some IPs/regions. Cookies and a
  fresh token improve reliability.
- **Progressive transcode is stdin-based.** Combined MP4 inputs that require
  random access may not work when piped to ffmpeg; those requests fall back to
  downloading the whole track before extracting MP3, which delays first byte.
  A full HLS/segment path would be the next improvement.
- **Single-node state.** SQLite is durable and safe for concurrent requests in
  one process; there is no multi-instance synchronization.
- **Possible next steps:** per-user queues/auth, synced clients over WebSocket,
  library/playlist import, HLS/transcode quality controls, optional metrics
  endpoint, and optional integration with Pear Desktop's API-server
  conventions.

## Relation to Pear Desktop

The parent repo is an Electron wrapper around YouTube Music with a plugin
system and an `api-server` plugin. This package is intentionally separate so
the server architecture can evolve independently. Useful prior art borrowed
from the desktop app: `youtubei.js` usage and BotGuard PoToken generation from
`src/plugins/downloader/main/index.ts`, and the `Platform.shim.eval` URL
deciphering shim pattern.
