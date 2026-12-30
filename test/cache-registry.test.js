import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCacheRegistry,
  cacheRegistry
} from '../src/services/cache-registry.js';

test('createCacheRegistry registers caches, deduplicates multi-tag invalidations, and aggregates stats', () => {
  const reg = createCacheRegistry();
  const mapA = new Map([['k1', 'v1'], ['k2', 'v2']]);
  const mapB = new Map([['u1', 'tok1'], ['u2', 'tok2']]);
  const clears = [];

  reg.register('cacheA', {
    tags: ['catalog', 'covers'],
    clear: () => {
      clears.push('cacheA');
      mapA.clear();
    },
    stats: () => ({ entries: mapA.size, bytes: mapA.size * 100, maxEntries: 50 })
  });

  reg.register('cacheB', {
    tags: ['auth'],
    clear: () => {
      clears.push('cacheB');
      mapB.clear();
    },
    invalidateUser: (username) => {
      mapB.delete(username);
    },
    stats: () => ({ entries: mapB.size, maxEntries: 100 })
  });

  assert.equal(reg.has('cacheA'), true);
  assert.deepEqual(reg.names(), ['cacheA', 'cacheB']);

  const statsBefore = reg.getStats();
  assert.equal(statsBefore.cacheCount, 2);
  assert.equal(statsBefore.totalEntries, 4);
  assert.equal(statsBefore.totalBytes, 200);
  assert.equal(statsBefore.caches.cacheA.entries, 2);
  assert.equal(statsBefore.caches.cacheA.bytes, 200);
  assert.equal(statsBefore.caches.cacheB.entries, 2);
  assert.equal(statsBefore.caches.cacheB.bytes, null);

  // User-scoped invalidation touches only matching user in caches that support it
  assert.equal(reg.invalidateUser('u1', { tags: ['auth'] }), 1);
  assert.equal(mapB.has('u1'), false);
  assert.equal(mapB.has('u2'), true);
  assert.equal(mapA.size, 2);

  // Multi-tag invalidation calls a cache with both tags only once
  assert.equal(reg.invalidateByTags(['catalog', 'covers']), 1);
  assert.deepEqual(clears, ['cacheA']);
  assert.equal(mapA.size, 0);
  assert.equal(mapB.size, 1);

  // Tag invalidation for auth clears cacheB
  assert.equal(reg.invalidateByTag('auth'), 1);
  assert.deepEqual(clears, ['cacheA', 'cacheB']);
  assert.equal(mapB.size, 0);

  // Unregister removes cache from stats
  assert.equal(reg.unregister('cacheA'), true);
  assert.equal(reg.has('cacheA'), false);
  assert.equal(reg.getStats().cacheCount, 1);
});

test('CacheRegistry isolates throwing clear/stats callbacks so other caches still invalidate', () => {
  const reg = createCacheRegistry();
  let healthyCleared = false;
  reg.register('broken', {
    tags: ['catalog'],
    clear: () => { throw new Error('boom'); },
    stats: () => { throw new Error('stats boom'); }
  });
  reg.register('healthy', {
    tags: ['catalog'],
    clear: () => { healthyCleared = true; },
    stats: () => ({ entries: 3, bytes: 12 })
  });

  assert.equal(reg.invalidateByTag('catalog'), 1);
  assert.equal(healthyCleared, true);

  const stats = reg.getStats();
  assert.equal(stats.totalEntries, 3);
  assert.equal(stats.totalBytes, 12);
  assert.equal(stats.caches.broken.entries, null);
});

test('core caches register into the global cacheRegistry and appear in getPerfSnapshot().caches', async () => {
  const { initDb } = await import('../src/db.js');
  initDb();
  const cacheMod = await import('../src/services/cache.js');
  const coverMod = await import('../src/services/cover.js');
  const authMod = await import('../src/middleware/auth.js');
  const perfMod = await import('../src/services/perf-metrics.js');
  await import('../src/templates/shared/cards.js');
  await import('../src/routes/library/book-media.js');
  await import('../src/flibusta-sidecar.js');
  await import('../src/services/cover-tones.js');

  for (const expectedName of [
    'pageDataCache',
    'cardHtmlCache',
    'detailsCache',
    'coverThumbCache',
    'coverTones',
    'flibustaAuthorExtras',
    'flibustaAnnotationShards',
    'flibustaSidecarCover',
    'sessionUserCache',
    'deviceBearerCache'
  ]) {
    assert.equal(cacheRegistry.has(expectedName), true, `${expectedName} should be registered`);
  }

  // Populate pageDataCache & coverThumbCache and verify tag invalidation clears them
  cacheMod.getCachedPageData('registry-test-key', () => ({ hello: 'world' }));
  coverMod.setCachedCoverThumb('registry-test-book', 'image/webp', Buffer.alloc(64, 1));
  assert.ok(coverMod.getCachedCoverThumb('registry-test-book'));

  const perf = perfMod.getPerfSnapshot();
  assert.ok(perf.caches && typeof perf.caches === 'object', 'getPerfSnapshot() exposes caches');
  assert.ok(perf.caches.cacheCount >= 9);
  assert.ok(perf.caches.totalEntries >= 2);
  assert.ok(perf.caches.totalBytes >= 64);
  assert.ok(perf.caches.caches.coverThumbCache.bytes >= 64);
  assert.ok(perf.caches.caches.pageDataCache.entries >= 1);

  cacheRegistry.invalidateByTag('covers');
  assert.equal(coverMod.getCachedCoverThumb('registry-test-book'), null, 'covers tag clears coverThumbCache');
  assert.equal(perfMod.getPerfSnapshot().caches.caches.pageDataCache.entries, 0, 'covers tag clears pageDataCache');

  // Auth tag clears auth caches without error
  cacheRegistry.invalidateByTag('auth');
  assert.equal(authMod.getDeviceBearerCacheStats().entries, 0);
});
