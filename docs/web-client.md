# Web client

The built-in client is a small vanilla HTML/CSS/ES-module app in `src/web/`,
with no bundler or build step. It is served by the same Hono process as the API:

- `/` → `index.html` (references versioned `/app.js` and `/style.css`)
- `/app.js`, `/player.js`, `/player-core.js`, `/loop-guard.js`,
  `/media-session.js`
- `/manifest.webmanifest`, `/sw.js`, `/icons/*.png`
- `/favicon.ico` → 204

`resolveWebDir()` in `src/http/server.ts` checks `../web` then `../../src/web`
relative to the running module, so it finds `dist/src/web` after a build (the
web directory is copied by `scripts/copy-web.mjs`) and `src/web` when running
from source with `tsx`. All static assets except content-hashed `/app.js` and
`/style.css` requests use `Cache-Control: no-cache` with ETag revalidation.
`/sw.js` is generated at runtime with a cache version hash derived from all web
assets, so a deploy changes the worker script and triggers the normal service
worker update check.

## Files

- `src/web/index.html`: installable PWA metadata (manifest, 180px Apple touch
  icon, standalone/iOS meta, `viewport-fit=cover`), desktop layout cards
  (player, search, queue), hidden `<audio id="audio">` and
  `<audio id="nextAudio">` elements, plus the phone bottom dock (mini player,
  progress bar, Search/Queue tabs), player-sheet close button and backdrop.
- `src/web/app.js`: auth/banner/API wrapper, search/collection UI, queue and
  now-playing rendering, player wiring, persistence queue, SSE/health polling,
  mobile dock/sheet navigation, and service-worker registration.
- `src/web/player-core.js`: pure client state/queue helpers — add/remove/move/
  select/next/previous/clear, time clamping, server snapshot conversion,
  reconciliation and stream-error policy. No DOM/network imports so it can be
  tested directly with `node:test`.
- `src/web/player.js`: client-owned playback engine. Owns the active and
  standby `HTMLAudioElement` pair, queue commands, track-boundary transition,
  next-track preload, Media Session events, stream retries and foreground
  reconciliation.
- `src/web/loop-guard.js`: isolated iOS loop-and-advance guard.
- `src/web/media-session.js`: guarded Media Session/`navigator.audioSession`
  and absolute artwork helpers.
- `src/web/sw.js`: versioned service worker for the static shell only.
- `src/web/style.css`: dark theme via `:root` custom properties (`--bg`,
  `--panel`, `--panel-2`, `--border`, `--text`, `--muted`, `--accent`,
  `--danger`, `--warning`, `--radius`), desktop grid, and the phone-first
  bottom dock/sheet layout at ≤ 820px.

## Authentication

On load, `app.js` reads `?token=` from the page URL, stores it in
`localStorage` under `yt-audio-token`, and removes it from the address bar. API
calls send both `Authorization: Bearer` and a `?token=` query parameter where
needed. `withToken(url)` is used for API requests, `/api/state/sync`, the SSE
URL, the same-origin `/api/artwork` URL, and both the active and preloaded
`/api/stream/:videoId` media URLs. Stream/preload URL construction goes through
the same engine `streamUrl` callback so playback and preload cannot drift.
Tokens are never logged by the client; server request logs redact query tokens.
The service worker never intercepts `/api/*` or Range requests, so tokens and
audio bytes are not placed in the static cache.

## Client-owned playback engine

The browser is the single source of truth for the live queue, current index,
play/play state and current time. `player.js` holds the state produced by
`player-core.js` and emits callbacks to `app.js`:

- `onStateChange(state, meta)` → re-render now-playing, mini player and keyed
  queue rows immediately.
- `onTimeUpdate(state, info)` → update the time labels, custom seek bar and mini
  progress fill.
- `onStatus(status)` / `onHint(text)` → status pill, Retry button and hint
  messages.
- `onPersist(snapshot, revision)` → best-effort `POST /api/state/sync`.

All queue/transport commands mutate local state synchronously first: add,
play/add collection, select, play/pause/toggle, next/previous, remove, move,
clear, seek and retry. No command waits for a POST response or an SSE echo.
Every transition calls `onPersist`; while playing, `timeupdate` also persists
the position every ~5 seconds (an elapsed-time interval, no background timer).
`app.js` debounces the latest snapshot (200ms) and serializes sync requests
through `api()`. On hidden visibility/`pagehide` it captures the current
position immediately and sends a `keepalive` request when the body fits browser
limits. If a sync is already in flight, that older request is aborted and the
fresh keepalive snapshot is sent immediately (generation-guarded so a late
response from the superseded request is ignored), rather than being deferred to
a retry timer that will not run on unload. Failed syncs keep the latest
snapshot and retry with exponential backoff (up to 15s) while the app is alive.
Foreground/`pageshow`/online flushes only retry an already-pending local change
and do not mark clean state dirty. The server snapshot remains best-effort
persistence for cold-start restore, not the live playback authority.

