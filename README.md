# Pear Audio Server (POC)

A standalone, audio-only YouTube Music streaming server. This is the proof of
concept for a **server-first architecture**: instead of running the Electron
desktop app on a machine and capturing its audio output, a plain Node.js
service resolves YouTube Music metadata and streams only audio bytes to a
browser (or any HTTP client) on another device.

The rest of the Pear Desktop repository is not required to run this package,
and this package does not import Electron or the desktop app's plugin system.

## Goal

- Run headlessly on a home server, VPS, or Raspberry Pi.
- Search YouTube Music, manage a server-owned queue, and play tracks on a
  phone/laptop browser with no video sent to the client.
- Keep the POC small and modular so we can iterate on streaming, auth, queue
  persistence, and a better client UI.

### Non-goals for this POC

- Multi-user accounts, libraries, or playlists.
- Multi-device synchronized playback (multiple clients share queue state, but
  each client plays independently).
- Gapless playback, crossfade, or transcoding quality presets.
- A native mobile app.
- Bypassing YouTube restrictions or public/rebroadcast use.

## Architecture

```text
Browser / HTTP client                     audio-server (Node.js)
─────────────────────                     ─────────────────────
 GET / (web UI)          ───────────▶   Hono HTTP server (src/http)
 GET /api/search         ───────────▶   youtube/search.ts
 POST /api/queue         ───────────▶   player/session.ts ──▶ data/state.json
 POST /api/player/*      ───────────▶   player/session.ts
 GET /api/events (SSE)   ◀───────────   session change events
 GET /api/stream/:id     ◀──────────▶   youtube/stream.ts
   Range requests                        ├─ youtubei.js getInfo + decipher URL
   audio-only bytes                      ├─ proxy audio-only stream (AAC/Opus)
                                         └─ ffmpeg fallback + disk cache
```

### Request flow

1. **YouTube client** (`src/youtube/client.ts`) creates a `youtubei.js`
   `Innertube` session, optionally using cookies from env/file. On startup it
   generates a BotGuard Web PoToken minter. A session token is bound to
   `visitorData` for InnerTube requests; a separate playback token is minted
   bound to each `videoId` before a stream URL is deciphered and cached for
   15 minutes. This per-video binding is required by googlevideo for full-track
   Range requests.
2. **Search** (`src/youtube/search.ts`) calls `yt.music.search(query, { type:
   'song' })` and normalizes results into track metadata. If a client queues
   only a `videoId`, `getTrackInfo` fills in metadata from `yt.music.getInfo`.
3. **Queue/session** (`src/player/session.ts`) is a single server-owned session
   with `queue`, `currentIndex`, and `isPlaying`. Mutations are persisted to
   `data/state.json` and broadcast to connected SSE clients. On restart the
   queue is restored, paused.
4. **Audio streaming** (`src/youtube/stream.ts`) resolves the best browser
   friendly audio-only format (AAC/MP4 preferred by default, then Opus/WebM).
   It proxies bytes from googlevideo to the client, translating client Range
   requests into bounded upstream Range requests (googlevideo rejects
   open-ended/oversized ranges with 403). If YouTube only returns combined
   video+audio formats, the stream is downloaded through `ffmpeg`, extracted
   to MP3, cached under `data/cache/`, and served with Range support. Only
   audio bytes ever reach the client.
5. **Web UI** (`src/web/`) is a small vanilla HTML/JS/CSS player served by the
   same process. It uses the REST API for search/queue/control and SSE for
   state updates. The browser `<audio>` element drives playback and reports
   play/pause/ended back to the server.

### Directory layout

