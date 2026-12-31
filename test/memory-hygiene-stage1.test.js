import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { SizedCache } from '../src/services/sized-cache.js';
import {
  createCacheRegistry,
  resolveRamCacheBudget,
  cacheRegistry
} from '../src/services/cache-registry.js';
import {
  resolvePressureLevel,
  applyPressureTrim,
  resetPressureTrimState
} from '../src/services/resource-pressure.js';
import {
  launchBackground,
  backgroundChildren,
  registerExternalChild,
  resolveChildRole,
  resolveChildMemoryCapMb
} from '../src/services/background-process.js';

test('SizedCache tracks hits, misses, evictions and trims oldest entries preserving MRU', () => {
  const cache = new SizedCache(10_000);
  assert.equal(cache.get('missing'), undefined);
  assert.equal(cache.misses, 1);
  assert.equal(cache.hits, 0);

  for (let i = 1; i <= 8; i++) {
    cache.set(`k${i}`, `val-${i}`, 10, 100);
  }
  assert.equal(cache.size, 8);
  // Promote k1 and k2 so they are the most recently used entries
  assert.equal(cache.get('k1'), 'val-1');
  cache.touch('k1');
  assert.equal(cache.get('k2'), 'val-2');
  cache.touch('k2');
  assert.equal(cache.hits, 2);
  assert.equal(cache.misses, 1);

  // trim(0.25) keeps floor(8 * 0.25) = 2 most recently used entries (k1 and k2)
  const evicted = cache.trim(0.25);
  assert.equal(evicted, 6);
  assert.equal(cache.size, 2);
  assert.equal(cache.evictions, 6);
  assert.equal(cache.get('k1'), 'val-1');
  assert.equal(cache.get('k2'), 'val-2');
  assert.equal(cache.get('k3'), undefined);

  // trim(1) is a no-op
  assert.equal(cache.trim(1), 0);
  assert.equal(cache.size, 2);

  // trim(0) clears all remaining entries
  assert.equal(cache.trim(0), 2);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.evictions, 8);

  const st = cache.stats();
  assert.equal(st.entries, 0);
  assert.equal(st.bytes, 0);
  assert.equal(st.maxBytes, 10_000);
  assert.equal(st.hits, 4);
  assert.equal(st.misses, 2);
  assert.equal(st.evictions, 8);
});

test('resolveRamCacheBudget scales by worker RAM, respects cluster count, and honors env overrides', () => {
  const MB = 1024 * 1024;
  const opts = {
    pctOfWorkerRam: 0.025,
    minBytes: 8 * MB,
    maxBytes: 64 * MB,
    fallbackBytes: 32 * MB,
    env: {},
    envMin: 1024
  };

  // 1 GB container: 2.5% = ~25.6 MB
  const b1g = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', { ...opts, workerCount: 1, workerMemMb: 1024 });
  assert.equal(b1g, Math.floor(1024 * MB * 0.025));

  // 256 MB tiny container: clamped to minBytes (8 MB)
  const b256m = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', { ...opts, workerCount: 1, workerMemMb: 256 });
  assert.equal(b256m, 8 * MB);

  // 16 GB host, 1 worker: clamped to maxBytes (64 MB)
  const b16g1w = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', { ...opts, workerCount: 1, workerMemMb: 16384 });
  assert.equal(b16g1w, 64 * MB);

  // 16 GB host, 4 workers: maxBytes also divided by workers (16 MB < 64 MB)
  const b16g4w = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', { ...opts, workerCount: 4, workerMemMb: 4096 });
  assert.equal(b16g4w, 16 * MB);
  assert.ok(b16g4w < b16g1w);

  // Explicit env override always wins (even below minBytes, down to envMin)
  const overridden = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', {
    ...opts,
    env: { TEST_RAM_CACHE_BYTES: '2048' },
    workerCount: 4,
    workerMemMb: 1024
  });
  assert.equal(overridden, 2048);

  // fallbackBytes used when pctOfWorkerRam is 0
  const fallback = resolveRamCacheBudget('TEST_RAM_CACHE_BYTES', {
    pctOfWorkerRam: 0,
    minBytes: 4 * MB,
    maxBytes: 64 * MB,
    fallbackBytes: 12 * MB,
    env: {},
    workerCount: 1,
    workerMemMb: 1024
  });
  assert.equal(fallback, 12 * MB);
});

