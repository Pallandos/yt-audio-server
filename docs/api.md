# API

The server exposes a JSON REST API, a Server-Sent Events endpoint, an audio
stream endpoint, artwork proxy and static web UI/PWA files. JSON API responses
use `Cache-Control: no-store`; the `/api/artwork` image proxy uses
`Cache-Control: private, max-age=3600` and stream/static routes use their own
cache headers described below.

## Authentication

When `AUTH_TOKEN` is configured, every `/api/*` request passes through an
authorization middleware (`src/http/auth.ts`). A request is accepted if either:

- the `Authorization` header starts with `Bearer ` and the remaining token
  matches, or
- the `token` query parameter matches.

Comparison is length-checked and uses `timingSafeEqual`. Unauthorized requests
receive HTTP 401:

```json
{ "error": { "code": "UNAUTHORIZED", "message": "Missing or invalid token" } }
```

The web client passes the query token to `<audio>` and `EventSource` requests
because those APIs cannot set arbitrary headers. When `AUTH_TOKEN` is unset,
all requests are allowed.

## Responses and errors

Successful responses are JSON objects (`src/http/response.ts`). Errors use the
shape:

```json
{ "error": { "code": "BAD_INDEX", "message": "index must be a non-negative integer" } }
```

`AppError` status/code pairs are returned directly. Unhandled errors are logged
and return HTTP 500 with code `INTERNAL_ERROR` and message
`Internal server error`.

Codes currently in use:

- `UNAUTHORIZED` (401)
- `BAD_JSON`, `BAD_INDEX`, `BAD_TRACK`, `BAD_QUERY`, `BAD_VIDEO_ID`,
  `BAD_COLLECTION`, `BAD_COLLECTION_ID`, `BAD_CONTINUATION`, `BAD_STATE`,
  `BAD_ARTWORK_URL` (400)
- `TRACK_NOT_FOUND` (404)
- `ARTWORK_TOO_LARGE` (413)
- `TRACK_NOT_PLAYABLE`, `NO_AUDIO_FORMAT`, `EMPTY_COLLECTION` (422)
- `ARTWORK_CANCELLED` (499)
- `YT_UNAVAILABLE` (503)
- `YT_SEARCH_FAILED`, `YT_INFO_FAILED`, `YT_COLLECTION_FAILED`,
  `DECIPHER_FAILED`, `UPSTREAM_FAILED`, `UPSTREAM_EMPTY`,
  `TRANSCODE_FAILED`, `ARTWORK_FAILED` (502)
- `INTERNAL_ERROR` (500)

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server status, YouTube init state, cookie/PoToken flags, ffmpeg availability, current track. |
| `GET` | `/api/state` | Saved player snapshot: queue, current index/track, `isPlaying`, `currentTime`. |
| `POST` | `/api/state/sync` | Idempotently replace the saved snapshot with `{ queue, currentIndex, isPlaying, currentTime? }`. |
| `GET` | `/api/queue` | Alias of `/api/state`. |
| `GET` | `/api/search?q=...&type=...` | Search YouTube Music songs (default) or albums, playlists and artists; returns normalized results. |
| `GET` | `/api/albums/:id` | Album metadata and tracks. |
| `GET` | `/api/playlists/:id` | Playlist metadata, a page of tracks and an optional `continuation`. |
| `GET` | `/api/artists/:id` | Artist metadata, top songs and album cards. |
| `POST` | `/api/queue` | Add `{ "track": Track }` or `{ "videoId": "..." }`; optional `playNext: true`. |
| `POST` | `/api/collections/tracks` | Resolve `{ "type": ..., "id": "..." }` to `{ tracks, truncated }` without mutating the queue. |
| `POST` | `/api/queue/collection` | Add or play all tracks from `{ "type": "album"\|"playlist"\|"artist", "id": "...", "playNow"?: true }`. |
| `GET` | `/api/artwork?url=...` | Same-origin proxy for allowlisted YouTube thumbnail hosts (for Media Session artwork). |
| `DELETE` | `/api/queue/:index` | Remove a queue entry. |
| `POST` | `/api/queue/move` | Move `{ "from": n, "to": m }`. |
| `POST` | `/api/queue/clear` | Clear the queue. |
| `POST` | `/api/player/play` | Set playing; optional JSON body `{ "index": n }` selects a track and plays it. |
| `POST` | `/api/player/pause` | Pause. |
| `POST` | `/api/player/next` | Advance to the next track and play. |
| `POST` | `/api/player/previous` | Go to the previous track and play. |
| `POST` | `/api/player/ended` | Called by the client when a track ends; advances the queue and stops at the end. |
| `GET` | `/api/events` | Server-Sent Events stream; sends `state` events on every change. |
| `GET` | `/api/stream/:videoId` | Audio-only stream; supports a single `Range: bytes=...` request. |

