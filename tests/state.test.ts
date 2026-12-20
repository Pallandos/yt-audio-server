import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('playNext, reorder and next-at-end semantics are preserved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-state-semantics-'));
  try {
    const session = new SessionStore(join(dir, 'state.sqlite'));
    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.addTrack(track('bbbbbbbbbbb', 'Two'));
    session.addTrack(track('ccccccccccc', 'Three'));

    // playNext inserts immediately after the current track.
    session.addTrack(track('ddddddddddd', 'Next'), { playNext: true });
    assert.deepEqual(
      session.getState().queue.map((item) => item.title),
      ['One', 'Next', 'Two', 'Three'],
    );
    assert.equal(session.getState().currentIndex, 0);

    // move keeps the current track selected.
    session.select(2); // Two
    session.move(0, 3);
    assert.equal(session.getCurrentTrack()?.title, 'Two');
    assert.equal(session.getState().currentIndex, 1);
    assert.deepEqual(
      session.getState().queue.map((item) => item.title),
      ['Next', 'Two', 'Three', 'One'],
    );

    // next at the end stops playback without wrapping.
    session.select(3);
    session.next();
    assert.equal(session.getState().currentIndex, 3);
    assert.equal(session.getState().isPlaying, false);

    // Removing the current track pauses playback.
    session.select(1);
    assert.equal(session.getState().isPlaying, true);
    session.removeAt(1);
    assert.equal(session.getState().isPlaying, false);
    assert.equal(session.getState().currentIndex, 1);

    session.clear();
    assert.equal(session.getState().queue.length, 0);
    assert.equal(session.getState().currentIndex, -1);
    assert.throws(() => session.addTrack({ ...track('bad'), videoId: 'bad' }), RangeError);
    session.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy JSON snapshots migrate into SQLite once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-state-migrate-'));
  const legacyPath = join(dir, 'state.json');
  try {
    writeFileSync(
      legacyPath,
      JSON.stringify({
        queue: [
          track('aaaaaaaaaaa', 'One'),
          { videoId: 'invalid', title: 'skip' },
          track('bbbbbbbbbbb', 'Two'),
        ],
        currentIndex: 9,
      }),
    );

    const session = new SessionStore(legacyPath);
    const state = session.getState();
    assert.deepEqual(
      state.queue.map((item) => item.title),
      ['One', 'Two'],
    );
    assert.equal(state.currentIndex, 1);
    assert.equal(state.isPlaying, false);
    assert.equal(existsSync(join(dir, 'state.sqlite')), true);
    assert.equal(existsSync(`${legacyPath}.migrated`), true);
    session.close();

    // Reopening reads SQLite and does not re-import the old snapshot.
    const reopened = new SessionStore(legacyPath);
    assert.deepEqual(
      reopened.getState().queue.map((item) => item.title),
      ['One', 'Two'],
    );
    reopened.clear();
    reopened.addTrack(track('ccccccccccc', 'Three'));
    reopened.close();

    const final = new SessionStore(join(dir, 'state.sqlite'), {
      legacyJsonPath: legacyPath,
    });
    assert.deepEqual(
      final.getState().queue.map((item) => item.title),
      ['Three'],
    );
    final.close();

    // Schema version is stored in the meta table.
    const db = new DatabaseSync(join(dir, 'state.sqlite'));
    const row = db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('schema_version') as { value?: string } | undefined;
    assert.equal(row?.value, '1');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt state database is quarantined and recreated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-state-corrupt-'));
  const dbPath = join(dir, 'state.sqlite');
  try {
    writeFileSync(dbPath, 'not a sqlite database at all');
    const session = new SessionStore(dbPath);
    assert.equal(session.getState().queue.length, 0);
    assert.equal(session.getState().currentIndex, -1);
    session.addTrack(track('aaaaaaaaaaa', 'One'));
    session.close();

    const backups = readdirSync(dir).filter((name) =>
      name.startsWith('state.sqlite.corrupt-'),
    );
    assert.equal(backups.length, 1);
    const reopened = new SessionStore(dbPath);
    assert.deepEqual(
      reopened.getState().queue.map((item) => item.title),
      ['One'],
    );
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt legacy snapshot is set aside without crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-state-bad-json-'));
  const legacyPath = join(dir, 'state.json');
  try {
    writeFileSync(legacyPath, '{definitely not json');
    const session = new SessionStore(legacyPath);
    assert.equal(session.getState().queue.length, 0);
    const backups = readdirSync(dir).filter((name) =>
      name.startsWith('state.json.corrupt-'),
    );
    assert.equal(backups.length, 1);
    assert.equal(
      readFileSync(join(dir, backups[0]!), 'utf8'),
      '{definitely not json',
    );
    session.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