```text
audio-server/
  scripts/probe.ts          live YouTube search/format/Range diagnostic
  src/
    index.ts                entry point, wiring, shutdown
    config.ts               env parsing + cookie loading (header or cookies.txt)
    errors.ts               AppError with HTTP status/code
    context.ts              shared AppContext type
    player/
      types.ts              Track / PlayerState types
      session.ts            queue state, JSON persistence, change events
    youtube/
      client.ts             Innertube runtime, YouTubeService, per-video tokens
      po-token.ts           BotGuard po-token minter + youtubei.js eval shim
      search.ts             search, track normalization, track info
      formats.ts            pure audio format selection logic
      stream.ts             resolve/proxy/ffmpeg fallback, Range, caching
    http/
      server.ts             Hono app, static web files, serve()
      routes.ts             REST + SSE + stream endpoints
      auth.ts               optional bearer/query token check
      range.ts              pure single-Range parser
      response.ts           JSON response helper
    web/                    index.html, app.js, style.css
    util/ffmpeg.ts          ffmpeg availability check
  tests/                    node:test unit tests (queue, auth, ranges, formats)
```

## Requirements

- Node.js **22+** (tested on Node 24).
- `ffmpeg` on the server **only if** YouTube does not return an audio-only
  format for some track. The fallback encoder uses `libmp3lame`. On Debian/
  Ubuntu, the standard `ffmpeg` package includes it.
- Optional: YouTube cookies for reliable personalized/authenticated streams.
- No Electron, display server, PulseAudio, or desktop environment required.

## Quick start

```bash
cd audio-server
npm install        # or pnpm install
cp .env.example .env
npm run dev        # or: npm start
```

Open `http://localhost:26539` on the server, or `http://<server-ip>:26539`
from another device on your network. If you set `AUTH_TOKEN`, open
`http://<server-ip>:26539/?token=YOUR_TOKEN` so the web client can authenticate
its API and stream requests.

For a production-style run after building:

```bash
npm run build
npm run start:prod
```

## Configuration

Copy `.env.example` to `.env` and adjust values. `.env` and `data/` are
gitignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy or keep on a trusted LAN/VPN. |
| `PORT` | `26539` | HTTP port. |
| `AUTH_TOKEN` | empty | Optional shared token. When set, `/api/*` requires `Authorization: Bearer <token>` or `?token=<token>` (used by the web UI/SSE/`<audio>`). |
| `DATA_DIR` | `./data` | Queue snapshot and transcoded cache directory. |
| `YT_COOKIE` | empty | Raw YouTube cookie header string. |
| `YT_COOKIE_FILE` | empty | Path to a cookie file: raw cookie-header text or Netscape `cookies.txt`. |
| `YT_PO_TOKEN` | empty | Optional pre-generated PoToken fallback. Generated BotGuard minter is used by default. |
| `YT_VISITOR_DATA` | empty | Optional visitor data override. |
| `YT_DISABLE_PO_TOKEN` | `false` | Skip BotGuard token generation (streaming may be rejected). |
| `PO_TOKEN_ATTEMPTS` | `8` | Max BotGuard challenge attempts (the minter callback is flaky). |
| `AUDIO_PREFERENCE` | `aac` | `aac` (MP4), `opus` (WebM), or `best`; falls back to the other audio-only format. |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg executable for the no-audio-only-format fallback. |
| `STREAM_CACHE_TTL_MS` | `120000` | How long resolved (expiring) stream URLs are reused. |

### Cookies

Cookies are optional for basic public search/streaming but reduce bot checks
and help with account-restricted tracks. To get a header value, open
`music.youtube.com` while logged in, open browser devtools → Network → any
request to `music.youtube.com`, and copy the `Cookie` request header into
`YT_COOKIE` (single line, no `Cookie:` prefix). Alternatively save a Netscape
`cookies.txt` export to a file and set `YT_COOKIE_FILE`. Treat cookies as
passwords: never commit them, and restrict file permissions on the server.

## API

