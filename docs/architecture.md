# Architecture

YT Audio Server is a server-first replacement for running an Electron desktop
app and capturing its audio output. The server owns search, metadata and stream
resolution; the browser (or any HTTP client) owns its live queue and playback
state, persists a best-effort snapshot to the server for cold-start restore, and
plays audio-only bytes. The installed web client is a phone-installable PWA
that keeps playing while locked.

## Goals

- Run headlessly on a home server, VPS, or Raspberry Pi.
- Search YouTube Music, manage a queue, and play tracks on a phone/laptop
  browser (including a Home Screen PWA in the background) with no video sent
  to the client.
- Keep the code small and modular so streaming, auth, persistence and the UI can
  evolve independently.

## Non-goals for this version

- Multi-user accounts, libraries, or playlists.
- Multi-device synchronized playback. Each client owns its active queue; the
  server snapshot exists for cold-start restore and best-effort persistence,
  and clients play independently.
- Gapless playback, crossfade, or transcoding quality presets.
- A native mobile app.
- Bypassing YouTube restrictions or public/rebroadcast use.

## Request flow

```text
Browser / HTTP client                     audio-server (Node.js)
─────────────────────                     ─────────────────────
 GET / (web UI)          ───────────▶   Hono HTTP server (src/http)
 GET /api/search         ───────────▶   youtube/search.ts
 GET /api/albums|playlists|artists/:id ▶ youtube/collections.ts
 POST /api/queue/collection ─────────▶   youtube/collections.ts + session
 POST /api/state/sync    ───────────▶   player/session.ts ──▶ data/state.sqlite
 POST /api/queue/collection ────────▶   server-side queue API (compat)
 POST /api/collections/tracks ──────▶   resolve collection tracks only
 GET /api/events (SSE)   ◀───────────   session snapshot change events
 GET /api/stream/:id     ◀──────────▶   youtube/stream.ts
   Range requests                        ├─ youtubei.js getInfo + decipher URL
   audio-only bytes                      ├─ proxy audio-only stream (AAC/Opus)
                                         └─ ffmpeg fallback + disk cache
 GET /api/artwork?url=   ───────────▶   allowlisted same-origin image proxy
 GET /manifest.webmanifest, /sw.js, /icons/*  (installable PWA shell)
```

1. **YouTube client** (`src/youtube/client.ts`) creates a `youtubei.js`
   `Innertube` session, optionally using cookies from env/file. On startup it
   generates a BotGuard Web PoToken minter. A session token is bound to
   `visitorData`; a separate playback token is minted bound to each `videoId`
   before a stream URL is deciphered and cached for 15 minutes.
2. **Search and collections** (`src/youtube/search.ts`,
   `src/youtube/collections.ts`, `src/youtube/mapping.ts`): search songs (with
   a video fallback) or albums, playlists and artists through
   `yt.music.search`. Collection detail endpoints expand albums, playlists
   (with pagination) and artists (top songs plus album cards) into normalized
   tracks and summaries. If a client queues only a `videoId`,
   `getTrackInfo` fills in metadata from `yt.music.getInfo`.
3. **Queue/session snapshot** (`src/player/session.ts`) keeps the last
   persisted client-owned snapshot (`queue`, `currentIndex`, `isPlaying`,
   `currentTime`) in SQLite (`data/state.sqlite`). `POST /api/state/sync`
   replaces it idempotently and broadcasts changes to SSE clients; on restart
   and cold start the snapshot is restored paused. The older queue/player
   mutation routes remain available for API/other clients.
4. **Audio streaming** (`src/youtube/stream.ts`) resolves an audio-only format
   (AAC/MP4 preferred by default, then Opus/WebM) and proxies ranged bytes from
   googlevideo. If YouTube only returns combined video+audio formats, the stream
   is downloaded through `ffmpeg`, extracted to MP3, cached under `data/cache/`,
   and served with Range support. Only audio bytes reach the client.
5. **Web UI / PWA** (`src/web/`) is a small vanilla HTML/CSS/ES-module player
   served by the same process. Search/fetch calls use the REST API, the
   `player.js` module owns the live queue/playback engine with two
   `<audio>` elements (active loop guard + next-track preload), `player-core.js`
   holds pure queue/reconciliation logic, `media-session.js` wires Lock Screen
   metadata/controls, and the versioned service worker caches only the static
   shell. See [Web client](web-client.md) and [Phone PWA](pwa.md).

## Module map

