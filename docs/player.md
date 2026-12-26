# Player and persistence

The live player is owned by the web client (`src/web/player.js`): its queue,
current index, playback flag and current time are the source of truth for that
device. The server (`src/player/session.ts`) keeps a single best-effort snapshot
for cold-start restore and other API clients, updated through the idempotent
`POST /api/state/sync` endpoint. SSE broadcasts snapshot changes.

## Data model

Types live in `src/player/types.ts`:

```ts
interface Track {
  videoId: string;
  title: string;
  artists: string[];
  album?: string | null;
  duration: number;        // seconds
  thumbnail?: string | null;
}

interface PlayerState {
  queue: Track[];
  currentIndex: number;
  isPlaying: boolean;
  currentTime: number;     // seconds
  updatedAt: string;       // ISO timestamp
}

interface PlayerSnapshot {
  queue: Track[];
  currentIndex: number;
  isPlaying: boolean;
  currentTime?: number;
}
```

`PlayerState` is returned by `SessionStore.getState()` (without
`currentTrack`). HTTP and SSE payloads add `currentTrack`
(`session.getCurrentTrack() ?? null`) in `statePayload` in
`src/http/routes.ts`.

`queue`, `currentIndex` and `currentTime` are persisted. `isPlaying` is stored
for live readers/SSE but playback always resumes paused after a server restart
and on a cold client start. The SQLite schema is version 2 (adds a
`playback_time` column; version 1 databases are migrated in place).

## SessionStore

`SessionStore` (`src/player/session.ts`) extends `EventEmitter` and emits
`'change'` with a cloned `PlayerState` after every persisted mutation.
`getState()` deep-copies the queue (including the `artists` array).

### Loading and persistence

- On construction, `DATA_DIR/state.sqlite` is opened (creating schema/meta
  tables; a missing `playback_time` column is added for version 1 databases);
  a legacy `DATA_DIR/state.json` is migrated once and renamed `.migrated`.
  Corrupt databases are quarantined and recreated.
- The queue is filtered to entries that have a valid 11-character `videoId`, a
  string `title`, an array `artists`, and a numeric `duration`.
- `currentIndex` is clamped into the valid range (`-1` for an empty queue) and
  `currentTime` is clamped to the selected track duration when that duration is
  known (`> 0`), otherwise only to non-negative seconds.
- `isPlaying` is always set to `false` on load.
- Every mutation persists queue rows and the state row (including
  `playback_time`) in one SQLite transaction; persistence errors are logged, not
  thrown.
- `updatedAt` is refreshed on every change and advances strictly monotonically
(if the wall clock has not advanced, 1 ms is added) so clients can order
snapshots; load sets it to now.
- Attached server next-track prefetch (`src/player/prefetch.ts`) listens to
  `change` and warms metadata/stream URL resolution for only the next track
  while `isPlaying` is true (never fetching audio bytes); queue/playback
  changes cancel the pending preparation. The browser separately preloads the
  actual audio element.

### Operations

- `syncSnapshot(snapshot)` replaces the whole snapshot idempotently. Queue
  tracks are sanitized/validated (`RangeError` for invalid videoId, returned as
  `400 BAD_STATE`) and capped at 1000 tracks by the HTTP schema; the index is
  clamped (`-1` for an empty queue), `isPlaying` is forced `false` for an empty
  queue, and `currentTime` is clamped to the selected track duration when known
  (`> 0`) or to non-negative seconds otherwise. Repeating an identical
  snapshot returns the current state without persisting or emitting a change
  event.
- The mutation helpers below remain for the REST API and non-PWA clients; each
  resets `currentTime` to 0 when the selected track changes or playback stops
  via remove/next/clear, while `setPlaying(false)` preserves the current
  position.
- `addTrack(track, { playNext? })` sanitizes the track: videoId, title, artists
  (defaults to `['Unknown artist']`), album (defaults to `null`), duration
  (rounded, min 0), thumbnail (defaults to `null`). With `playNext: true` and a
  current index `>= 0`, the track is inserted right after the current one;
  otherwise it is appended. Adding to an empty queue sets `currentIndex` to 0.
- `removeAt(index)` requires an integer index in range (`RangeError` otherwise).
  Removing the last track resets `currentIndex` to `-1`, `currentTime` to 0 and
  `isPlaying` to `false`. Removing an entry before the current one decrements
  `currentIndex`. Removing the current entry clamps the index, resets time and
  pauses playback.
- `move(from, to)` requires integer indices in range (`RangeError` otherwise)
  and is a no-op returning current state when `from === to`. The currently
  selected track stays selected at its new index.
- `select(index, playing = true)` requires an integer index in range and sets
  the current index, resets time and sets the playback flag.
- `setPlaying(isPlaying)` forces `false` when the queue is empty.
- `next(playing = true)` advances/reset time and sets playback; on the last
  track it keeps the index, resets time and sets `isPlaying` to `false`. An
  empty queue is a no-op.
- `previous(playing = true)` moves back/reset time and sets playback when
  `currentIndex > 0`; at index 0 it resets time (the state is still
  re-persisted/emitted). An empty queue is a no-op.
- `clear()` empties the queue, resets `currentIndex` to `-1`, `currentTime` to 0
  and `isPlaying` to `false`.
- `getCurrentTrack()` returns `queue[currentIndex]` or `undefined`.

Routes translate `RangeError` from queue/player methods into HTTP `400 BAD_INDEX` (`400 BAD_STATE` for `syncSnapshot`).

## Events

Every `#changed()` call updates `updatedAt`, persists the snapshot, and emits
`change` with `getState()`. The SSE endpoint (`/api/events`) subscribes to
`change`, sending a `state` event whose data is the full `statePayload`
(including `currentTrack`). It also sends one initial `state` event on connect,
a `: ping` heartbeat every 15 seconds, and removes its listener on abort or
cancel. See [API](api.md#events-sse) for the wire format.

## Concurrency note

All state mutation is synchronous within the Node.js event loop. There is no
locking or multi-process coordination; the SQLite database is the only
persistence and is designed for a single server process. Clients own live
playback, so snapshot writes are best-effort and may race harmlessly with
another client's snapshot; the server does not attempt conflict resolution.

## Client reconciliation

The web client's `player-core.js` ignores server/SSE snapshots while it is
playing or while local edits are unacknowledged (`dirty`). An idle client
adopts a snapshot as paused (even if the server snapshot says `isPlaying:
true`), restoring the queue, index and saved position without autoplay. See
[Web client](web-client.md#server-snapshot-reconciliation).
