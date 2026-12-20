# Web client

The built-in client is a small vanilla HTML/CSS/JS app in `src/web/`, with no
bundler or build step. It is served by the same Hono process as the API:

- `/` -> `index.html`
- `/app.js`
- `/style.css`
- `/favicon.ico` -> 204

`resolveWebDir()` in `src/http/server.ts` checks `../web` then `../../src/web`
relative to the running module, so it finds `dist/src/web` after a build (the
web directory is copied by `scripts/copy-web.mjs`) and `src/web` when running
from source with `tsx`. Static files are sent with `Cache-Control: no-cache`.

## Files

- `src/web/index.html`: page structure — top bar with health pill, player card
  (now playing artwork/meta, `<audio controls preload="metadata">`, Prev/Play/
  Next/Clear controls, hint), search card (form + results), queue card (count +
  list). Element ids are used directly by `app.js` (`audio`, `searchForm`,
  `searchInput`, `searchResults`, `queueList`, `queueCount`, `currentTitle`,
  `currentArtists`, `currentAlbum`, `currentThumb`, `artPlaceholder`, `btnPrev`,
  `btnNext`, `btnToggle`, `btnClear`, `hint`, `health`).
- `src/web/app.js`: auth, API wrapper, state rendering, audio sync, SSE and
  polling, event handlers.
- `src/web/style.css`: dark theme via `:root` custom properties (`--bg`,
  `--panel`, `--panel-2`, `--border`, `--text`, `--muted`, `--accent`,
  `--danger`, `--warning`, `--radius`), grid layout, and a single-column
  responsive breakpoint at 780px.

## Authentication

On load, `app.js` reads `?token=` from the page URL, stores it in
`localStorage` under `pear-audio-token`, and falls back to that stored token
(so it can authenticate if present even without a query parameter).

- `withToken(url)` appends `token=...` as a query parameter. It is used for API
  requests, the SSE URL and the `<audio>` `src`.
- `authHeaders()` also sends `Authorization: Bearer <token>` on API calls.
- `api(path, options)` fetches the URL, parses JSON (or returns text), and
  throws an `Error` with `data.error.message` for non-OK responses. Errors are
  shown in the hint line or result/health areas.

## State and audio synchronization

`appState` holds the last state payload. `handleState(state)` updates it and
calls:

- `renderNowPlaying(state)`: title, artists, album, thumbnail/placeholder,
  button enabled/disabled states, Play/Pause label.
- `renderQueue(state)`: queue items with index, thumbnail, clickable title
  (plays that index), metadata/duration, and a Remove button; empty-state text.
- `applyStateToAudio(state)`:
  - When `currentTrack.videoId` changes, sets `audio.src` to
    `withToken('/api/stream/' + videoId)` and calls `audio.load()`.
  - When the queue has no current track, clears `src`.
  - If `state.isPlaying` and the audio is paused, calls `audio.play()`; an
    autoplay rejection shows a hint asking the user to tap Play.
  - If not playing, pauses the audio.
  - Suppression flags/timers (`suppressAudioEvents`, 300–800 ms windows) prevent
    the resulting `play`/`pause` events from being posted back to the server as
    user actions.

Browser audio events are reported back:

- `play` -> `POST /api/player/play` when state says not playing.
- `pause` -> `POST /api/player/pause` when state says playing.
- `ended` -> `POST /api/player/ended`.
- `error` -> shows a hint with `audio.error.code` and asks to check server
  logs/health.

## Search, queue and controls

- Submitting the search form calls `GET /api/search?q=...`, shows
  "Searching…", and renders results with thumbnail, title, artists/album/
  duration, Add and Play buttons, or an error/empty message.
- **Add** sends `POST /api/queue` with `{ track }`.
- **Play** adds the track the same way, finds its index with
  `queue.map(item => item.videoId).lastIndexOf(track.videoId)`, then calls
  `POST /api/player/play` with `{ index }`.
- Queue titles call `POST /api/player/play` with `{ index }`; Remove calls
  `DELETE /api/queue/:index`.
- Prev/Next call `/api/player/previous` and `/api/player/next`; Toggle posts to
  `/api/player/play` or `/api/player/pause` based on `appState.isPlaying`;
  Clear posts to `/api/queue/clear`.
- The queue UI has no reorder controls even though `POST /api/queue/move` is
  available.

## Events and health

- `connectEvents()` opens `new EventSource(withToken('/api/events'))` and
  applies each `state` event via `handleState`. EventSource reconnects
  automatically; `onopen` marks the health pill `ok`, `onerror` is a no-op.
- State is also fetched once at startup (`GET /api/state`). A 10-second polling
  interval is registered, but in the current code its callback only calls
  `refreshState()` when `!window.EventSource`; when EventSource exists, SSE is
  the sole ongoing state source.
- `refreshHealth()` runs at startup and every 15 seconds. It calls
  `GET /api/health` and renders a summary such as `server ok · no cookies ·
  PoToken · ffmpeg` (YouTube state, cookies, PoToken, ffmpeg, auth). The pill
  is styled `ok` when YouTube is ready; otherwise it is `warn` when YouTube
  errored or ffmpeg is unavailable, and `error` when the request fails (the
  title gives a hint, including opening the page with `?token=YOUR_TOKEN` for
  auth failures).