test('CacheRegistry trimAll invokes trim callbacks, clears non-trimmable caches at factor 0, and aggregates hits/misses/evictions', () => {
  const reg = createCacheRegistry();
  const trimCalls = [];
  let plainCleared = 0;

  reg.register('trimmable', {
    tags: ['catalog'],
    clear: () => {},
    trim: (f) => { trimCalls.push(f); return 5; },
    stats: () => ({ entries: 10, bytes: 1000, hits: 20, misses: 4, evictions: 5 })
  });
  reg.register('plain', {
    tags: ['auth'],
    clear: () => { plainCleared++; },
    stats: () => ({ entries: 3, bytes: 300, hits: 7, misses: 2, evictions: 1 })
  });

  const stats = reg.getStats();
  assert.equal(stats.totalHits, 27);
  assert.equal(stats.totalMisses, 6);
  assert.equal(stats.totalEvictions, 6);
  assert.equal(stats.caches.trimmable.hits, 20);
  assert.equal(stats.caches.trimmable.misses, 4);
  assert.equal(stats.caches.trimmable.evictions, 5);

  // Elevated trim (0.25) calls trim() on trimmable caches only
  const r1 = reg.trimAll(0.25);
  assert.equal(r1.trimmed, 1);
  assert.equal(r1.evicted, 5);
  assert.deepEqual(trimCalls, [0.25]);
  assert.equal(plainCleared, 0);

  // Critical trim (0.0) calls trim(0) on trimmable and clear() on non-trimmable
  const r2 = reg.trimAll(0);
  assert.equal(r2.trimmed, 2);
  assert.deepEqual(trimCalls, [0.25, 0]);
  assert.equal(plainCleared, 1);
});

test('resource-pressure levels and throttled pressure trimming work as expected', () => {
  assert.equal(resolvePressureLevel(70, 100, false), 'normal');
  assert.equal(resolvePressureLevel(85, 100, false), 'elevated');
  assert.equal(resolvePressureLevel(75, 100, true), 'elevated');
  assert.equal(resolvePressureLevel(71, 100, true), 'normal');
  assert.equal(resolvePressureLevel(92, 100, false), 'critical');
  assert.equal(resolvePressureLevel(95, 100, true), 'critical');

  resetPressureTrimState();
  const calls = [];
  const fakeRegistry = {
    trimAll: (factor) => {
      calls.push(factor);
      return { trimmed: 1, evicted: 1 };
    }
  };

  // Normal does not trim
  assert.equal(applyPressureTrim('normal', { now: 1000, registry: fakeRegistry, cooldownMs: 15_000 }), null);
  assert.deepEqual(calls, []);

  // Entering elevated trims immediately with 0.25
  assert.ok(applyPressureTrim('elevated', { now: 2000, registry: fakeRegistry, cooldownMs: 15_000 }));
  assert.deepEqual(calls, [0.25]);

  // Staying elevated within cooldown is throttled
  assert.equal(applyPressureTrim('elevated', { now: 5000, registry: fakeRegistry, cooldownMs: 15_000 }), null);
  assert.deepEqual(calls, [0.25]);

  // Staying elevated past cooldown trims again
  assert.ok(applyPressureTrim('elevated', { now: 18_000, registry: fakeRegistry, cooldownMs: 15_000 }));
  assert.deepEqual(calls, [0.25, 0.25]);

  // Escalating to critical trims immediately with 0.0 even inside cooldown
  assert.ok(applyPressureTrim('critical', { now: 19_000, registry: fakeRegistry, cooldownMs: 15_000 }));
  assert.deepEqual(calls, [0.25, 0.25, 0.0]);

  // Staying critical inside cooldown is throttled
  assert.equal(applyPressureTrim('critical', { now: 22_000, registry: fakeRegistry, cooldownMs: 15_000 }), null);
  assert.deepEqual(calls, [0.25, 0.25, 0.0]);

  // Recovery to normal resets escalation tracking
  assert.equal(applyPressureTrim('normal', { now: 23_000, registry: fakeRegistry, cooldownMs: 15_000 }), null);
  assert.ok(applyPressureTrim('elevated', { now: 24_000, registry: fakeRegistry, cooldownMs: 15_000 }));
  assert.deepEqual(calls, [0.25, 0.25, 0.0, 0.25]);
  resetPressureTrimState();
});

