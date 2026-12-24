# Streaming

This page covers the YouTube Music integration, PoToken generation, format
selection and the audio streaming pipeline.

## YouTube runtime

`YouTubeService` (`src/youtube/client.ts`) lazily creates a `youtubei.js`
`Innertube` session through `createYouTubeRuntime`:

```ts
Innertube.create({
  cache: new UniversalCache(false),
  generate_session_locally: true,
  // optional: cookie, visitor_data, po_token
})
```

- Cookies come from `readCookieHeader(config)` (`YT_COOKIE` or
  `YT_COOKIE_FILE`).
- `YT_VISITOR_DATA` and `YT_PO_TOKEN`, when set, are passed to
  `Innertube.create`.

Initialization state is exposed by `status()` and `/api/health`:
`idle`, `initializing`, `ready` (with cookie/PoToken/visitorData flags), or
`error` (with message).

- `ready()` returns the shared init promise, starting initialization if needed.
- On failure, the status becomes `error` and the promise is reset so a later
  call retries.
- `warmUp()` starts initialization in the background at server boot and logs
  failures without crashing the process.
- Routes wrap readiness failures as `503 YT_UNAVAILABLE`.

### PoTokens and BotGuard

If no static `YT_PO_TOKEN` is configured and `YT_DISABLE_PO_TOKEN` is not set,
`createPoTokenMinter` (`src/youtube/po-token.ts`) creates a BotGuard-backed
`WebPoMinter`:

1. Attach a `happy-dom` `Window` and `document` to `globalThis`.
2. Request a BotGuard challenge with `getChallenge` using
   `REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo'`.
3. Evaluate the challenge interpreter script and create `BotGuardClient`.
4. Snapshot with `webPoSignalOutput` and obtain the BotGuard response.
5. POST to `buildURL('GenerateIT')` with `getHeaders()` and body
   `[REQUEST_KEY, botguardResponse]` to get an integrity token.
6. Create `WebPoMinter` from the integrity token and signal output.

Challenges can be flaky, so creation retries up to `PO_TOKEN_ATTEMPTS` times
with a fresh challenge and a small backoff, failing with
`Could not generate PoToken minter after N attempts: ...`. The happy-dom
window is intentionally left on `globalThis` because the minter calls back into
it on every mint; it is restored only if all attempts fail.

Current token usage:

- **Session token**: a static `YT_PO_TOKEN` is used when provided; otherwise,
  if PoToken generation is enabled, a token is minted bound to `visitorData`.
  When a session token exists, `yt.session.po_token` is set to it, and
  `yt.session.player.po_token` (when the player exists) is set to the static
  token if provided or to the session token otherwise.
- **Player token**: minted bound to each `videoId` by
  `YouTubeService.playerToken(videoId)`. Tokens are cached per video for 15
  minutes; the cache is capped at 500 entries by evicting the oldest insertion.
  If no minter exists, the static `YT_PO_TOKEN` is returned as fallback.
  Before URL deciphering, the per-video token is assigned to
  `yt.session.player.po_token`.

### URL decipher shim

`Platform.shim.eval` is replaced in `src/youtube/po-token.ts` with an evaluator
that runs youtubei.js's decipher output and returns `n` / `sig` functions:

```ts
Platform.shim.eval = (data, env) => {
  // builds exportedVars.nFunction / exportedVars.sigFunction calls from env
}
```

This mirrors the evaluator used by the Pear Desktop downloader plugin.

## Search, collections and track info

`src/youtube/mapping.ts` holds the pure normalization helpers shared by search
and collection endpoints:

- `mapSearchItem` accepts a valid 11-character `id` and non-empty title,
  derives artists from `artists`, `authors` or `author`, defaults artists to
  `['Unknown artist']`, picks the widest thumbnail (including array-shaped
  `MusicTwoRowItem` thumbnails), reads `album?.name`, and rounds duration
  seconds. Optional defaults fill in album artist/album/title/thumbnail for
  album track rows.