### Audio elements and track boundary

Both audio elements are configured with `loop = true`, `playsinline`, and are
hidden from the native controls (the app renders custom seek/transport UI):

- The **active** element plays the current track. While it plays, the
  **standby** element prepares the next queued track: early preparation sets
  the same stream URL with `preload="metadata"`; within 15 seconds of the end
  it raises `preload` to `auto` and calls `load()` so the start of the next
  track is buffered without downloading every future track.
- At a natural track end the active element wraps because of `loop=true`.
  `loop-guard.js` detects the end→start wrap: any non-manual backwards time
  jump beyond the start window, including throttled late `timeupdate` delivery
  or a delayed pre-wrap sample. Manual seeks are marked via `markManualSeek()`
  and `noteSeek()`; a seek to 0 from near the end is never mistaken for a wrap,
  while a seek into the final moments that wraps before the next `timeupdate`
  is still advanced.
- In that same wrap/timeupdate event, `player.js` pauses the old element,
  swaps in the standby element (which already has the next stream URL and
  buffer), resets the guard, updates state locally, starts playback on the
  prepared element synchronously, persists the snapshot, and prepares the
  following track on the old element. If no prepared element exists it falls
  back to setting the next source and playing. At the last queued track the
  loop wrap is stopped, time is reset to 0 and the track stays selected paused.
