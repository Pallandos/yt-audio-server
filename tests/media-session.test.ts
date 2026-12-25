import assert from 'node:assert/strict';
import test from 'node:test';

// @ts-expect-error - browser client modules are plain JS without declarations.
import { createMediaSessionController, setAudioSessionType } from '../src/web/media-session.js';

function fakeMediaSession() {
  const actions = new Map<string, unknown>();
  const positions: Array<Record<string, unknown>> = [];
  const session: {
    metadata: Record<string, unknown> | null;
    playbackState: string;
    actions: Map<string, unknown>;
    positions: Array<Record<string, unknown>>;
    setActionHandler: (action: string, handler: unknown) => void;
    setPositionState: (state: Record<string, unknown>) => void;
  } = {
    metadata: null,
    playbackState: 'none',
    actions,
    positions,
    setActionHandler(action, handler) {
      actions.set(action, handler);
    },
    setPositionState(state) {
      positions.push(state);
    },
  };
  return session;
}

test('media session metadata uses absolute artwork and controls handlers', () => {
  const mediaSession = fakeMediaSession();
  const controller = createMediaSessionController({
    mediaSession,
    baseUrl: 'https://audio.example.test/app/',
  });
  assert.equal(controller.supported, true);
  controller.setMetadata(
    {
      title: 'Veridis Quo',
      artists: ['Daft Punk'],
      album: 'Discovery',
    },
    '/api/artwork?url=abc&token=secret',
  );
  const metadata = mediaSession.metadata as Record<string, unknown>;
  assert.equal(metadata.title, 'Veridis Quo');
  assert.equal(metadata.artist, 'Daft Punk');
  assert.equal(metadata.album, 'Discovery');
  assert.deepEqual(metadata.artwork, [
    {
      src: 'https://audio.example.test/api/artwork?url=abc&token=secret',
      sizes: '512x512',
    },
  ]);

  const calls: string[] = [];
  controller.registerHandlers({
    play: () => calls.push('play'),
    pause: () => calls.push('pause'),
    previoustrack: () => calls.push('previous'),
    nexttrack: () => calls.push('next'),
    seekto: (time: number) => calls.push(`seek:${time}`),
  });
  const seekBack = mediaSession.actions.get('seekbackward');
  const seekForward = mediaSession.actions.get('seekforward');
  assert.ok(seekBack === null || seekBack === undefined);
  assert.ok(seekForward === null || seekForward === undefined);
  (mediaSession.actions.get('play') as () => void)();
  (mediaSession.actions.get('pause') as () => void)();
  (mediaSession.actions.get('previoustrack') as () => void)();
  (mediaSession.actions.get('nexttrack') as () => void)();
  (
    mediaSession.actions.get('seekto') as (details: { seekTime: number }) => void
  )({ seekTime: 42 });
  assert.deepEqual(calls, ['play', 'pause', 'previous', 'next', 'seek:42']);

  controller.setPosition(75, 60);
  controller.setPosition(10, 0);
  assert.deepEqual(mediaSession.positions, [
    { duration: 60, playbackRate: 1, position: 60 },
  ]);
  controller.setPlaybackState('playing');
  assert.equal(mediaSession.playbackState, 'playing');
});

test('media session helpers tolerate missing or throwing APIs', () => {
  const unsupported = createMediaSessionController({});
  assert.equal(unsupported.supported, false);
  assert.doesNotThrow(() => {
    unsupported.setMetadata(null);
    unsupported.setPosition(1, 2);
    unsupported.registerHandlers({});
    unsupported.setPlaybackState('paused');
  });

  const throwingSession = {
    setActionHandler() {
      throw new Error('unsupported action');
    },
  };
  const throwing = createMediaSessionController({
    mediaSession: throwingSession,
  });
  assert.doesNotThrow(() =>
    throwing.registerHandlers({ play: () => undefined }),
  );

  const navigatorLike = { audioSession: { type: 'auto' } };
  assert.equal(setAudioSessionType(navigatorLike), true);
  assert.equal(navigatorLike.audioSession.type, 'playback');
  assert.equal(setAudioSessionType(undefined), false);
  const broken = {
    get audioSession() {
      throw new Error('no');
    },
  };
  assert.equal(setAudioSessionType(broken), false);
});