- `mapAlbumSearchItem`, `mapPlaylistSearchItem` and `mapArtistSearchItem`
  normalize filtered-search summaries (IDs validated, playlist `VL` browse
  prefix stripped, artist subtitle cleaned).
- `pickThumbnail`, `textValue`, `parseDurationSeconds`, `cloneTrack` and
  `cloneEntity` support both youtubei.js parser nodes and plain test fixtures.

`src/youtube/search.ts`:

- `searchTracksPage(yt, query, options)` validates the trimmed query (required,
  max 200 chars), calls `yt.music.search(query, { type: 'song' })`, and falls
  back to `{ type: 'video' }` if no songs are returned. Results are normalized
  to `Track` items and capped at 25. Failures become `502 YT_SEARCH_FAILED`.
- `searchEntitiesPage(yt, query, { type })` calls `yt.music.search` with
  `album`, `playlist` or `artist`, reads the matching shelf and maps summaries
  with the helpers above. It rejects the `song` type.
- Initial queries are cached briefly per runtime/type/limit with shared
  in-flight requests (`SEARCH_CACHE_TTL_MS`, bounded entries); search metadata
  is reused for queue insertion via `src/youtube/metadata.ts` when still valid.
  Continuation tokens are opaque, bounded and type-scoped; a mismatched token
  returns `BAD_CONTINUATION`. Requests accept an abort signal so cancelled
  client requests stop waiting.
- `getTrackInfo(yt, videoId)` validates the id and calls `yt.music.getInfo`,
  reading `basic_info` (title required, author, duration, widest thumbnail).
  Missing title maps to `404 TRACK_NOT_FOUND`; failures map to
  `502 YT_INFO_FAILED`.

`src/youtube/collections.ts`:

