import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SessionStore } from '../src/player/session.js';
import type { Track } from '../src/player/types.js';

function track(id: string, title = id): Track {
  return {
    videoId: id,
    title,
    artists: ['Artist'],
    album: null,
    duration: 120,
    thumbnail: null,
  };
}

test('queue operations and persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pear-audio-queue-'));
  const stateFile = join(dir, 'state.json');

  try {
    const session = new SessionStore(stateFile);
    assert.equal(session.getState().currentIndex, -1);

    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.addTrack(track('bbbbbbbbbbb', 'Two'));
    session.addTrack(track('ccccccccccc', 'Three'));

    assert.equal(session.getState().queue.length, 3);
    assert.equal(session.getState().currentIndex, 0);
    assert.equal(session.getCurrentTrack()?.title, 'One');

    session.next();
    assert.equal(session.getState().currentIndex, 1);
    assert.equal(session.getCurrentTrack()?.title, 'Two');

    session.move(0, 2);
    assert.equal(session.getCurrentTrack()?.title, 'Two');
    assert.equal(session.getState().currentIndex, 0);
    assert.deepEqual(
      session.getState().queue.map((item) => item.title),
      ['Two', 'Three', 'One'],
    );

    session.previous();
    assert.equal(session.getState().currentIndex, 0);

    session.removeAt(0);
    assert.equal(session.getState().queue.length, 2);
    assert.equal(session.getState().currentIndex, 0);
    assert.equal(session.getCurrentTrack()?.title, 'Three');

    // Reload from JSON snapshot: queue/currentIndex persist, playback resets paused.
    const reloaded = new SessionStore(stateFile);
    assert.deepEqual(
      reloaded.getState().queue.map((item) => item.title),
      ['Three', 'One'],
    );
    assert.equal(reloaded.getState().currentIndex, 0);
    assert.equal(reloaded.getState().isPlaying, false);

    reloaded.clear();
    assert.equal(reloaded.getState().queue.length, 0);
    assert.equal(reloaded.getState().currentIndex, -1);
    assert.equal(reloaded.getCurrentTrack(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selecting and playback transitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pear-audio-playback-'));
  try {
    const session = new SessionStore(join(dir, 'state.json'));
    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.addTrack(track('bbbbbbbbbbb', 'Two'));

    session.select(1);
    assert.equal(session.getState().currentIndex, 1);
    assert.equal(session.getState().isPlaying, true);

    session.setPlaying(false);
    assert.equal(session.getState().isPlaying, false);

    // next at the end stops playback
    session.next();
    assert.equal(session.getState().currentIndex, 1);
    assert.equal(session.getState().isPlaying, false);

    assert.throws(() => session.select(99), RangeError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
