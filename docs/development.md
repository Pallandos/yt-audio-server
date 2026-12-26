# Development

## Tooling and conventions

- ESM package (`"type": "module"`), TypeScript in strict mode, `NodeNext`
  module resolution. Local imports use `.js` extensions.
- `tsconfig.json` targets ES2022, includes `src`, `scripts`, and `tests`,
  compiles with `rootDir "."` to `dist/`, and enables source maps.
- Tests use the built-in `node:test` runner via `tsx --test`; they must stay
  network-free by mocking YouTube/stream dependencies.
- Keep the package standalone: do not import Electron or Pear Desktop code.
- Pure logic is kept in testable modules (`src/youtube/formats.ts`,
  `src/http/range.ts`). HTTP errors are raised as `AppError(status, message,
  code, { cause? })`; unhandled errors become 500 responses.
- Request and stored-snapshot validation uses `zod` schemas in
  `src/validation.ts`; routes parse bodies/params through them and return
  structured `AppError` codes.

## Checks and scripts

```bash
npm run typecheck   # tsc --noEmit
npm test            # tsx --test tests/*.test.ts
npm run build       # tsc + copy src/web to dist/src/web
```

Node.js 22+ is required.

Performance benchmarking is kept out of CI in the `perf/` directory:
`npm run perf:benchmark` measures workloads against real YouTube,
`npm run perf:baseline` saves a comparable baseline snapshot,
`npm run perf:compare` compares a later run with a baseline, and
`npm run perf:paired` compares a baseline checkout with the candidate in
alternating runs. These are measurement tools without pass/fail performance
thresholds. See [Performance](performance.md) and `perf/README.md`.

### Test suite

- `tests/queue.test.ts`, `tests/state.test.ts`: server snapshot queue
  add/next/move/previous/remove behavior, SQLite persistence/migration across
  reload with playback paused and saved position, schema v1→v2 column
  migration, clear, selection/playback transitions, next-at-end stopping,
  invalid select, legacy JSON migration and corrupt database/snapshot
  quarantine.
- `tests/http.test.ts`: authorization helper (bearer + query token), `/api/health`
  and `/api/state` with auth middleware and a mocked YouTube service.
- `tests/pwa.test.ts`, `tests/sw.test.ts`: manifest/service-worker/icon/
  client-module routes, cache headers, `/api/state/sync` idempotency/
  validation/persistence, artwork proxy host/type/size/redirect validation and
  simulated service-worker install/fetch/offline/update behavior.
- `tests/player-core.test.ts`, `tests/player-engine.test.ts`,
  `tests/loop-guard.test.ts`, `tests/media-session.test.ts`: pure client queue/
  advance/reconciliation logic, preloaded track-boundary swap, iOS loop guard
  vs manual seeks, Media Session controls/metadata, interruption/rejected play
  and stream retry/skip/stop behavior.
- `tests/web-queue-dom.test.ts`, `tests/search-web-dom.test.ts`,
  `tests/mobile-web-dom.test.ts`, `tests/web-persist-dom.test.ts`: happy-dom
  client tests (queue row reuse, search/collection detail UI, mobile dock/
  sheet/views/focus trap, seek, local queue edits and in-flight/failed
  keepalive persistence through the sync endpoint).
- `tests/stream-utils.test.ts`: audio format selection preferences and combined
  fallback, error when no audio exists, and `parseByteRange` for open, closed,
  suffix, clamping and invalid ranges.
- Other tests cover cache eviction, SQLite state migration/corruption,
  lifecycle shutdown, config/cookie/log redaction, stream range/refresh/
  transcode behavior and YouTube search/token/error mapping.
- Benchmark-related correctness tests in `tests/` cover stream timing logs,
  cache/search/prefetch bounds, queue DOM reuse, static asset caching and
  disconnect/resource cleanup. They remain part of the correctness suite;
  live performance benchmarking lives in `perf/` and is not part of CI.

### Live probe

`npm run probe` runs `scripts/probe.ts` to verify live YouTube access, PoToken
generation, format selection and a 1 KB upstream Range request:

```bash
npm run probe
# optional args: query videoId
npm run probe -- "artist song" dQw4w9WgXcQ
```

It prints the redacted config, initializes `YouTubeService`, searches, inspects
audio formats for the chosen video, resolves a stream, and tests
`fetch(sourceUrl, { Range: 'bytes=0-1023' })`. It exits non-zero if the upstream
response is not OK.

## Extending the code

- **New API endpoint**: add the route in `src/http/routes.ts` inside
  `registerApiRoutes` so it inherits the `/api/*` auth middleware; return
  `jsonResponse(...)`, throw `AppError` for expected failures, and update
  `docs/api.md`.
- **Queue behavior**: implement in `SessionStore`, emit via `#changed()`, and
  cover with `tests/queue.test.ts`.
- **Streaming behavior**: keep format choice in `formats.ts` pure; put fetch,
  Range and transcode logic in `stream.ts`; reuse `parseByteRange` from
  `range.ts`.
- **Web UI / PWA**: edit the static files/modules in `src/web/`; no bundler is
  required. The build copies the whole directory (including icons, manifest and
  service worker) to `dist/src/web` via `scripts/copy-web.mjs`. Update the
  precache list in `src/web/sw.js` if you add static shell files. Keep playback
  state in `player.js`/`player-core.js` and server persistence best-effort via
  `/api/state/sync`.
- **Config**: add parsing in `src/config.ts`, include it in `describeConfig`
  without exposing secrets, and document it in `docs/setup.md` and
  `.env.example`.

## Known limitations and next steps

- **Client-owned playback, shared snapshot.** Each browser/PWA owns its live
  queue and playback; the server stores one best-effort snapshot for cold-start
  restore (SQLite) and supports the legacy queue/player routes. Multi-device
  synchronized playback remains out of scope (it would need server clock/leader
  logic and command fan-out).
- **iOS PWA background behaviour needs real-device verification.** The loop-
  and-advance guard and Media Session wiring target WebKit/iOS behaviour and
  can regress with iOS updates; see [Phone PWA](pwa.md) for the manual iPhone
  checklist. Preloading on iOS may be capped by the OS. HTTPS is required for
  service worker/install features.
- **PoToken generation is best-effort.** BotGuard challenges can fail or
  change; retries and a static env token fallback are included, but YouTube may
  still reject requests from some IPs/regions. Cookies and a fresh token improve
  reliability.
- **No user library database.** Queue snapshot persistence uses SQLite
  (`state.sqlite`); search history, user playlists/accounts and multi-user
  libraries are future work.
- **ffmpeg fallback completes before first byte.** If a track has no
  audio-only format, the full track is downloaded and extracted to MP3 before
  serving. A progressive transcode/HLS path would reduce latency.
- **No stream URL long-term caching.** Resolved googlevideo URLs expire and are
  refreshed on demand; `403` responses trigger one refresh.
- **Possible next steps:** per-user queues, synced clients over WebSocket,
  library/playlist import, HLS/transcode quality controls, offline downloads,
  and optional integration with Pear Desktop's API-server conventions.
