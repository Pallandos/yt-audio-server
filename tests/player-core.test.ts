import assert from 'node:assert/strict';
import test from 'node:test';

// @ts-expect-error - browser client modules are plain JS without declarations.
import * as core from '../src/web/player-core.js';

function track(id: string, title = id, duration = 120) {
  return {
    videoId: id.padEnd(11, 'x').slice(0, 11),
    title,
    artists: ['Artist'],
    album: 'Album',
    duration,
    thumbnail: 'https://lh3.googleusercontent.com/thumb=w544-h544-l90-rj',
  };
}

test('pure queue edits, selection and local advance stay consistent', () => {
  let state = core.createState();
  const one = track('aaaaaaaaaaa', 'One');
  const two = track('bbbbbbbbbbb', 'Two');
  const three = track('ccccccccccc', 'Three');

  state = core.addTrack(state, one);
  state = core.addTrack(state, two);
  state = core.addTrack(state, three);
  assert.equal(state.currentIndex, 0);
  assert.equal(state.isPlaying, false);
  assert.equal(core.currentTrackOf(state)?.title, 'One');

  // playNext inserts right after current; playNow selects and plays.
  const next = track('ddddddddddd', 'Next');
  state = core.addTrack(state, next, { playNext: true });
  assert.deepEqual(
    state.queue.map((item: { title: string }) => item.title),
    ['One', 'Next', 'Two', 'Three'],
  );
  state = core.selectTrack(state, 1, true);
  assert.equal(core.currentTrackOf(state)?.title, 'Next');
  assert.equal(state.isPlaying, true);
  assert.equal(state.currentTime, 0);

  // Move keeps the current track selected and playing.
  state = core.moveTrack(state, 0, 3);
  assert.equal(core.currentTrackOf(state)?.title, 'Next');
  assert.equal(state.currentIndex, 0);
  assert.deepEqual(
    state.queue.map((item: { title: string }) => item.title),
    ['Next', 'Two', 'Three', 'One'],
  );

  // Track end advances locally without any server round-trip and resets time.
  state = core.setCurrentTime(state, 99, 120);
  state = core.advanceAfterEnd(state);
  assert.equal(core.currentTrackOf(state)?.title, 'Two');
  assert.equal(state.currentIndex, 1);
  assert.equal(state.isPlaying, true);
  assert.equal(state.currentTime, 0);

  // Previous/next and at-end stop semantics.
  state = core.previousTrack(state);
  assert.equal(state.currentIndex, 0);
  assert.equal(state.isPlaying, true);
  state = core.selectTrack(state, 3, true);
  state = core.nextTrack(state);
  assert.equal(state.currentIndex, 3);
  assert.equal(state.isPlaying, false);
  const ended = core.advanceAfterEnd(state);
  assert.equal(ended.currentIndex, 3);
  assert.equal(ended.isPlaying, false);
  assert.equal(ended.currentTime, 0);
});

test('remove semantics and collection append/play-now', () => {
  let state = core.createState();
  const tracks = [
    track('aaaaaaaaaaa', 'A'),
    track('bbbbbbbbbbb', 'B'),
    track('ccccccccccc', 'C'),
  ];
  state = core.addTracks(state, tracks, { playNow: true });
  assert.equal(state.currentIndex, 0);
  assert.equal(state.isPlaying, true);
  assert.equal(state.queue.length, 3);

  // Append-only collection keeps current track and playback untouched.
  state = core.setCurrentTime(state, 30, 120);
  const before = state;
  state = core.addTracks(state, [track('ddddddddddd', 'D')], {
    playNow: false,
  });
  assert.equal(state.currentIndex, 0);
  assert.equal(state.isPlaying, true);
  assert.equal(state.currentTime, 30);
  assert.notEqual(state, before);
  assert.equal(state.queue.length, 4);

  // Removing an entry before the current one decrements the index.
  state = core.selectTrack(state, 2, true);
  state = core.removeTrack(state, 0);
  assert.equal(core.currentTrackOf(state)?.title, 'C');
  assert.equal(state.currentIndex, 1);
  assert.equal(state.isPlaying, true);

  // Removing current pauses and selects the next remaining entry.
  state = core.removeTrack(state, 1);
  assert.equal(state.isPlaying, false);
  assert.equal(state.currentTime, 0);
  assert.equal(core.currentTrackOf(state)?.title, 'D');
  assert.equal(state.currentIndex, 1);

  assert.equal(core.removeTrack(state, 99), state);
  const cleared = core.clearQueue(state);
  assert.equal(cleared.queue.length, 0);
  assert.equal(cleared.currentIndex, -1);
  assert.equal(cleared.isPlaying, false);
});