Static routes: `/` (`index.html`, `Cache-Control: no-cache` with ETag),
`/app.js`, `/style.css` and the web client ES modules (`/player-core.js`,
`/player.js`, `/loop-guard.js`, `/media-session.js`), `/manifest.webmanifest`
(`application/manifest+json`), `/sw.js` (`text/javascript`, `no-cache`,
`Service-Worker-Allowed: /`, body versioned with a hash of the web assets),
`/icons/*.png` (192/512/maskable/apple-touch icon images), and `/favicon.ico`
(204). `/app.js` and `/style.css` are versioned with `?v=<content-hash>` from
the HTML and get `Cache-Control: public, max-age=31536000, immutable`;
unversioned static files use `no-cache` with ETag revalidation. Text assets
support `If-None-Match` 304 and gzip when `Accept-Encoding: gzip`; images and
audio are never compressed. If the web UI files are missing, `/` returns 500
and missing asset routes return 404.

### State payload

`GET /api/state`, `GET /api/queue`, queue/player mutations, and SSE `state`
events all use the same payload: the session state plus `currentTrack`:

```json
{
  "queue": [
    {
      "videoId": "qe8Q7mjxjig",
      "title": "Veridis Quo",
      "artists": ["Daft Punk"],
      "album": "Discovery",
      "duration": 345,
      "thumbnail": "https://..."
    }
  ],
  "currentIndex": 0,
  "isPlaying": false,
  "currentTime": 42.5,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "currentTrack": { "...": "same Track shape or null" }
}
```

`updatedAt` advances strictly monotonically on every change (even for rapid
mutations within the same millisecond), which the web client uses to reject
stale responses.

The built-in web client (and any client that owns live playback) persists its
complete local snapshot through `POST /api/state/sync` instead of calling the
individual queue/player mutation endpoints. `currentTime` is seconds and is
never negative; when the selected track has a known positive `duration` it is
clamped to that duration, while unknown-duration (`duration: 0`) tracks keep
the non-negative value. An empty queue forces `currentIndex: -1` and
`isPlaying: false`. Repeating the same snapshot is a no-op (no change event/SSE
broadcast). On server restart and cold client start the saved queue and
position are restored with playback paused. The legacy mutation endpoints
below remain available for API clients and backwards compatibility.

### State sync

`POST /api/state/sync` accepts:

```json
{
  "queue": [Track],
  "currentIndex": 0,
  "isPlaying": true,
  "currentTime": 42.5
}
```

`queue` (at most 1000 tracks), `currentIndex` and `isPlaying` are required;
`currentTime` is optional. Malformed or empty JSON returns `400 BAD_JSON`;
schema-invalid tracks/body (including an invalid track or more than 1000
tracks) return `400 BAD_STATE`. The response is the normal state payload
(including `currentTrack`).

A `Track` has `videoId` (11 characters matching `[A-Za-z0-9_-]`), `title`,
`artists` (string array, defaults to `["Unknown artist"]`), optional
`album` (`string | null`), `duration` (seconds, non-negative integer), and
optional `thumbnail` (`string | null`).

### Health

`GET /api/health` returns:

```json
{
  "ok": true,
  "service": "pear-audio-server",
  "version": "0.1.0",
  "authEnabled": false,
  "youtube": { "state": "ready", "cookieConfigured": false, "poTokenConfigured": true, "visitorData": "..." },
  "ffmpeg": true,
  "stream": {
    "audioPreference": "aac",
    "stats": {
      "cacheEntries": 0,
      "cacheMaxEntries": 500,
      "activeResolves": 0,
      "activeTranscodeJobs": 0,
      "activeProgressiveJobs": 0,
      "prepares": 0,
      "resolveCacheHits": 0,
      "upstreamResponses": 0,
      "upstreamBytesFetched": 0,
      "clientBytesSent": 0
    }
  },
  "current": null
}
```