- If preload is unavailable on a platform, playback still advances; the next
  source is loaded in the standard way. iOS may limit how much of the standby
  stream it buffers; see [Phone PWA](pwa.md#known-ios-pwa-limits).

### Server snapshot reconciliation

`player-core.js` implements:

- `stateFromServer(serverState)` sanitizes the queue/index/time and always
  returns `isPlaying: false`.
- `reconcileServerState(local, server, { dirty, lastServerUpdatedAt })` ignores
  snapshots while `local.isPlaying` (`reason: 'playing'`), while local edits
  are not yet acknowledged (`dirty`, reason `'dirty'`), or when the server
  `updatedAt` is not newer than the last acknowledged snapshot and the state
  differs (`reason: 'stale'`), preventing a delayed poll from reverting a sync
  even for equal-millisecond timestamps. Otherwise it adopts the server
  snapshot as paused unless the state is unchanged. A snapshot claiming
  `isPlaying: true` never starts playback on an idle/cold client.
- On startup `refreshState()` fetches `/api/state`; the engine adopts it paused
  at the saved queue position/currentTime. SSE `state` events and polling call
  the same `applyServerSnapshot()` path, so a playing client cannot be stopped,
  seeked or replaced by server state. When a client pauses, its local edits are
  persisted; once acknowledged, idle snapshots from SSE/another client may be
  adopted paused.
- `acknowledgePersist(revision, serverState)` clears `dirty` only if the
  acknowledgment covers the latest local revision and advances
  `lastServerUpdatedAt` monotonically (never backwards) for the stale-snapshot
  guard.

## Media Session and interruptions

- `media-session.js` sets `navigator.audioSession.type = 'playback'` when
  Safari exposes it (guarded), registers metadata (title, joined artists,
  album, absolute same-origin `/api/artwork` URL with `sizes: '512x512'`) and
  position state, and wires handlers for `play`, `pause`, `previoustrack`,
  `nexttrack` and `seekto`. On every `playing` event the handlers are
  registered again and `seekbackward`/`seekforward` are cleared to `null` so
  iOS shows previous/next instead of 10-second skip controls.
- Lock-screen actions call the same local `play/pause/next/previous/seek`
  methods as the on-screen controls; timers, SSE and API requests are not
  required to keep the current track playing.
- Audio events are authoritative: an external `pause` (call, Siri, route
  change, Control Center) updates local state to paused, clears preload and
  persists; nothing auto-resumes. A rejected `play()` updates the state back
  to paused and shows a hint/status.
- On stream `error`, `decideStreamErrorAction` retries the active track with a
  `?retry=N` URL and position restore (up to 2 retries), then skips to the
  next queued track while playing, or stops with an error status, visible hint
  and Retry button when there is no next track. Playback success resets the
  failure counter.
- On `visibilitychange` (visible), `pageshow` and `online`, `app.js` runs
  `reconcileAfterForeground()`: it calls `player.reconcileFromAudio()` (which
  notices if audio was paused/playing in the background without
  auto-resuming), re-renders, refreshes health/state (engine ignores snapshot
  while playing), reconnects SSE if needed, and retries any pending persistence
  without marking clean state dirty. Hidden pages and `pagehide` capture and
  flush the latest snapshot with `keepalive` and do not run playback logic.

## Android/desktop and phone UI

Desktop widths keep the original two-column layout: full-width player card on
top, Search and Queue cards below with the existing element ids and keyed queue
rendering (rows and thumbnails are reused across updates; no DOM rebuild).

At ≤ 820px the client becomes an installable phone shell:

- A fixed bottom dock shows a persistent mini now-playing area (artwork, title,
  artists, play/pause target and progress bar). Tapping the mini-player or
  progress bar opens a full-screen player sheet (`body.player-open`) with
  large artwork, seek bar + times, Previous/Play/Next, Clear queue, status/hint
  and Retry. Escape/Close/backdrop close it and focus returns to the mini
  player; Tab focus is trapped inside the open sheet. Resizing to desktop closes
  the sheet.
- The dock has Search and Queue tabs (`body[data-mobile-view]`), with a queue
  count badge. Only the active card is visible.
- Controls and inputs use 44px+ touch targets (queue actions wrap beneath the
  track metadata so titles stay readable), `font-size: 16px` on mobile inputs
  to avoid iOS focus zoom, safe-area insets on the topbar, banner, dock and
  sheet, and bottom padding so content is never clipped under the dock. The
  sheet scrolls internally when needed.

## Events and health

- `connectEvents()` opens `new EventSource(withToken('/api/events'))`; `state`
  events go through `applyServerStateSnapshot()` (engine reconciliation) rather
  than overwriting the live player. EventSource reconnects with exponential
  backoff; `onerror` closes/probes health and schedules reconnect.
- Health is fetched at startup, on foreground/online and every 15 seconds while
  visible; state is polled every 10 seconds only while visible and when SSE is
  absent or stale. All intervals return early while `document.hidden`; no
  background timer is needed for playback or persistence.
- `refreshHealth()` renders a compact summary (`server ok · no cookies ·
  PoToken · ffmpeg`, etc.) with `ok`/`warn`/`error` styling and a hint on auth
  failures or unreachable server.

## Service worker and updates

`registerServiceWorker()` registers `/sw.js`. If a waiting worker exists and
the client is not playing, it posts `SKIP_WAITING`; if playback is active it
leaves the waiting worker untouched until a later idle opportunity or the next
app launch. The page never reloads automatically on `controllerchange`, so an
iOS background audio session is not interrupted. The server injects the
current asset hashes (and a version hash also covering `sw.js` itself) into
the worker, which precaches the shell including the exact versioned
`/app.js?v=<hash>` and `/style.css?v=<hash>` URLs emitted by `index.html`.
It uses network-first for navigations and unversioned static files and
cache-first only for those two content-hashed URLs (arbitrary `?v=` query
strings stay network-first), bypasses `/api/*` and `Range` requests
completely, and deletes old `yt-audio-shell-*` caches on activate. Offline
fallback covers the app shell only, not audio/music.

## Tests

- `tests/player-core.test.ts` covers pure queue operations, advance semantics,
  snapshot conversion/reconciliation (playing/dirty/unchanged/cold), stream
  error policy and server snapshot shape.
- `tests/player-engine.test.ts` covers preload + loop-wrap boundary without a
  new API call, unequal-duration swap/seek behavior, manual seek not wrapping,
  Media Session control parity, external interruption/no auto-resume, rejected
  play, stream error retry/skip/stop, periodic/flush position persistence,
  stale snapshot rejection, foreground pause reconciliation, ignored snapshots
  while playing and idle paused adoption.
- `tests/loop-guard.test.ts`, `tests/media-session.test.ts` cover the isolated
  guard and guarded browser API helpers.
- `tests/web-queue-dom.test.ts`, `tests/search-web-dom.test.ts`,
  `tests/mobile-web-dom.test.ts` and `tests/web-persist-dom.test.ts` exercise
  the client in happy-dom via `tests/web-dom-helpers.ts` (module loader with
  restored globals and app teardown): queue DOM reuse, search/detail/
  collection flows, mobile dock tabs/sheet/tab-trap focus restoration, mini
  play/pause, seek, pagehide position flush, preloaded-swap duration handling,
  local queue reorder/remove + sync persistence, clean foreground no-op, and
  keepalive superseding in-flight/failed sync requests.
- `tests/pwa.test.ts`, `tests/sw.test.ts` cover manifest/service-worker/icon/
  module routes, cache headers, the state-sync endpoint idempotency/validation/
  persistence, artwork proxy host/type/size/redirect validation and a simulated
  service-worker install/fetch/offline/update flow (including matching
  versioned precache URLs and API/Range bypass).
