import test from 'node:test';
import assert from 'node:assert/strict';

process.env.COVER_THUMB_CACHE_MAX_BYTES = '1024';

test('cover thumbnail memory cache enforces a byte budget with LRU eviction', async () => {
  const cover = await import('../src/services/cover.js');
  const { initDb } = await import('../src/db.js');
  initDb();
  cover.clearCoverThumbMemoryCache();
  assert.equal(cover.getCoverThumbMemoryCacheStats().maxBytes, 1024);
  const buf = (n) => Buffer.alloc(n, 7);

  cover.setCachedCoverThumb('a', 'image/webp', buf(600));
  cover.setCachedCoverThumb('b', 'image/webp', buf(600));
  assert.equal(cover.getCachedCoverThumb('a'), null, 'the oldest entry is evicted to stay under the byte budget');
  assert.equal(cover.getCachedCoverThumb('b')?.data?.length, 600);
  assert.ok(cover.getCoverThumbMemoryCacheStats().bytes <= 1024);

  // get() promotes b to most-recently-used; adding c + d then evicts c, not b.
  cover.setCachedCoverThumb('c', 'image/webp', buf(400));
  assert.equal(cover.getCachedCoverThumb('b')?.data?.length, 600);
  cover.setCachedCoverThumb('d', 'image/webp', buf(100));
  assert.equal(cover.getCachedCoverThumb('c'), null, 'eviction follows LRU order, not just insertion order');
  assert.ok(cover.getCachedCoverThumb('b'));
  assert.ok(cover.getCachedCoverThumb('d'));

  // An orig-size cover bigger than the whole budget is skipped rather than emptying the cache.
  const before = cover.getCoverThumbMemoryCacheStats();
  cover.setCachedCoverThumb('huge', 'image/jpeg', buf(2048));
  assert.equal(cover.getCachedCoverThumb('huge'), null);
  assert.deepEqual(cover.getCoverThumbMemoryCacheStats(), before);
  assert.ok(cover.getCoverThumbMemoryCacheStats().bytes <= 1024);

  // Invalidating a cached thumbnail must also give its bytes back to the budget.
  cover.invalidateCoverThumbCaches('b');
  assert.equal(cover.getCoverThumbMemoryCacheStats().bytes, 100, 'only d (100 bytes) remains after invalidating b');
  cover.setCachedCoverThumb('e', 'image/webp', buf(600));
  assert.ok(cover.getCachedCoverThumb('e'), 'a new entry still fits after invalidation returned b bytes');
  assert.equal(cover.getCoverThumbMemoryCacheStats().entries, 2);
});