`youtube.state` is one of `idle`, `initializing`, `ready` (with
`cookieConfigured`, `poTokenConfigured`, optional `visitorData`), or `error`
(with `message`). `ffmpeg` reports whether the configured ffmpeg executable
responds to `-version`.

### Search

`GET /api/search?q=QUERY&type=song|album|playlist|artist`

- `q` is trimmed and must be 1–200 characters (`400 BAD_QUERY` otherwise).
- `type` defaults to `song`. Any other value returns `400 BAD_QUERY`.
- Songs request results capped at 25 tracks and keep the existing `Track`
  shape. If no songs are returned, the server falls back to video results.
- Albums, playlists and artists return summary objects instead of playable
  tracks:

```json
{ "type": "album", "id": "MPREb_...", "title": "Discovery",
  "artists": ["Daft Punk"], "year": "2001", "trackCount": null,
  "thumbnail": "https://..." }
```

```json
{ "type": "playlist", "id": "PL...", "title": "Daft Punk",
  "author": "Christian Isbej", "trackCount": null,
  "thumbnail": "https://..." }
```

```json
{ "type": "artist", "id": "UCRr...", "title": "Daft Punk",
  "subtitle": "72.4M monthly audience", "thumbnail": "https://..." }
```

- The response is `{ "results": [...], "continuation"?: "..." }`. Pass
  `continuation` back to fetch the next page; continuation tokens are scoped to
  the search type (`400 BAD_CONTINUATION` if expired, invalid or mismatched).
- Results are cached briefly per query, type and limit; concurrent identical
  searches share one upstream request.
- Requires the YouTube client to be ready; initialization failure returns
  `503 YT_UNAVAILABLE`.
- Upstream failures return `502 YT_SEARCH_FAILED`.

### Collections

Collection detail endpoints require the YouTube client and return
`502 YT_COLLECTION_FAILED` for upstream failures. Invalid IDs return
`400 BAD_COLLECTION_ID`.

- `GET /api/albums/:id` — `{ "album": AlbumSummary, "tracks": Track[] }`.
- `GET /api/playlists/:id` —
  `{ "playlist": PlaylistSummary, "tracks": Track[], "continuation"?: "..." }`.
  Pass `continuation` to `GET /api/playlists/:id?continuation=...` for further
  track pages (`400 BAD_CONTINUATION` for invalid/expired tokens). Search
  playlist IDs omit the leading `VL` browse prefix.
- `GET /api/artists/:id` —
  `{ "artist": ArtistSummary, "description": string|null, "tracks": Track[],
  "albums": AlbumSummary[] }`. `tracks` contains the top songs and `albums`
  includes albums and singles; both can be empty.
- Album, playlist and artist detail responses are briefly cached per runtime.

### Collections (resolve only)

`POST /api/collections/tracks` accepts `{ "type": "album"|"playlist"|"artist",
"id": "..." }` and returns `{ "tracks": Track[], "truncated": boolean }` without
modifying the server snapshot. It uses the same collection resolution rules,
500-track cap and errors (`400 BAD_COLLECTION`, `400 BAD_COLLECTION_ID`,
`422 EMPTY_COLLECTION`, `503 YT_UNAVAILABLE`, `502 YT_COLLECTION_FAILED`) as
`POST /api/queue/collection`. The built-in web client calls this endpoint and
adds the returned tracks to its client-owned queue locally.

### Artwork proxy

`GET /api/artwork?url=<encoded HTTPS URL>` fetches an image only from
allowlisted thumbnail hosts (`googleusercontent.com`, `ytimg.com`, `ggpht.com`,
`youtube.com` subdomains) over HTTPS with no embedded credentials. Redirects
and non-raster/same-origin-hostile types are rejected: only `image/jpeg`,
`image/png`, `image/webp`, `image/gif` and `image/avif` are accepted, with a
streamed 5 MiB body cap even when `Content-Length` is absent or misleading.
Responses include `Cache-Control: private, max-age=3600`,
`X-Content-Type-Options: nosniff` and a restrictive CSP. Invalid/unsupported
URLs return `400 BAD_ARTWORK_URL`; upstream/type/redirect failures return `502
ARTWORK_FAILED`; cancelled requests return `499 ARTWORK_CANCELLED` (including
aborts while the response body is streaming); oversized images return `413
ARTWORK_TOO_LARGE`. Failed, redirected or unsupported responses cancel their
upstream body instead of buffering it. The proxy exists so Media Session/Lock
Screen artwork can use an absolute same-origin URL (with the query token when
auth is enabled).