test('wired caches expose hits/misses/evictions and respond to cacheRegistry.trimAll', async () => {
  const { initDb } = await import('../src/db.js');
  initDb();
  const cacheMod = await import('../src/services/cache.js');
  const coverMod = await import('../src/services/cover.js');
  await import('../src/services/cover-tones.js');
  await import('../src/archives.js');

  cacheMod.clearPageDataCache();
  coverMod.clearCoverThumbMemoryCache();

  for (let i = 0; i < 8; i++) {
    cacheMod.getCachedPageData(`stage1-page-${i}`, () => ({ idx: i }));
    coverMod.setCachedCoverThumb(`stage1-cover-${i}`, 'image/webp', Buffer.alloc(128, i));
  }
  assert.ok(coverMod.getCachedCoverThumb('stage1-cover-7'));
  assert.equal(coverMod.getCachedCoverThumb('stage1-cover-missing'), null);

  const before = cacheRegistry.getStats();
  assert.ok(before.caches.coverThumbCache.hits >= 1);
  assert.ok(before.caches.coverThumbCache.misses >= 1);
  assert.equal(before.caches.coverThumbCache.entries, 8);
  assert.equal(before.caches.pageDataCache.entries, 8);
  assert.ok('hits' in before.caches.coverTones);
  assert.ok('hits' in before.caches.archiveListings);

  cacheRegistry.trimAll(0.25);
  const afterTrim = cacheRegistry.getStats();
  assert.equal(afterTrim.caches.coverThumbCache.entries, 2);
  assert.equal(afterTrim.caches.pageDataCache.entries, 2);
  assert.ok(afterTrim.caches.coverThumbCache.evictions >= 6);

  cacheRegistry.trimAll(0);
  const afterClear = cacheRegistry.getStats();
  assert.equal(afterClear.caches.coverThumbCache.entries, 0);
  assert.equal(afterClear.caches.pageDataCache.entries, 0);
});

test('idle trim keeps recent pages and allows the page cache to grow again', async (t) => {
  const cache = await import('../src/services/cache.js');
  const stats = () => cacheRegistry.getStats().caches.pageDataCache;
  cache.clearPageDataCache();
  t.after(() => cache.clearPageDataCache());
  const mib = 1024 * 1024;
  const page = i => cache.getCachedPageData('idle-' + i, () => Buffer.alloc(mib, i));
  for (let i = 0; i < 18; i++) page(i);
  const recent = page(17);
  const before = stats();
  cache.trimIdlePages();
  const after = stats();
  assert.ok(after.bytes <= 16 * mib);
  assert.equal(after.maxBytes, before.maxBytes);
  assert.equal(page(17), recent);
  if (before.bytes > 16 * mib) {
    page(18);
    assert.ok(stats().bytes > after.bytes);
  }
});