test('server snapshots restore paused and never override a playing client', () => {
  const serverSnapshot = {
    queue: [track('aaaaaaaaaaa', 'One'), track('bbbbbbbbbbb', 'Two')],
    currentIndex: 1,
    isPlaying: true,
    currentTime: 42,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  // Cold start loads the saved snapshot paused at the saved position.
  const cold = core.reconcileServerState(core.createState(), serverSnapshot);
  assert.equal(cold.adopted, true);
  assert.equal(cold.state.currentIndex, 1);
  assert.equal(cold.state.isPlaying, false);
  assert.equal(cold.state.currentTime, 42);

  // A playing client ignores a server snapshot that would replace its queue,
  // stop playback, seek, or start another track.
  const playing = core.setCurrentTime(
    core.selectTrack(cold.state, 0, true),
    10,
    120,
  );
  const ignored = core.reconcileServerState(playing, {
    ...serverSnapshot,
    queue: [track('ccccccccccc', 'Other')],
    currentIndex: 0,
    isPlaying: false,
    currentTime: 5,
  });
  assert.equal(ignored.adopted, false);
  assert.equal(ignored.reason, 'playing');
  assert.equal(ignored.state, playing);
  assert.equal(core.currentTrackOf(ignored.state)?.title, 'One');
  assert.equal(ignored.state.currentTime, 10);

  // Paused local edits with unacknowledged persistence also ignore SSE races.
  const pausedLocal = core.setCurrentTime(cold.state, 50, 120);
  const dirty = core.reconcileServerState(pausedLocal, serverSnapshot, {
    dirty: true,
  });
  assert.equal(dirty.adopted, false);
  assert.equal(dirty.reason, 'dirty');
  assert.equal(dirty.state.currentTime, 50);

  // Equal snapshots are a no-op.
  const same = core.reconcileServerState(cold.state, serverSnapshot);
  assert.equal(same.adopted, false);
  assert.equal(same.reason, 'unchanged');

  // A delayed polling response older than the acknowledged sync must not
  // revert clean idle state.
  const stale = core.reconcileServerState(
    cold.state,
    {
      queue: [track('ccccccccccc', 'Stale')],
      currentIndex: 0,
      isPlaying: false,
      currentTime: 2,
      updatedAt: '2025-12-31T23:59:59.000Z',
    },
    { lastServerUpdatedAt: '2026-01-01T00:00:00.000Z' },
  );
  assert.equal(stale.adopted, false);
  assert.equal(stale.reason, 'stale');
  assert.equal(stale.state, cold.state);

  // Equal-timestamp snapshots with different state are also stale (a server
  // mutation always advances updatedAt monotonically).
  const equalTimestamp = core.reconcileServerState(
    cold.state,
    {
      queue: [track('eeeeeeeeeee', 'Equal Timestamp')],
      currentIndex: 0,
      isPlaying: false,
      currentTime: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    { lastServerUpdatedAt: '2026-01-01T00:00:00.000Z' },
  );
  assert.equal(equalTimestamp.adopted, false);
  assert.equal(equalTimestamp.reason, 'stale');
  assert.equal(equalTimestamp.state, cold.state);

  const newer = core.reconcileServerState(
    cold.state,
    {
      queue: [track('ccccccccccc', 'Newer')],
      currentIndex: 0,
      isPlaying: false,
      currentTime: 2,
      updatedAt: '2026-01-01T00:00:05.000Z',
    },
    { lastServerUpdatedAt: '2026-01-01T00:00:00.000Z' },
  );
  assert.equal(newer.adopted, true);
  assert.equal(core.currentTrackOf(newer.state)?.title, 'Newer');
});

test('stream error policy retries, then skips or stops', () => {
  assert.equal(
    core.decideStreamErrorAction({
      failures: 1,
      maxRetries: 2,
      isPlaying: true,
      hasNextTrack: true,
    }),
    'retry',
  );
  assert.equal(
    core.decideStreamErrorAction({
      failures: 2,
      maxRetries: 2,
      isPlaying: true,
      hasNextTrack: true,
    }),
    'retry',
  );
  assert.equal(
    core.decideStreamErrorAction({
      failures: 3,
      maxRetries: 2,
      isPlaying: true,
      hasNextTrack: true,
    }),
    'skip',
  );
  assert.equal(
    core.decideStreamErrorAction({
      failures: 3,
      maxRetries: 2,
      isPlaying: true,
      hasNextTrack: false,
    }),
    'stop',
  );
  assert.equal(
    core.decideStreamErrorAction({
      failures: 3,
      maxRetries: 2,
      isPlaying: false,
      hasNextTrack: true,
    }),
    'stop',
  );
});

test('snapshotForServer returns the persisted fields', () => {
  let state = core.addTrack(core.createState(), track('aaaaaaaaaaa', 'One'));
  state = core.selectTrack(state, 0, true);
  state = core.setCurrentTime(state, 12.5, 120);
  const snapshot = core.snapshotForServer(state);
  assert.deepEqual(snapshot, {
    queue: state.queue,
    currentIndex: 0,
    isPlaying: true,
    currentTime: 12.5,
  });
  assert.notEqual(snapshot.queue, state.queue);
});
