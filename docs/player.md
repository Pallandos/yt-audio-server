# Player and persistence

The server owns a single player session: one queue, one current index, and one
`isPlaying` flag. Clients read and mutate it through the REST API and receive
updates through SSE.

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
  updatedAt: string;       // ISO timestamp
}

interface PersistedState {
  queue: Track[];
  currentIndex: number;
}
```

`PlayerState` is returned by `SessionStore.getState()` (without
`currentTrack`). HTTP and SSE payloads add `currentTrack`
(`session.getCurrentTrack() ?? null`) in `statePayload` in
`src/http/routes.ts`.

Only `queue` and `currentIndex` are persisted. Playback always resumes paused
after a server restart.

## SessionStore

`SessionStore` (`src/player/session.ts`) extends `EventEmitter` and emits
`'change'` with a cloned `PlayerState` after every persisted mutation.
`getState()` deep-copies the queue (including the `artists` array).

### Loading and persistence

- On construction, `DATA_DIR/state.sqlite` is opened (creating schema/meta
  tables); a legacy `DATA_DIR/state.json` is migrated once and renamed
  `.migrated`. Corrupt databases are quarantined and recreated.
- The queue is filtered to entries that have a valid 11-character `videoId`, a
  string `title`, an array `artists`, and a numeric `duration`.
- `currentIndex` is clamped into the valid range (`-1` for an empty queue).
- `isPlaying` is always set to `false` on load.
- Every mutation persists queue rows and the state row in one SQLite
  transaction; persistence errors are logged, not thrown.
- `updatedAt` is refreshed on every change (load also sets it to now).
- Attached client prefetch (`src/player/prefetch.ts`) listens to `change` and
  prepares only the next track while `isPlaying` is true; queue/playback
  changes cancel the pending preparation.

### Operations

- `addTrack(track, { playNext? })` sanitizes the track: videoId, title, artists
  (defaults to `['Unknown artist']`), album (defaults to `null`), duration
  (rounded, min 0), thumbnail (defaults to `null`). With `playNext: true` and a
  current index `>= 0`, the track is inserted right after the current one;
  otherwise it is appended. Adding to an empty queue sets `currentIndex` to 0.
- `removeAt(index)` requires an integer index in range (`RangeError` otherwise).
  Removing the last track resets `currentIndex` to `-1` and `isPlaying` to
  `false`. Removing an entry before the current one decrements `currentIndex`.
  Removing the current entry clamps the index and pauses playback.
- `move(from, to)` requires integer indices in range (`RangeError` otherwise)
  and is a no-op returning current state when `from === to`. The currently
  selected track stays selected at its new index.
- `select(index, playing = true)` requires an integer index in range and sets
  the current index and playback flag.
- `setPlaying(isPlaying)` forces `false` when the queue is empty.
- `next(playing = true)` advances and sets playback; on the last track it keeps
  the index and sets `isPlaying` to `false`. An empty queue is a no-op.
- `previous(playing = true)` moves back and sets playback when
  `currentIndex > 0`; at index 0 it leaves the index unchanged (the state is
  still re-persisted/emitted). An empty queue is a no-op.
- `clear()` empties the queue, resets `currentIndex` to `-1`, and sets
  `isPlaying` to `false`.
- `getCurrentTrack()` returns `queue[currentIndex]` or `undefined`.

Routes translate `RangeError` from these methods into HTTP `400 BAD_INDEX`.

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
persistence and is designed for a single server process.