test('background-process computes per-role V8 caps, passes INPX_CHILD_ROLE & --max-old-space-size, and tracks external children', async (t) => {
  assert.equal(resolveChildRole('file:///app/src/services/db-maintenance-worker.js'), 'db-maintenance');
  assert.equal(resolveChildRole('file:///app/src/services/active-books-projection-worker.js'), 'projection');
  assert.equal(resolveChildRole('file:///app/src/services/catalog-counts-worker.js'), 'counts');
  assert.equal(resolveChildRole('file:///app/src/services/index-process.js'), 'index');
  assert.equal(resolveChildRole('file:///app/src/services/book-write-process.js'), 'book-write');
  assert.equal(resolveChildRole('file:///app/src/services/other.js', 'custom-role'), 'custom-role');

  assert.equal(resolveChildMemoryCapMb('db-maintenance', 4096), 128);
  assert.equal(resolveChildMemoryCapMb('projection', 4096), 160);
  assert.equal(resolveChildMemoryCapMb('counts', 4096), 160);
  assert.equal(resolveChildMemoryCapMb('index', 512), 192);
  assert.equal(resolveChildMemoryCapMb('index', 1024), 358);
  assert.equal(resolveChildMemoryCapMb('book-write', 4096), 384);
  assert.equal(resolveChildMemoryCapMb('db-maintenance', 4096, 200), 200);

  // Spawn a real tiny probe script via launchBackground and verify env + execArgv
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-bg-role-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const probeFile = path.join(tmpDir, 'probe-worker.mjs');
  fs.writeFileSync(
    probeFile,
    `process.send({ role: process.env.INPX_CHILD_ROLE, execArgv: process.execArgv }); process.exit(0);\n`,
    'utf8'
  );

  const child = launchBackground(probeFile, [], { role: 'db-maintenance', maxOldSpaceMb: 144 });
  const [msg] = await once(child, 'message');
  await once(child, 'close');
  assert.equal(msg.role, 'db-maintenance');
  assert.ok(msg.execArgv.includes('--max-old-space-size=144'), `expected cap flag in ${JSON.stringify(msg.execArgv)}`);

  // registerExternalChild tracks and cleans up on exit
  const fakeChild = Object.assign(new EventEmitter(), { pid: 999999 });
  registerExternalChild(fakeChild, '7z-test');
  assert.ok(backgroundChildren().some((c) => c.pid === 999999 && c.name === '7z-test'));
  fakeChild.emit('exit', 0);
  assert.ok(!backgroundChildren().some((c) => c.pid === 999999));
});

test('resolveSqlitePragmas caps child process SQLite cache_size and disables mmap', async () => {
  const { resolveSqlitePragmas } = await import('../src/db.js');

  const httpNormal = resolveSqlitePragmas({
    totalMemMb: 4096,
    sqliteCacheSizeMb: 128,
    sqliteMmapSizeMb: 256,
    childRole: ''
  });
  assert.equal(httpNormal.cacheSizeKb, 128 * 1024);
  assert.equal(httpNormal.mmapSize, 256 * 1024 * 1024);
  assert.equal(httpNormal.tempStore, 'MEMORY');

  const childLowMem = resolveSqlitePragmas({
    totalMemMb: 2048,
    sqliteCacheSizeMb: 64,
    sqliteMmapSizeMb: 256,
    childRole: 'index'
  });
  assert.equal(childLowMem.cacheSizeKb, 8 * 1024);
  assert.equal(childLowMem.mmapSize, 0);
  assert.equal(childLowMem.tempStore, 'FILE');

  const childHighMem = resolveSqlitePragmas({
    totalMemMb: 8192,
    sqliteCacheSizeMb: 256,
    sqliteMmapSizeMb: 512,
    childRole: 'counts'
  });
  assert.equal(childHighMem.cacheSizeKb, 16 * 1024);
  assert.equal(childHighMem.mmapSize, 0);
  assert.equal(childHighMem.tempStore, 'MEMORY');
});

test('db-maintenance worker retires after idle timeout and respawns cleanly on next job', async (t) => {
  const { initDb } = await import('../src/db.js');
  const {
    runDbMaintenance,
    stopDbMaintenance,
    setDbMaintenanceIdleTimeoutMs,
    isDbMaintenanceWorkerRunning
  } = await import('../src/services/db-maintenance.js');
  initDb();
  t.after(() => {
    setDbMaintenanceIdleTimeoutMs(undefined);
    stopDbMaintenance();
  });

  setDbMaintenanceIdleTimeoutMs(150);
  const first = await runDbMaintenance('stats');
  assert.equal(typeof first.totalBooks, 'number');
  assert.equal(isDbMaintenanceWorkerRunning(), true);

  // Wait for idle retirement
  const deadline = Date.now() + 2000;
  while (isDbMaintenanceWorkerRunning() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(isDbMaintenanceWorkerRunning(), false, 'idle db-maintenance worker should retire after timeout');

  // Next job must respawn cleanly
  const second = await runDbMaintenance('stats');
  assert.equal(typeof second.totalBooks, 'number');
  assert.equal(isDbMaintenanceWorkerRunning(), true);
});
