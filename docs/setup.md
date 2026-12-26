# Setup

> **Docker is the recommended deployment method.** See
> [Docker deployment](docker.md) for the published image and Compose setup.
> The instructions below cover running from source for development or custom
> setups; most settings and cookie formats apply equally inside the container.

## Requirements (running from source)

- Node.js **22+** (tested on Node 24).
- `ffmpeg` on the server **only if** YouTube does not return an audio-only
  format for some track. The fallback encoder uses `libmp3lame`; the standard
  Debian/Ubuntu `ffmpeg` package includes it.
- Optional: YouTube cookies for reliable personalized/authenticated streams.
- No Electron, display server, PulseAudio, or desktop environment is required.

## Install and run

```bash
npm install
cp .env.example .env
npm run dev        # or: npm start
```

Open `http://localhost:26539` on the server, or `http://<server-ip>:26539` from
another device on your network. If you set `AUTH_TOKEN`, open
`http://<server-ip>:26539/?token=YOUR_TOKEN` so the web client can authenticate
its API and stream requests.

For Home Screen installation and background/locked-screen playback on an
iPhone, serve the app over **HTTPS with a trusted certificate** (a reverse
proxy or Tailscale) and follow [Phone PWA](pwa.md). Plain LAN HTTP works as a
web page but does not enable service-worker/installable PWA features. Playback
always requires the phone to reach the running server; there is no offline
music library.

For a production-style run after building:

```bash
npm run build
npm run start:prod
```

`npm run build` compiles TypeScript to `dist/` and runs `scripts/copy-web.mjs`,
which copies `src/web` to `dist/src/web` so the compiled server can serve the
UI. `npm run start:prod` runs `node dist/src/index.js`.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | `tsx watch src/index.ts` — development server with reload |
| `npm start` | `tsx src/index.ts` — run from source |
| `npm run build` | `tsc -p tsconfig.json` plus web asset copy |
| `npm run start:prod` | Run compiled `dist/src/index.js` |
| `npm run typecheck` | TypeScript check with `--noEmit` |
| `npm test` | Run unit tests (`tsx --test tests/*.test.ts`) |
| `npm run probe` | Live search/format/Range diagnostic (see [Development](development.md)) |
| `npm run perf:benchmark` | Opt-in real-YouTube benchmark workload with process/disk sampling (not CI) |
| `npm run perf:baseline` | Run the full benchmark suite and save a baseline snapshot in `perf/baselines/` |
| `npm run perf:compare` | Compare a later benchmark run with a saved baseline |
| `npm run perf:paired` | Alternating paired baseline vs candidate checkout benchmark |

## Configuration

`.env` is optional and loaded with `process.loadEnvFile()`. Copy
`.env.example` to `.env` and adjust values. `.env` and `data/` are gitignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy or keep on a trusted LAN/VPN. |
| `PORT` | `26539` | HTTP port (valid range 1–65535). |
| `AUTH_TOKEN` | empty | Optional shared token. When set, `/api/*` requires `Authorization: Bearer <token>` or `?token=<token>` (used by the web UI, SSE and `<audio>`). |
| `DATA_DIR` | `./data` | Queue snapshot and transcoded cache directory, resolved relative to the working directory. |
| `YT_COOKIE` | empty | Raw YouTube cookie header string. |
| `YT_COOKIE_FILE` | empty | Path to a cookie file: raw cookie-header text or Netscape `cookies.txt` (resolved relative to the working directory). |
| `YT_PO_TOKEN` | empty | Optional pre-generated PoToken fallback. Generated BotGuard minter is used by default. |
| `YT_VISITOR_DATA` | empty | Optional visitor data override. |
| `YT_DISABLE_PO_TOKEN` | `false` | Skip BotGuard token generation (streaming may be rejected). Accepts `1`, `true`, `yes`, `on`. |
| `PO_TOKEN_ATTEMPTS` | `8` | Max BotGuard challenge attempts (valid range 1–30). |
| `AUDIO_PREFERENCE` | `aac` | `aac` (MP4), `opus` (WebM), or `best`; falls back to the other audio-only format. `webm` maps to `opus`, `any` maps to `best`. |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg executable for the no-audio-only-format fallback. |
| `STREAM_CACHE_TTL_MS` | `120000` | How long resolved (expiring) stream URLs are reused (0–3,600,000 ms). |
| `STREAM_CACHE_MAX_ENTRIES` | `500` | Maximum resolved stream URL entries kept in the bounded LRU cache (1–100,000). |
| `SEARCH_CACHE_TTL_MS` | `60000` | Short cache lifetime for repeated identical search queries and shared in-flight requests (0–3,600,000 ms). |

Out-of-range or non-numeric values for numeric variables fall back to the
default. The `DATA_DIR` layout is:

```text
data/
  state.sqlite              SQLite snapshot (queue, currentIndex, currentTime,
                            isPlaying; schema v2; legacy state.json migrated once)
  cache/<videoId>.mp3       transcoded audio cache for ffmpeg fallback tracks
```

## Cookies

Cookies are optional for basic public search/streaming but reduce bot checks
and help with account-restricted tracks.

- `YT_COOKIE`: copy the `Cookie` request header from a logged-in
  `music.youtube.com` request in browser devtools (Network tab), as a single
  line without the `Cookie:` prefix.
- `YT_COOKIE_FILE`: path to a file. Both raw cookie-header text and Netscape
  `cookies.txt` exports are accepted. Multiple raw lines are joined with `; `.
  Netscape rows are matched by domain containing `youtube.com` or `google.com`.
  Blank lines and lines starting with `#` are ignored.

Treat cookies as passwords: never commit them, and restrict file permissions on
the server.

For network exposure, reverse proxy and security guidance, see
[Operations](operations.md).