All API responses are JSON except the stream and SSE endpoint. When
`AUTH_TOKEN` is set, pass `Authorization: Bearer <token>` or `?token=<token>`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server status, YouTube init state, cookie/PoToken flags, ffmpeg availability, current track. |
| `GET` | `/api/state` | Full player state: queue, current index/track, `isPlaying`. |
| `GET` | `/api/queue` | Alias of state payload. |
| `GET` | `/api/search?q=...` | Search YouTube Music songs; returns normalized tracks. |
| `POST` | `/api/queue` | Add `{ "track": Track }` or `{ "videoId": "..." }`; optional `playNext: true`. |
| `DELETE` | `/api/queue/:index` | Remove a queue entry. |
| `POST` | `/api/queue/move` | Move `{ "from": n, "to": m }`. |
| `POST` | `/api/queue/clear` | Clear the queue. |
| `POST` | `/api/player/play` | Set playing; optional JSON body `{ "index": n }` selects a track and plays it. |
| `POST` | `/api/player/pause` | Pause. |
| `POST` | `/api/player/next` | Advance to the next track and play. |
| `POST` | `/api/player/previous` | Go to the previous track and play. |
| `POST` | `/api/player/ended` | Called by the client when a track ends; advances the queue (stops at the end). |
| `GET` | `/api/events` | Server-Sent Events stream; sends `state` events on every change. |
| `GET` | `/api/stream/:videoId` | Audio-only stream; supports a single `Range: bytes=...` request. |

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
range requests, and `200` with the full length when no `Range` is supplied.
Seeking is handled by the browser's built-in range requests on the proxied or
cached audio file.

## Diagnostics and tests

Run the live probe to verify YouTube access, PoToken generation, format
selection, and a 1 KB upstream Range request:

```bash
npm run probe
# optional args: query videoId
npm run probe -- "artist song" dQw4w9WgXcQ
```

Run unit tests and type checking:

```bash
npm test
npm run typecheck
```

The tests cover queue operations/persistence, token auth middleware, HTTP
basics without YouTube, byte-range parsing, and audio format selection. They do
not require network access.

## Security notes

- This POC defaults to binding `0.0.0.0` and has no TLS. Use it only on a
  trusted LAN or VPN (for example Tailscale/WireGuard), or put a reverse proxy
  with HTTPS and authentication in front of it.
- Set `AUTH_TOKEN` whenever the server is reachable by others. The token is
  accepted in the query string for `<audio>` and `EventSource`; avoid logging
  URLs in a public reverse proxy if that matters to you.
- Cookie files and `data/` are sensitive; the state file contains queue
  metadata, and cache files contain downloaded audio.
- Use this for personal listening on top of normal YouTube Music access. Do
  not expose it as a public rebroadcast service.

## Known limitations / next steps

- **Single shared session.** Queue and playback transport state are owned by
  the server, but each browser client plays its own `<audio>` element. Adding
  synced multi-client playback would require server clock/leader logic and
  WebSocket command fan-out.
- **PoToken generation is best-effort.** BotGuard challenges can fail or
  change; retries and a static env token fallback are included, but YouTube
  may still reject requests from some IPs/regions. Cookies and a fresh token
  improve reliability.
- **No database.** Queue persistence is a single JSON file; search history,
  playlists, and accounts are future work.
- **ffmpeg fallback completes before first byte.** If a track has no
  audio-only format, the full track is downloaded/extracted to MP3 before
  serving. A progressive transcode/HLS path would reduce latency.
- **No stream URL long-term caching.** Resolved googlevideo URLs expire and
  are refreshed on demand; `403` responses trigger one refresh.
- **Possible next steps:** per-user queues, synced clients over WebSocket,
  library/playlist import, HLS/transcode quality controls, a richer web or
  mobile UI, and optional integration with Pear Desktop's API-server
  conventions.

## Relation to Pear Desktop

The parent repo is an Electron wrapper around YouTube Music with a plugin
system and an `api-server` plugin. This package is intentionally separate so
the server architecture can evolve independently. Useful prior art borrowed
from the desktop app: `youtubei.js` usage and BotGuard PoToken generation from
`src/plugins/downloader/main/index.ts`, and the `Platform.shim.eval` URL
deciphering shim pattern.
