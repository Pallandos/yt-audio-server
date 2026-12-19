import assert from 'node:assert/strict';
import test from 'node:test';

import { parseByteRange } from '../src/http/range.js';
import {
  selectAudioFormat,
  type AudioFormatLike,
} from '../src/youtube/formats.js';

function format(partial: Partial<AudioFormatLike>): AudioFormatLike {
  return {
    itag: 1,
    mime_type: 'audio/webm',
    has_audio: true,
    has_video: false,
    bitrate: 100_000,
    is_original: true,
    ...partial,
  };
}

test('selectAudioFormat prefers audio-only AAC when requested', () => {
  const formats = [
    format({ itag: 140, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000 }),
    format({ itag: 251, mime_type: 'audio/webm; codecs="opus"', bitrate: 160_000 }),
    format({
      itag: 18,
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      bitrate: 150_000,
    }),
  ];

  const selection = selectAudioFormat(formats, 'aac');
  assert.equal(selection.format.itag, 140);
  assert.equal(selection.requiresTranscode, false);

  const opus = selectAudioFormat(formats, 'opus');
  assert.equal(opus.format.itag, 251);

  const best = selectAudioFormat(formats, 'best');
  assert.equal(best.format.itag, 251);
});

test('selectAudioFormat falls back to smallest combined format', () => {
  const formats = [
    format({
      itag: 18,
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      bitrate: 300_000,
    }),
    format({
      itag: 22,
      mime_type: 'video/mp4',
      has_video: true,
      has_audio: true,
      bitrate: 900_000,
    }),
    format({ itag: 137, mime_type: 'video/mp4', has_video: true, has_audio: false }),
  ];

  const selection = selectAudioFormat(formats, 'aac');
  assert.equal(selection.format.itag, 18);
  assert.equal(selection.requiresTranscode, true);
});

test('selectAudioFormat throws when no audio is available', () => {
  assert.throws(() => selectAudioFormat([], 'aac'), /No playable audio/);
});

test('parseByteRange handles open, closed, suffix and invalid ranges', () => {
  assert.equal(parseByteRange(undefined, 100), null);
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=10-', 100), { start: 10, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=50-200', 100), { start: 50, end: 99 });
  assert.throws(() => parseByteRange('bytes=100-200', 100), RangeError);
  assert.throws(() => parseByteRange('bytes=20-10', 100), RangeError);
  assert.throws(() => parseByteRange('bytes=0-10, 20-30', 100), RangeError);
});
