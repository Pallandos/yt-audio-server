import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  planCacheEviction,
  pruneCacheDir,
} from '../src/util/cache.js';

test('planCacheEviction removes expired and oldest files over the limit', () => {
  const now = 1_000_000;
  const plan = planCacheEviction(
    [
      { name: 'old.mp3', size: 100, mtimeMs: now - 5000 },
      { name: 'a.mp3', size: 100, mtimeMs: now - 100 },
      { name: 'b.mp3', size: 100, mtimeMs: now - 200 },
      { name: 'c.mp3', size: 100, mtimeMs: now - 300 },
    ],
    { maxBytes: 150, maxAgeMs: 1000, now },
  );
  assert.deepEqual(plan.removeExpired, ['old.mp3']);
  // b and c are older than a, so they are evicted to get under 150 bytes.
  assert.deepEqual(plan.removeOversize.sort(), ['b.mp3', 'c.mp3']);
  assert.equal(plan.remainingBytes, 100);
});

test('pruneCacheDir deletes expired/oversized mp3 files and stale temp files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-audio-cache-'));
  try {
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, 'a.mp3'), Buffer.alloc(100, 1));
    writeFileSync(join(dir, 'b.mp3'), Buffer.alloc(100, 2));
    writeFileSync(join(dir, 'c.mp3'), Buffer.alloc(100, 3));
    writeFileSync(join(dir, 'stale.mp3.123.part'), 'partial');
    writeFileSync(join(dir, 'keep.txt'), 'ignore me');
    const old = new Date(Date.now() - 10_000);
    const veryOld = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(dir, 'a.mp3'), old, old);
    utimesSync(join(dir, 'b.mp3'), old, old);
    utimesSync(join(dir, 'stale.mp3.123.part'), veryOld, veryOld);

    const result = pruneCacheDir(dir, {
      maxBytes: 150,
      maxAgeMs: 60_000,
      now: Date.now(),
    });
    assert.equal(result.removed, 3); // a.mp3, b.mp3 and stale part
    assert.equal(statSync(join(dir, 'c.mp3')).size, 100);
    assert.equal(statSync(join(dir, 'keep.txt')).size, 9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