### Queue mutations

These routes mutate the shared server snapshot for API clients that do not own
a live queue. The web client uses `/api/state/sync` (above) instead.

`POST /api/queue` accepts `{ "track": Track }` or `{ "videoId": "..." }`, with
optional `playNext: true`.

- If `track` is present and valid, it is used directly. Track fields are
  sanitized: title trimmed and capped at 500 characters, up to 20 non-empty
  artists, album trimmed/capped or `null`, duration rounded and clamped at 0,
  thumbnail accepted only if it starts with `http`.
- Otherwise `videoId` is validated and metadata is fetched from YouTube Music
  via `getTrackInfo` (`400 BAD_TRACK` if neither is valid).
- `playNext: true` inserts after the current track when one is selected;
  otherwise the track is appended.
- The resulting state payload is returned.

`POST /api/queue/collection` accepts
`{ "type": "album"|"playlist"|"artist", "id": "...", "playNow"?: true }`
(`400 BAD_COLLECTION` for an invalid body). It resolves the collection's tracks
server-side (following playlist continuation pages, capped at 500 tracks) and
appends them in order. With `playNow: true` the first added track is selected
and playback starts. An empty collection returns `422 EMPTY_COLLECTION`. The
response is the usual state payload plus `addedCount` and `truncated` (true
when the collection exceeded the 500-track cap). Invalid IDs return
`400 BAD_COLLECTION_ID`.

`DELETE /api/queue/:index` requires a non-negative integer index (`400
BAD_INDEX`); an out-of-range index is also `400 BAD_INDEX`.

`POST /api/queue/move` reads numeric `from` and `to`; both must be integers in
range (`400 BAD_INDEX` otherwise). Moving within the queue keeps the currently
selected track selected.

`POST /api/queue/clear` empties the queue, resets `currentIndex` to `-1` and
`isPlaying` to `false`.

### Player controls

- `POST /api/player/play`: if the body is non-empty JSON with an `index`
  field, selects and plays that index (`400 BAD_JSON` for invalid JSON, `400
  BAD_INDEX` for a non-integer/out-of-range index). With an empty body (or a
  body without `index`) it sets `isPlaying` to `true`.
- `POST /api/player/pause`: sets `isPlaying` to `false`.
- `POST /api/player/next`: advances one track and plays; at the last track it
  stops playback instead of wrapping.
- `POST /api/player/previous`: moves back one track and plays; at the first
  track it leaves the index unchanged.
- `POST /api/player/ended`: same as `next`; called by the client on audio end.

### Events (SSE)

`GET /api/events` returns `text/event-stream; charset=utf-8` with
`Cache-Control: no-cache, no-transform` and `Connection: keep-alive`.

- An initial `state` event is sent immediately.
- Every `SessionStore` change emits `event: state` followed by
  `data: <state payload>` JSON.
- A `: ping` comment heartbeat is sent every 15 seconds.
- The session listener, heartbeat interval, and abort listener are cleaned up
  when the request aborts or the stream is cancelled.

### Audio stream

`GET /api/stream/:videoId`

- `videoId` must be a valid 11-character YouTube id (`400 BAD_VIDEO_ID`).
- Supports a single `Range: bytes=start-end` style request (`bytes=N-`,
  `bytes=-N`, `bytes=N-M`). Malformed or multi-range headers return 416 with
  `Accept-Ranges: bytes`.
- A ranged request returns `206 Partial Content` with `Content-Range`; a full
  request returns `200` with `Content-Length` when the total size is known.
  Unsatisfiable ranges return `416`, including `Content-Range: bytes */<size>`
  when the size is known.
- Response headers include `Content-Type` (the upstream audio MIME type, or
  `audio/mpeg` for transcoded tracks), `Accept-Ranges: bytes`,
  `X-Audio-Mode: direct | transcode`, and `Cache-Control: no-store`.
- Only audio bytes are returned. Proxied tracks stream directly from
  googlevideo; combined-only tracks are transcoded to a cached MP3 before
  serving.
- Errors can surface as `422 TRACK_NOT_PLAYABLE`, `422 NO_AUDIO_FORMAT`,
  `502 YT_INFO_FAILED`, `502 DECIPHER_FAILED`, `502 UPSTREAM_FAILED`,
  `502 UPSTREAM_EMPTY`, or `502 TRANSCODE_FAILED`. See
  [Streaming](streaming.md) for details.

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
