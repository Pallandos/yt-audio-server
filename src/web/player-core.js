/**
 * Pure client-owned player state and queue logic (no DOM, no network).
 *
 * The player module in player.js is the only owner of live playback state.
 * These helpers are intentionally side-effect free so queue edits, track
 * advances and server-snapshot reconciliation can be tested with node:test.
 */

export const MAX_PLAYER_QUEUE = 1000;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export function createState() {
  return {
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    currentTime: 0,
    updatedAt: null,
  };
}

export function normalizeTrack(track) {
  if (!track || typeof track !== 'object') return null;
  const videoId = String(track.videoId || '').trim();
  if (!VIDEO_ID_PATTERN.test(videoId)) return null;
  const title = String(track.title || '').trim().slice(0, 500);
  if (!title) return null;
  const artists = Array.isArray(track.artists)
    ? track.artists
        .map((artist) => String(artist || '').trim())
        .filter(Boolean)
        .slice(0, 20)
    : [];
  const durationNumber = Number(track.duration);
  const duration = Number.isFinite(durationNumber)
    ? Math.max(0, Math.round(durationNumber))
    : 0;
  const album =
    typeof track.album === 'string' && track.album.trim()
      ? track.album.trim().slice(0, 500)
      : null;
  const thumbnail =
    typeof track.thumbnail === 'string' && track.thumbnail.startsWith('http')
      ? track.thumbnail
      : null;
  return {
    videoId,
    title,
    artists: artists.length > 0 ? artists : ['Unknown artist'],
    album,
    duration,
    thumbnail,
  };
}

export function cloneTrack(track) {
  return { ...track, artists: [...(track.artists || [])] };
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

export function clampIndex(queue, rawIndex) {
  if (!queue || queue.length === 0) return -1;
  if (!Number.isInteger(rawIndex)) return 0;
  return clamp(rawIndex, 0, queue.length - 1);
}

export function clampTime(time, duration = 0) {
  const numeric = Number(time);
  if (!Number.isFinite(numeric)) return 0;
  const nonNegative = Math.max(0, numeric);
  const limit = Number(duration);
  if (Number.isFinite(limit) && limit > 0) {
    return Math.min(nonNegative, limit);
  }
  return nonNegative;
}

export function currentTrackOf(state) {
  if (
    !state ||
    !Array.isArray(state.queue) ||
    state.currentIndex < 0 ||
    state.currentIndex >= state.queue.length
  ) {
    return null;
  }
  return state.queue[state.currentIndex] || null;
}

export function durationOfState(state) {
  const track = currentTrackOf(state);
  if (track && Number.isFinite(track.duration) && track.duration > 0) {
    return track.duration;
  }
  return 0;
}

function withQueue(state, queue, currentIndex, isPlaying, currentTime = 0) {
  const index = clampIndex(queue, currentIndex);
  const track = index >= 0 ? queue[index] : null;
  return {
    ...state,
    queue,
    currentIndex: index,
    isPlaying: index < 0 ? false : Boolean(isPlaying),
    currentTime: index < 0 ? 0 : clampTime(currentTime, track?.duration ?? 0),
  };
}

export function addTrack(state, track, options = {}) {
  const clean = normalizeTrack(track);
  if (!clean) return state;
  if (state.queue.length >= MAX_PLAYER_QUEUE) return state;
  const playNext = options.playNext === true;
  const playNow = options.playNow === true;
  const queue = state.queue.slice();
  let insertAt = queue.length;
  if (playNext && state.currentIndex >= 0) insertAt = state.currentIndex + 1;
  queue.splice(insertAt, 0, clean);

  if (state.queue.length === 0) {
    return withQueue(state, queue, 0, playNow, 0);
  }
  if (playNow) {
    return withQueue(state, queue, insertAt, true, 0);
  }
  return { ...state, queue };
}

export function addTracks(state, tracks, options = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) return state;
  const cleanTracks = tracks
    .map((track) => normalizeTrack(track))
    .filter(Boolean);
  if (cleanTracks.length === 0) return state;
  const room = MAX_PLAYER_QUEUE - state.queue.length;
  if (room <= 0) return state;
  const added = cleanTracks.slice(0, room);
  const wasEmpty = state.queue.length === 0;
  const firstAddedIndex = state.queue.length;
  const queue = state.queue.concat(added);
  if (options.playNow === true) {
    return withQueue(state, queue, firstAddedIndex, true, 0);
  }
  if (wasEmpty) {
    return withQueue(state, queue, 0, false, 0);
  }
  return { ...state, queue };
}

export function removeTrack(state, index) {
  if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
    return state;
  }
  const queue = state.queue.slice();
  queue.splice(index, 1);
  if (queue.length === 0) {
    return withQueue(state, [], -1, false, 0);
  }
  if (index < state.currentIndex) {
    return withQueue(
      state,
      queue,
      state.currentIndex - 1,
      state.isPlaying,
      state.currentTime,
    );
  }
  if (index === state.currentIndex) {
    const nextIndex = Math.min(state.currentIndex, queue.length - 1);
    return withQueue(state, queue, nextIndex, false, 0);
  }
  return { ...state, queue };
}

export function moveTrack(state, from, to) {
  const length = state.queue.length;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    from >= length ||
    to < 0 ||
    to >= length ||
    from === to
  ) {
    return state;
  }
  const queue = state.queue.slice();
  const [moved] = queue.splice(from, 1);
  queue.splice(to, 0, moved);
  let currentIndex = state.currentIndex;
  if (from === currentIndex) {
    currentIndex = to;
  } else if (state.currentIndex >= 0) {
    if (from < currentIndex) currentIndex -= 1;
    if (to <= currentIndex) currentIndex += 1;
  }
  return withQueue(state, queue, currentIndex, state.isPlaying, state.currentTime);
}