- `getAlbumDetails(yt, id)`, `getPlaylistDetails(yt, id, { continuation })`
  and `getArtistDetails(yt, id)` validate IDs and normalize headers/tracks.
  Album tracks inherit the album title, artists and artwork; playlist tracks
  use their own metadata and continuation pages carry the original playlist
  summary. Artist details combine `getAllSongs()` (falling back to the "Top
  songs" shelf) with album/single cards parsed from carousel sections.
- Initial detail pages are briefly cached per runtime (`SEARCH_CACHE_TTL_MS`)
  with in-flight deduplication. Playlist continuations are stored in a bounded
  10-minute token map scoped to the playlist ID.
- `resolveCollectionTracks(yt, type, id, { maxTracks })` expands an album,
  playlist (following all continuation pages, bounded to 50 pages) or artist
  top songs and returns tracks plus a `truncated` flag. Queue collection adds
  cap this at 500 tracks. Upstream failures map to
  `502 YT_COLLECTION_FAILED`.

## Audio format selection

`selectAudioFormat(formats, preference)` in `src/youtube/formats.ts` is pure
logic:

1. **Audio-only pool**: `has_audio && !has_video && has_text !== true` and
   `is_original !== false`. If any candidates have a defined `is_original`
   property, the pool is narrowed to those with `is_original` defined.
2. **Preference**: for `aac`, prefer MIME types containing `mp4`; for `opus`,
   prefer `webm`; `best` keeps the whole pool. If the preferred MIME type is
   absent, the pool falls back to the other audio-only formats.
3. Choose the highest-bitrate format and return `requiresTranscode: false`.
4. **Combined fallback**: if no audio-only format exists, choose the
   lowest-bitrate format with `has_audio && has_video` and return
   `requiresTranscode: true`.
5. If nothing playable exists, throw
   `No playable audio format returned for this track` (mapped to
   `422 NO_AUDIO_FORMAT`).

`mimeTypeIsAudio` is exported as a small MIME helper.

## Stream resolution

`StreamService` (`src/youtube/stream.ts`):

- `resolve(videoId, force?)` reuses a cached `ResolvedAudio` while
  `now - resolvedAt < STREAM_CACHE_TTL_MS` (unless `force`). The cache is a
  bounded LRU (`STREAM_CACHE_MAX_ENTRIES`) with periodic expired-entry cleanup.
- It calls `yt.music.getInfo(videoId)`. A non-OK `playability_status` returns
  `422 TRACK_NOT_PLAYABLE` with the status and reason.
- Formats are collected from `streaming_data.formats` and
  `streaming_data.adaptive_formats`, then passed to `selectAudioFormat`.
- The per-video playback PoToken mint runs concurrently with track info because
  the two are independent. The token is assigned to a scoped
  `yt.session.player` before `format.decipher(...)`. Decipher failures return
  `502 DECIPHER_FAILED`.
- `stream_prepare` logs `infoMs`, `tokenMs`, `decipherMs` and `totalMs`;
  `stream_upstream`, `stream_length_probe` and `stream_open` add request-level
  timing and `X-Audio-Mode: direct|transcode` identifies stream mode. Preparing
  the next queue item (`StreamService.prepare`) resolves only metadata and the
  stream URL, never fetches audio bytes, and is cancelled when the queue or
  playback state changes while active.
- The resolved record stores `videoId`, `sourceUrl`, `mimeType`, `itag`,
  `bitrate`, `contentLength`, `requiresTranscode`, `resolvedAt`, and the
  client `userAgent` (falling back to a Chrome 130 desktop UA).

Upstream requests use `Accept: */*`, `Referer` and `Origin` set to
`https://music.youtube.com/`, and `redirect: 'follow'`.

### Range handling and refresh

googlevideo rejects open-ended or oversized Range requests with 403, so the
service clamps client ranges and avoids open-ended upstream ranges:

- A full request is sent upstream as `bytes=0-<contentLength-1>`, or
  `bytes=0-1023` if the size is unknown.
- If `content_length` is missing from the format, `ensureContentLength` probes
  with `bytes=0-1023` and reads the total from `Content-Range` (206) or
  `Content-Length` (200), then caches the updated record.
- Ranged requests are parsed against the known size and re-sent as a bounded
  `bytes=start-end` range.
- Upstream `401`, `403`, `404`, or `410` responses trigger one forced
  re-resolve, a fresh content-length probe if needed, and a retry.
- Upstream `416` is passed back to the client with `Content-Range` when
  present; other non-OK upstream responses become `502 UPSTREAM_FAILED`.
- Invalid or unsatisfiable client ranges are answered locally with `416` and
  `Accept-Ranges: bytes` (and `Content-Range: bytes */<size>` when known).

For a full client request the server returns `200` with the full known
`Content-Length`, even if googlevideo answered the bounded range with `206`.
For a ranged request the status is `206` when upstream returns `206` (otherwise
`200`), with `Content-Range` and `Content-Length` forwarded when present.

### ffmpeg fallback

When the selected format requires transcoding (combined video+audio only):

1. `ensureTranscoded` returns an existing `DATA_DIR/cache/<videoId>.mp3` if its
   size is greater than 14 bytes.
2. Concurrent requests for the same video share one in-flight job.
3. The job resolves content length, downloads the bounded source to a temporary
   input file (retrying once on 401/403/404/410), then runs ffmpeg:

```text
ffmpeg -hide_banner -loglevel error -i <input> -vn -c:a libmp3lame -q:a 4 -f mp3 <tmp output>
```

4. The output is renamed atomically to `<videoId>.mp3`; temp input/output files
   are cleaned up on error.
5. `serveFile` serves the cached MP3 with `audio/mpeg`, `Accept-Ranges: bytes`,
   `200`/`206` according to the parsed Range, `Content-Range` for partial
   responses, and `416` for invalid ranges.

Progressive transcoding streams once ffmpeg emits its first bytes; if
progressive output fails before the first byte, the service falls back to the
full download-and-transcode path. ffmpeg must be installed and support
`libmp3lame`; a missing binary or non-zero exit maps to `502 TRANSCODE_FAILED`
(or the ffmpeg start error). Client disconnects cancel progressive jobs,
kill ffmpeg, abort the upstream source and remove temp files. Full transcode
jobs are shared across duplicate waiters and abort only when the last waiter
disconnects (or on shutdown), cleaning temp input/output files.
