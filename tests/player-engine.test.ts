import assert from 'node:assert/strict';
import test from 'node:test';

// @ts-expect-error - browser client modules are plain JS without declarations.
import { createPlayer } from '../src/web/player.js';

class MockAudio {
  srcValue = '';
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<() => void>>();
  currentTime = 0;
  duration = 0;
  paused = true;
  ended = false;
  readyState = 4;
  error: { code: number } | null = null;
  loop = false;
  preload = 'metadata';
  playsInline = false;
  playCalls = 0;
  loadCalls = 0;
  pauseCalls = 0;
  nextPlayError: Error | null = null;

  get src() {
    return this.srcValue;
  }
  set src(value: string) {
    this.srcValue = value;
    this.attrs.set('src', value);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string) {
    if (name === 'src') {
      this.srcValue = '';
      this.attrs.delete('src');
    }
  }
  addEventListener(type: string, listener: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  emit(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  load() {
    this.loadCalls += 1;
    this.paused = true;
    this.emit('loadstart');
  }
  async play() {
    this.playCalls += 1;
    if (this.nextPlayError) {
      const error = this.nextPlayError;
      this.nextPlayError = null;
      throw error;
    }
    this.paused = false;
    this.emit('play');
    this.emit('playing');
  }
  pause() {
    this.pauseCalls += 1;
    if (this.paused) return;
    this.paused = true;
    this.emit('pause');
  }
  externalPause() {
    if (this.paused) return;
    this.paused = true;
    this.emit('pause');
  }
}

function track(id: string, title: string, duration = 120) {
  return {
    videoId: id.padEnd(11, 'x').slice(0, 11),
    title,
    artists: ['Artist'],
    album: 'Album',
    duration,
    thumbnail: 'https://lh3.googleusercontent.com/thumb=w544-h544-l90-rj',
  };
}

function createTestPlayer() {
  const active = new MockAudio();
  const standby = new MockAudio();
  const states: Array<{ state: any; reason: string }> = [];
  const statuses: Array<{ state: string; text: string; canRetry: boolean }> = [];
  const hints: string[] = [];
  const persists: Array<{ snapshot: any; revision: number }> = [];
  const handlerRegistrations: Array<Record<string, Function>> = [];
  const metadataUpdates: Array<{ track: any; artwork: string }> = [];
  const positions: Array<{ time: number; duration: number }> = [];
  const mediaSession = {
    setMetadata(t: any, art: string) {
      metadataUpdates.push({ track: t, artwork: art });
    },
    setPosition(time: number, duration: number) {
      positions.push({ time, duration });
    },
    registerHandlers(handlers: Record<string, Function>) {
      handlerRegistrations.push(handlers);
    },
    setPlaybackState() {},
  };
  let fakeNow = 0;
  const player = createPlayer({
    activeAudio: active,
    standbyAudio: standby,
    streamUrl: (videoId: string, { retry = 0 }: { retry?: number } = {}) =>
      `/api/stream/${videoId}${retry ? `?retry=${retry}` : ''}`,
    artworkUrl: (t: any) => `/api/artwork?url=${t.videoId}`,
    mediaSession,
    now: () => fakeNow,
    loadWatchMs: 60_000,
    onStateChange(state: any, meta: { reason: string }) {
      states.push({ state, reason: meta.reason });
    },
    onStatus(status: any) {
      statuses.push(status);
    },
    onHint(text: string) {
      hints.push(text);
    },
    onPersist(snapshot: any, revision: number) {
      persists.push({ snapshot, revision });
    },
  });
  return {
    player,
    active,
    standby,
    states,
    statuses,
    hints,
    persists,
    handlerRegistrations,
    metadataUpdates,
    positions,
    mediaSession,
    setNow(value: number) {
      fakeNow = value;
    },
  };
}

test('track boundary advances to the preloaded next track without a blocking request', async () => {
  const ctx = createTestPlayer();
  const a = track('aaaaaaaaaaa', 'A', 100);
  const b = track('bbbbbbbbbbb', 'B', 100);
  ctx.player.addTracks([a, b], { playNow: true });
  await Promise.resolve();
  assert.equal(ctx.player.getCurrentTrack()?.title, 'A');
  assert.equal(ctx.active.src, '/api/stream/aaaaaaaaaaa');
  assert.equal(ctx.standby.src, '/api/stream/bbbbbbbbbbb');
  assert.equal(ctx.standby.preload, 'metadata');
  const standbyLoadsBefore = ctx.standby.loadCalls;

  // Near the end the prepared stream is armed for the boundary.
  ctx.active.currentTime = 98;
  ctx.active.emit('timeupdate');
  assert.equal(ctx.standby.preload, 'auto');
  assert.ok(ctx.standby.loadCalls > standbyLoadsBefore);

  // Simulate WebKit's loop wrap back to the start of the track.
  ctx.active.currentTime = 0.05;
  ctx.active.emit('timeupdate');
  await Promise.resolve();

  assert.equal(ctx.player.getCurrentTrack()?.title, 'B');
  assert.equal(ctx.player.getState().currentIndex, 1);
  assert.equal(ctx.player.getState().isPlaying, true);
  assert.equal(ctx.standby.playCalls, 1);
  assert.ok(ctx.states.some((entry) => entry.reason === 'track-end'));
  const lastPersist = ctx.persists.at(-1);
  assert.equal(lastPersist?.snapshot.currentIndex, 1);
  assert.equal(lastPersist?.snapshot.isPlaying, true);

  // At the end of the queue the looping element stops instead of repeating.
  const nextActive = ctx.standby;
  nextActive.currentTime = 98;
  nextActive.emit('timeupdate');
  nextActive.currentTime = 0.05;
  nextActive.emit('timeupdate');
  assert.equal(ctx.player.getState().currentIndex, 1);
  assert.equal(ctx.player.getState().isPlaying, false);
  assert.equal(ctx.player.getState().currentTime, 0);
  ctx.player.dispose();
});

test('manual seek to the start is not treated as a track wrap', async () => {
  const ctx = createTestPlayer();
  ctx.player.addTracks(
    [track('aaaaaaaaaaa', 'A', 100), track('bbbbbbbbbbb', 'B', 100)],
    { playNow: true },
  );
  await Promise.resolve();
  ctx.active.currentTime = 97;
  ctx.active.emit('timeupdate');
  ctx.player.seek(0);
  ctx.active.currentTime = 0;
  ctx.active.emit('timeupdate');
  ctx.active.currentTime = 0.4;
  ctx.active.emit('timeupdate');
  assert.equal(ctx.player.getState().currentIndex, 0);
  assert.equal(ctx.player.getCurrentTrack()?.title, 'A');
  assert.equal(ctx.player.getState().isPlaying, true);
  assert.equal(ctx.player.getState().currentTime, 0.4);
  ctx.player.dispose();
});

test('media session controls drive the same local queue and UI state', async () => {
  const ctx = createTestPlayer();
  ctx.player.addTracks(
    [
      track('aaaaaaaaaaa', 'A', 100),
      track('bbbbbbbbbbb', 'B', 100),
      track('ccccccccccc', 'C', 100),
    ],
    { playNow: true },
  );
  await Promise.resolve();
  assert.ok(ctx.handlerRegistrations.length >= 1);
  const handlers = ctx.handlerRegistrations.at(-1)!;
  assert.equal(ctx.metadataUpdates.at(-1)?.track.title, 'A');
  assert.equal(
    ctx.metadataUpdates.at(-1)?.artwork,
    '/api/artwork?url=aaaaaaaaaaa',
  );

  handlers.nexttrack();
  await Promise.resolve();
  assert.equal(ctx.player.getState().currentIndex, 1);
  assert.equal(ctx.player.getCurrentTrack()?.title, 'B');
  // The prepared element was swapped in as the active audio element.
  assert.equal(ctx.standby.src, '/api/stream/bbbbbbbbbbb');
  assert.equal(ctx.standby.paused, false);

  handlers.previoustrack();
  await Promise.resolve();
  assert.equal(ctx.player.getState().currentIndex, 0);
  assert.equal(ctx.player.getCurrentTrack()?.title, 'A');
  assert.equal(ctx.standby.src, '/api/stream/aaaaaaaaaaa');

  handlers.seekto(42);
  assert.equal(ctx.player.getState().currentTime, 42);
  assert.equal(ctx.standby.currentTime, 42);

  handlers.pause();
  assert.equal(ctx.player.getState().isPlaying, false);
  assert.equal(ctx.standby.paused, true);
  handlers.play();
  await Promise.resolve();
  assert.equal(ctx.player.getState().isPlaying, true);
  assert.equal(ctx.standby.paused, false);
  ctx.player.dispose();
});

test('external interruption pauses without auto-resume and rejected play shows paused', async () => {
  const ctx = createTestPlayer();
  ctx.player.addTrack(track('aaaaaaaaaaa', 'A', 100), { playNow: true });
  await Promise.resolve();
  assert.equal(ctx.player.getState().isPlaying, true);
  const playsBefore = ctx.active.playCalls;

  ctx.active.externalPause();
  assert.equal(ctx.player.getState().isPlaying, false);
  assert.equal(ctx.active.playCalls, playsBefore);
  assert.ok(ctx.states.some((entry) => entry.reason === 'interrupted'));

  // Resume only from an explicit user/media action.
  await ctx.player.play();
  assert.equal(ctx.player.getState().isPlaying, true);
  assert.equal(ctx.active.playCalls, playsBefore + 1);

  // A rejected play() leaves the UI honestly paused with a hint.
  ctx.active.paused = true;
  ctx.active.nextPlayError = Object.assign(new Error('not allowed'), {
    name: 'NotAllowedError',
  });
  const result = await ctx.player.play();
  assert.equal(result, false);
  assert.equal(ctx.player.getState().isPlaying, false);
  assert.equal(ctx.player.getStatus().state, 'paused');
  assert.match(ctx.player.getHint(), /Tap Play/);
  ctx.player.dispose();
});

test('stream errors retry with position, then skip or stop with a reason', async () => {
  const ctx = createTestPlayer();
  ctx.player.addTracks(
    [track('aaaaaaaaaaa', 'A', 100), track('bbbbbbbbbbb', 'B', 100)],
    { playNow: true },
  );
  await Promise.resolve();
  ctx.active.currentTime = 12;
  ctx.active.emit('timeupdate');

  const failPlay = () =>
    Object.assign(new Error('decode failed'), { name: 'NotSupportedError' });
  ctx.active.error = { code: 2 };
  ctx.active.nextPlayError = failPlay();
  ctx.active.emit('error');
  assert.match(ctx.active.src, /\?retry=1$/);
  assert.equal(ctx.player.getState().isPlaying, true);
  assert.equal(ctx.player.getState().currentIndex, 0);
  assert.ok(ctx.hints.some((hint) => /retrying/.test(hint)));

  ctx.active.error = { code: 2 };
  ctx.active.nextPlayError = failPlay();
  ctx.active.emit('error');
  assert.match(ctx.active.src, /\?retry=2$/);

  ctx.active.error = { code: 2 };
  ctx.active.nextPlayError = failPlay();
  ctx.active.emit('error');
  await Promise.resolve();
  assert.equal(ctx.player.getState().currentIndex, 1);
  assert.equal(ctx.player.getCurrentTrack()?.title, 'B');
  assert.ok(ctx.hints.some((hint) => /Skipping/.test(hint)));

  // With no next track, repeated failures stop and offer retry.
  const solo = createTestPlayer();
  solo.player.addTrack(track('ccccccccccc', 'C', 100), { playNow: true });
  await Promise.resolve();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    solo.active.error = { code: 2 };
    solo.active.nextPlayError = failPlay();
    solo.active.emit('error');
  }
  assert.equal(solo.player.getState().isPlaying, false);
  assert.equal(solo.player.getStatus().state, 'error');
  assert.equal(solo.player.getStatus().canRetry, true);
  assert.match(solo.player.getHint(), /Audio playback failed/);
  ctx.player.dispose();
  solo.player.dispose();
});

test('server snapshots are ignored while playing and adopted paused when idle', async () => {
  const ctx = createTestPlayer();
  ctx.player.addTracks(
    [track('aaaaaaaaaaa', 'A', 100), track('bbbbbbbbbbb', 'B', 100)],
    { playNow: true },
  );
  await Promise.resolve();
  const before = ctx.player.getState();
  const activeSrc = ctx.active.src;
  const playsBefore = ctx.active.playCalls;
  const ignored = ctx.player.applyServerSnapshot({
    queue: [track('ccccccccccc', 'C', 100)],
    currentIndex: 0,
    isPlaying: false,
    currentTime: 12,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(ignored.adopted, false);
  assert.equal(ignored.reason, 'playing');
  assert.equal(ctx.player.getState(), before);
  assert.equal(ctx.active.src, activeSrc);
  assert.equal(ctx.active.playCalls, playsBefore);

  // A paused client with acknowledged persistence adopts a fresh snapshot as
  // paused, without starting playback.
  ctx.player.pause();
  const sync = ctx.player.getSyncStatus();
  ctx.player.acknowledgePersist(sync.localRevision, {
    updatedAt: '2026-01-01T00:00:01.000Z',
  });
  const adopted = ctx.player.applyServerSnapshot({
    queue: [
      track('ccccccccccc', 'C', 100),
      track('ddddddddddd', 'D', 100),
    ],
    currentIndex: 1,
    isPlaying: true,
    currentTime: 25,
    updatedAt: '2026-01-01T00:00:02.000Z',
  });
  assert.equal(adopted.adopted, true);
  assert.equal(ctx.player.getCurrentTrack()?.title, 'D');
  assert.equal(ctx.player.getState().isPlaying, false);
  assert.equal(ctx.player.getState().currentTime, 25);
  assert.equal(ctx.active.src, '/api/stream/ddddddddddd');
  assert.equal(ctx.active.paused, true);

  // Foreground reconciliation notices a pause that happened in background.
  ctx.player.dispose();
});