export function selectTrack(state, index, playing = true) {
  if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
    return state;
  }
  return withQueue(state, state.queue, index, playing, 0);
}

export function setPlaying(state, playing) {
  if (state.queue.length === 0) {
    return withQueue(state, state.queue, state.currentIndex, false, state.currentTime);
  }
  return {
    ...state,
    isPlaying: Boolean(playing),
  };
}

export function nextTrack(state, options = {}) {
  if (state.queue.length === 0 || state.currentIndex < 0) return state;
  const playing = options.playing !== false;
  const fromEnd = options.fromEnd === true;
  if (state.currentIndex < state.queue.length - 1) {
    return withQueue(
      state,
      state.queue,
      state.currentIndex + 1,
      playing,
      0,
    );
  }
  return {
    ...state,
    isPlaying: false,
    currentTime: fromEnd ? 0 : 0,
  };
}

export function previousTrack(state, options = {}) {
  if (state.queue.length === 0 || state.currentIndex < 0) return state;
  const playing = options.playing !== false;
  if (state.currentIndex > 0) {
    return withQueue(
      state,
      state.queue,
      state.currentIndex - 1,
      playing,
      0,
    );
  }
  return {
    ...state,
    currentTime: 0,
    isPlaying: state.isPlaying && playing,
  };
}

export function clearQueue(state) {
  return withQueue(state, [], -1, false, 0);
}

export function setCurrentTime(state, time, duration = 0) {
  const maxDuration =
    Number.isFinite(duration) && duration > 0
      ? duration
      : durationOfState(state);
  return {
    ...state,
    currentTime: clampTime(time, maxDuration),
  };
}

export function setUpdatedAt(state, updatedAt) {
  return { ...state, updatedAt: updatedAt ?? null };
}

export function advanceAfterEnd(state) {
  return nextTrack(state, { playing: true, fromEnd: true });
}

export function snapshotForServer(state) {
  return {
    queue: state.queue.map(cloneTrack),
    currentIndex: state.currentIndex,
    isPlaying: state.isPlaying,
    currentTime: state.currentTime,
  };
}

export function stateFromServer(serverState) {
  if (!serverState || typeof serverState !== 'object') return createState();
  const queue = Array.isArray(serverState.queue)
    ? serverState.queue.map(normalizeTrack).filter(Boolean)
    : [];
  const currentIndex = clampIndex(queue, serverState.currentIndex);
  const track = currentIndex >= 0 ? queue[currentIndex] : null;
  return {
    queue,
    currentIndex,
    // Server state never starts playback on an idle/cold client.
    isPlaying: false,
    currentTime:
      currentIndex >= 0
        ? clampTime(serverState.currentTime ?? 0, track?.duration ?? 0)
        : 0,
    updatedAt:
      typeof serverState.updatedAt === 'string'
        ? serverState.updatedAt
        : null,
  };
}

export function statesEqual(left, right, options = {}) {
  if (!left || !right) return false;
  const ignoreUpdatedAt = options.ignoreUpdatedAt !== false;
  if (
    !ignoreUpdatedAt &&
    (left.updatedAt ?? null) !== (right.updatedAt ?? null)
  ) {
    return false;
  }
  if (
    left.currentIndex !== right.currentIndex ||
    left.isPlaying !== right.isPlaying ||
    Math.abs((left.currentTime ?? 0) - (right.currentTime ?? 0)) > 0.01 ||
    left.queue.length !== right.queue.length
  ) {
    return false;
  }
  for (let index = 0; index < left.queue.length; index += 1) {
    if (!tracksEqual(left.queue[index], right.queue[index])) return false;
  }
  return true;
}

export function tracksEqual(left, right) {
  if (!left || !right) return false;
  return (
    left.videoId === right.videoId &&
    left.title === right.title &&
    (left.album ?? null) === (right.album ?? null) &&
    (left.duration ?? 0) === (right.duration ?? 0) &&
    (left.thumbnail ?? null) === (right.thumbnail ?? null) &&
    Array.isArray(left.artists) &&
    Array.isArray(right.artists) &&
    left.artists.length === right.artists.length &&
    left.artists.every((artist, index) => artist === right.artists[index])
  );
}

/**
 * Decide whether an incoming server/SSE snapshot may replace local state.
 * While the client is playing, or has unacknowledged local edits, server
 * snapshots are ignored. An idle client adopts the saved snapshot paused.
 */
export function reconcileServerState(
  localState,
  serverState,
  options = {},
) {
  if (localState?.isPlaying) {
    return { state: localState, adopted: false, reason: 'playing' };
  }
  if (options.dirty === true) {
    return { state: localState, adopted: false, reason: 'dirty' };
  }
  const candidate = stateFromServer(serverState);
  if (statesEqual(localState, candidate)) {
    return { state: localState, adopted: false, reason: 'unchanged' };
  }
  return { state: candidate, adopted: true, reason: 'adopted' };
}

/**
 * Bounded stream-error policy: retry with position restore, then skip to the
 * next queued track while playing, otherwise stop with a visible reason.
 */
export function decideStreamErrorAction(options = {}) {
  const failures = Number.isInteger(options.failures)
    ? Math.max(0, options.failures)
    : 1;
  const maxRetries = Number.isInteger(options.maxRetries)
    ? Math.max(0, options.maxRetries)
    : 2;
  if (failures <= maxRetries) return 'retry';
  if (options.isPlaying !== false && options.hasNextTrack === true) {
    return 'skip';
  }
  return 'stop';
}
