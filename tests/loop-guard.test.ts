import assert from 'node:assert/strict';
import test from 'node:test';

// @ts-expect-error - browser client modules are plain JS without declarations.
import { createLoopAdvanceGuard } from '../src/web/loop-guard.js';

test('loop guard detects a natural end wrap only after near-end playback', () => {
  let now = 0;
  const guard = createLoopAdvanceGuard({ now: () => now });
  guard.reset(0);
  guard.start(0, 120);
  assert.equal(guard.observe(0.25, 120), false);
  assert.equal(guard.observe(60, 120), false);
  assert.equal(guard.observe(119.5, 120), false);
  now = 120_000;
  assert.equal(guard.observe(0.1, 120), true);
  // After the wrap is consumed, normal start-of-track time is not a wrap.
  guard.start(0.1, 120);
  assert.equal(guard.observe(0.3, 120), false);
});

test('manual seek back to the beginning is not mistaken for a track wrap', () => {
  let now = 0;
  const guard = createLoopAdvanceGuard({ now: () => now });
  guard.reset(10);
  guard.start(10, 120);
  assert.equal(guard.observe(119.6, 120), false);
  // User scrubs from near the end back to 0.
  guard.markManualSeek();
  now = 120_000;
  assert.equal(guard.observe(0, 120), false);
  assert.equal(guard.observe(0.4, 120), false);
  // A real wrap later is still detected.
  now = 240_000;
  assert.equal(guard.observe(119.7, 120), false);
  assert.equal(guard.observe(0.05, 120), true);
});

test('wall clock catches a wrap when background timeupdate events were throttled', () => {
  let now = 0;
  const guard = createLoopAdvanceGuard({ now: () => now });
  guard.start(0, 200);
  now = 50_000;
  assert.equal(guard.observe(50, 200), false);
  // The next timeupdate only arrives after the track has ended and the loop
  // is already 2 seconds into repeating; the clock is due and time moved
  // backwards, so it must still advance instead of looping again.
  now = 202_000;
  assert.equal(guard.observe(2, 200), true);

  const lateGuard = createLoopAdvanceGuard({ now: () => now });
  now = 0;
  lateGuard.start(0, 120);
  now = 119_500;
  assert.equal(lateGuard.observe(119.5, 120), false);
  now = 122_000;
  assert.equal(lateGuard.observe(2, 120), true);
});

test('inactive/reset guard ignores stale updates and supports stop', () => {
  const guard = createLoopAdvanceGuard({ now: () => 0 });
  assert.equal(guard.observe(0.1, 100), false);
  guard.start(95, 100);
  guard.stop();
  assert.equal(guard.observe(0.1, 100), false);
});


test('manual seek into the last moments still detects a wrap before the next timeupdate', () => {
  let now = 99_000;
  const guard = createLoopAdvanceGuard({ now: () => now });
  guard.start(0, 100);
  guard.observe(50, 100);
  guard.markManualSeek();
  guard.noteSeek(99.5, 100);
  now = 100_200;
  assert.equal(guard.observe(0.1, 100), true);
});

test('late pre-wrap timeupdate delivery does not hide a delayed post-wrap event', () => {
  let now = 100_000;
  const guard = createLoopAdvanceGuard({ now: () => now });
  guard.start(0, 120);
  guard.observe(100, 120);
  // A pre-wrap update is delivered very late, shifting the wall-clock estimate.
  now = 121_000;
  assert.equal(guard.observe(119, 120), false);
  now = 124_000;
  assert.equal(guard.observe(2, 120), true);
});