```text
scripts/
  copy-web.mjs              copies src/web to dist/src/web during build
  probe.ts                  live YouTube search/format/Range diagnostic
src/
  index.ts                  entry point, wiring, startup, shutdown
  config.ts                 env parsing + cookie loading (header or cookies.txt)
  context.ts                shared AppContext type
  errors.ts                 AppError with HTTP status/code + errorMessage
  player/
    types.ts                Track / PlayerState / PlayerSnapshot types
    session.ts              snapshot store, idempotent sync, SQLite persistence
    prefetch.ts             bounded next-track server metadata preparation
  youtube/
    client.ts               Innertube runtime, YouTubeService, per-video tokens
    po-token.ts             BotGuard po-token minter + youtubei.js eval shim
    search.ts               typed search cache/continuations/info
    collections.ts          album/playlist/artist detail + queue expansion
    mapping.ts              pure Track/search-entity normalization helpers
    metadata.ts             per-runtime bounded metadata reuse cache
    formats.ts              pure audio format selection logic
    stream.ts               resolve/proxy/ffmpeg fallback, Range, timing/caches
  http/
    server.ts               Hono app, static/PWA files, versioned SW, serve()
    routes.ts               REST + SSE + stream + sync endpoints
    artwork.ts              allowlisted thumbnail proxy helper
    auth.ts                 optional bearer/query token check
    range.ts                pure single-Range parser
    response.ts             JSON response helper
  web/
    index.html              desktop + phone player shell and PWA metadata
    app.js                  search UI, SSE/health, persistence, mobile dock
    style.css               desktop layout + phone-first bottom dock/sheet
    player-core.js          pure queue/advance/reconciliation/error policy
    player.js               client-owned HTMLAudioElement engine + preload
    loop-guard.js           isolated iOS loop-and-advance wrap guard
    media-session.js        guarded Media Session / audioSession helpers
    manifest.webmanifest    installable app manifest
    sw.js                   versioned static service worker (never caches API)
    icons/                  192/512/maskable/apple-touch icons
  util/
    bounded-cache.ts        LRU+TTL cache used for bounded in-memory maps
    cache.ts                transcoded disk cache eviction
    ffmpeg.ts               ffmpeg availability check
tests/                      node:test correctness unit tests
perf/                       opt-in benchmark workloads, baseline snapshots and
                            compare/paired measurement scripts (outside CI)
```

The runtime dependencies are `hono` and `@hono/node-server` for HTTP,
`youtubei.js` for YouTube Music, `bgutils-js` and `happy-dom` for BotGuard
PoToken generation, and `zod` (used for request/stored-state validation in
`src/validation.ts`, `src/http/routes.ts` and `src/player/session.ts`).
Development tooling is `tsx`, `typescript` and `@types/node`.

## Process lifecycle

`src/index.ts` performs the following steps:

1. Load `.env` if present (`process.loadEnvFile`, errors ignored).
2. Parse configuration (`loadConfig`) and create `DATA_DIR/cache`.
3. Construct `SessionStore` (loads `DATA_DIR/state.sqlite`), `YouTubeService`,
   and `StreamService`, and assemble `AppContext`. The ffmpeg check is lazy and
   cached on first `/api/health` request.
4. Log a redacted configuration summary (`describeConfig`), and warn if the
   server is bound to a non-loopback address without `AUTH_TOKEN`.
5. Start YouTube initialization in the background (`youtube.warmUp()`) so the
   health endpoint is reachable immediately.
6. Start the Hono HTTP server.
7. On `SIGINT`/`SIGTERM`, close the server and exit; a 2-second timer forces
   exit if closing stalls.

`AppContext` (`src/context.ts`) carries `config`, `session`, `youtube`, `stream`
and `ffmpegAvailable` to the HTTP layer.

## Design constraints

- **Standalone package.** This repository does not depend on Electron or the
  desktop app's plugin system. Useful prior art was borrowed from desktop
  clients: `youtubei.js` usage and BotGuard PoToken generation from
  `src/plugins/downloader/main/index.ts`, and the `Platform.shim.eval` URL
  deciphering shim pattern.
- **Client-owned queue with a shared snapshot.** The installed client owns
  its active queue, playback state and current time; the server stores one
  best-effort snapshot for cold-start restore. A playing client ignores server
  snapshots that would replace its queue, stop, seek or start another track.
- **Audio-only output.** Video bytes are never sent to clients; combined
  formats are only used as input to the ffmpeg fallback.
- **SQLite state, disk transcode cache.** Queue persistence uses
  `DATA_DIR/state.sqlite` (migrating a legacy `state.json` once), and the
  stream cache is a bounded in-memory LRU/TTL map plus an on-disk MP3 cache
  for transcodes.
