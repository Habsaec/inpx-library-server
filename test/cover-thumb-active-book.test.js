import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { initDb, db } from '../src/db.js';
import { registerBookMediaRoutes } from '../src/routes/library/book-media.js';
import {
  coverThumbGeneration, cacheGeneratedCoverThumb, coverThumbCacheKey, setCachedCoverThumb, getCachedCoverThumb,
  setDiskCachedCoverThumb, getDiskCachedCoverThumb,
  clearCoverThumbMemoryCache, clearCoverThumbDiskCache, invalidateCoverThumbCaches, invalidateCoverThumbCachesMany
} from '../src/services/cover.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BOOKS = [];
const SOURCES = [8801, 8802, 8803, 8804];

function insertBook(id, sourceId, { enabled = 1, deleted = 0 } = {}) {
  db.prepare('INSERT OR REPLACE INTO sources (id, name, type, path, enabled) VALUES (?, ?, ?, ?, ?)')
    .run(sourceId, `cover-thumb-28-source-${sourceId}`, 'folder', `/tmp/cover-thumb-28-${sourceId}`, enabled);
  db.prepare(`INSERT OR REPLACE INTO books (
      id, title, authors, file_name, archive_name, size, lib_id, deleted, ext, lang, source_id
    ) VALUES (?, ?, '', ?, '', 10, ?, ?, 'fb2', 'en', ?)`)
    .run(id, `Cover ${id}`, `cover-${sourceId}.fb2`, id, deleted, sourceId);
  BOOKS.push(id);
}

async function seedCaches(bookId, memoryBytes = 'memory-thumb') {
  const key = coverThumbCacheKey(bookId);
  setCachedCoverThumb(key, 'image/webp', Buffer.from(memoryBytes));
  setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('disk-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(key))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(key))?.data?.toString(), 'disk-thumb', 'disk cache seeded');
  return key;
}

test('cover-thumb checks canonical active book before serving cached memory/disk bytes', async (t) => {
  initDb();
  const app = express();
  app.use((req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; next(); });
  registerBookMediaRoutes(app, { renderReader: () => '<html></html>', resolveAuthorNameLoose: () => null });
  app.use((err, _req, res, _next) => res.status(500).send(String(err?.stack || err)));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const id of BOOKS) invalidateCoverThumbCaches(id);
    for (const id of BOOKS) db.prepare('DELETE FROM books WHERE id = ?').run(id);
    for (const id of SOURCES) db.prepare('DELETE FROM sources WHERE id = ?').run(id);
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const thumbUrl = (id) => `${base}/api/books/${encodeURIComponent(id)}/cover-thumb`;

  try {
    // 1. Deleted book: memory cache then cleared memory + existing disk cache must both be bypassed.
    const goneId = 'cover28-gone';
    insertBook(goneId, SOURCES[0]);
    await seedCaches(goneId);
    let res = await fetch(thumbUrl(goneId));
    assert.equal(res.status, 200, 'existing book serves the cached thumb');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'memory-thumb');
    db.prepare('DELETE FROM books WHERE id = ?').run(goneId);
    res = await fetch(thumbUrl(goneId));
    assert.equal(res.status, 404, 'deleted book must not be served from the memory thumbnail cache');
    await res.arrayBuffer();
    clearCoverThumbMemoryCache();
    res = await fetch(thumbUrl(goneId));
    assert.equal(res.status, 404, 'deleted book must not be served from the disk thumbnail cache');
    await res.arrayBuffer();

    // 2. Disabled source hides the book from active_books even though caches are warm.
    const hiddenId = 'cover28-hidden';
    insertBook(hiddenId, SOURCES[1]);
    await seedCaches(hiddenId);
    res = await fetch(thumbUrl(hiddenId));
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(SOURCES[1]);
    res = await fetch(thumbUrl(hiddenId));
    assert.equal(res.status, 404, 'disabled-source book must not be served from the memory cache');
    await res.arrayBuffer();
    clearCoverThumbMemoryCache();
    res = await fetch(thumbUrl(hiddenId));
    assert.equal(res.status, 404, 'disabled-source book must not be served from the disk cache');
    await res.arrayBuffer();

    // 3. Soft-deleted book (deleted=1) is hidden by active_books.
    const deletedId = 'cover28-deleted';
    insertBook(deletedId, SOURCES[2], { deleted: 1 });
    await seedCaches(deletedId);
    res = await fetch(thumbUrl(deletedId));
    assert.equal(res.status, 404, 'deleted=1 book is not served from cache');
    await res.arrayBuffer();

    // 4. Legacy U+FFFD URL for a NUL-scoped book canonicalizes before the cache lookup.
    const canonicalId = 'cover28\u0000scoped';
    insertBook(canonicalId, SOURCES[3]);
    const canonicalKey = await seedCaches(canonicalId, 'canonical-memory-thumb');
    const legacyId = canonicalId.replace(/\0/g, '\uFFFD');
    res = await fetch(thumbUrl(legacyId));
    assert.equal(res.status, 200, 'legacy U+FFFD URL reaches the canonical cached book');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'canonical-memory-thumb');
    assert.ok(getCachedCoverThumb(canonicalKey)?.data?.length, 'canonical key still cached');
  } finally {
    for (const id of BOOKS) invalidateCoverThumbCaches(id);
  }
});

test('large non-global cover invalidation removes only supplied ids from disk cache', async (t) => {
  initDb();
  t.after(async () => {
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });
  const keepKey = coverThumbCacheKey('cover86-keep');
  const dropKey = coverThumbCacheKey('cover86-drop-0');
  setDiskCachedCoverThumb(keepKey, 'image/webp', Buffer.from('keep-thumb'));
  setDiskCachedCoverThumb(dropKey, 'image/webp', Buffer.from('drop-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(keepKey))?.data?.length && (await getDiskCachedCoverThumb(dropKey))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(keepKey))?.data?.toString(), 'keep-thumb');
  const ids = Array.from({ length: 1001 }, (_, i) => `cover86-drop-${i}`);
  setCachedCoverThumb(dropKey, 'image/webp', Buffer.from('drop-mem'));
  const done = invalidateCoverThumbCachesMany(ids, { clearGlobalDiskDir: false });
  assert.equal(getCachedCoverThumb(dropKey), null, 'supplied id memory thumb removed synchronously');
  await done;
  assert.equal(await getDiskCachedCoverThumb(dropKey), null, 'supplied id disk thumb removed');
  assert.equal((await getDiskCachedCoverThumb(keepKey))?.data?.toString(), 'keep-thumb', 'unrelated source thumb survives');
});

test('large non-global cover invalidation hides stale disk thumbs while async removal is in flight', async (t) => {
  initDb();
  t.after(async () => {
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });
  const ids = Array.from({ length: 1001 }, (_, i) => `cover88-drop-${i}`);
  const staleKey = coverThumbCacheKey(ids[ids.length - 1]);
  setDiskCachedCoverThumb(staleKey, 'image/webp', Buffer.from('stale-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(staleKey))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(staleKey))?.data?.toString(), 'stale-thumb');

  const done = invalidateCoverThumbCachesMany(ids, { clearGlobalDiskDir: false });
  assert.equal(
    await getDiskCachedCoverThumb(staleKey),
    null,
    'a read after invalidation must not repopulate memory from the old disk thumbnail while unlink is pending'
  );
  await done;
  assert.equal(await getDiskCachedCoverThumb(staleKey), null, 'stale disk thumbnail is removed after invalidation completes');

  setDiskCachedCoverThumb(staleKey, 'image/webp', Buffer.from('fresh-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(staleKey))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(staleKey))?.data?.toString(), 'fresh-thumb', 'new writes succeed after invalidation');
});

test('large global cover invalidation clears disk cache asynchronously and allows new writes', async (t) => {
  initDb();
  t.after(async () => {
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });
  const oldKey = coverThumbCacheKey('cover87-old-0');
  setDiskCachedCoverThumb(oldKey, 'image/webp', Buffer.from('old-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(oldKey))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(oldKey))?.data?.toString(), 'old-thumb');

  const ids = Array.from({ length: 1001 }, (_, i) => `cover87-old-${i}`);
  setCachedCoverThumb(oldKey, 'image/webp', Buffer.from('old-mem'));
  const done = invalidateCoverThumbCachesMany(ids, { clearGlobalDiskDir: true });
  assert.equal(getCachedCoverThumb(oldKey), null, 'memory thumb cleared synchronously');
  await done;
  assert.equal(await getDiskCachedCoverThumb(oldKey), null, 'old disk thumb removed');

  const freshKey = coverThumbCacheKey('cover87-fresh');
  setDiskCachedCoverThumb(freshKey, 'image/webp', Buffer.from('fresh-thumb'));
  for (let i = 0; i < 100; i += 1) {
    if ((await getDiskCachedCoverThumb(freshKey))?.data?.length) break;
    await sleep(10);
  }
  assert.equal((await getDiskCachedCoverThumb(freshKey))?.data?.toString(), 'fresh-thumb', 'new writes succeed after global invalidation');
});

test('deferred cover thumb writes are dropped if a subsequent invalidation or clear runs before flush', async (t) => {
  initDb();
  t.after(async () => {
    clearCoverThumbMemoryCache();
    await clearCoverThumbDiskCache();
  });

  const bookId = 'cover-deferred-purge-1';
  const key = coverThumbCacheKey(bookId);

  const inv1 = invalidateCoverThumbCachesMany([bookId]);
  setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('stale-deferred-1'));
  const inv2 = invalidateCoverThumbCachesMany([bookId]);
  await Promise.all([inv1, inv2]);
  await sleep(25);
  assert.equal(
    await getDiskCachedCoverThumb(key),
    null,
    'deferred write queued before second invalidation must not be flushed to disk'
  );

  const inv3 = invalidateCoverThumbCachesMany([bookId]);
  setDiskCachedCoverThumb(key, 'image/webp', Buffer.from('stale-deferred-2'));
  const cleared = clearCoverThumbDiskCache();
  await Promise.all([inv3, cleared]);
  await sleep(25);
  assert.equal(
    await getDiskCachedCoverThumb(key),
    null,
    'deferred write queued before clearCoverThumbDiskCache must not be flushed to disk'
  );
});

test('parallel thumbnail reads share one slow open and pre-invalidation work cannot refill the cache', async t => {
  const key = coverThumbCacheKey('slow-thumb');
  const data = Buffer.from('one snapshot');
  const version = coverThumbGeneration();
  const etag = await setDiskCachedCoverThumb(key, 'image/webp', data);
  const open = fs.promises.open;
  const spy = t.mock.method(fs.promises, 'open', async (...args) => {
    await sleep(30);
    return open(...args);
  });
  const reads = await Promise.all(Array.from({ length: 32 }, () => getDiskCachedCoverThumb(key)));
  assert.equal(spy.mock.callCount(), 1);
  for (const result of reads) assert.deepEqual(result.data, data);
  const [conditional, duplicate, full] = await Promise.all([
    getDiskCachedCoverThumb(key, { ifNoneMatch: etag }),
    getDiskCachedCoverThumb(key, { ifNoneMatch: etag }), getDiskCachedCoverThumb(key)
  ]);
  assert.equal(spy.mock.callCount(), 3);
  assert.equal(duplicate.notModified, true);
  assert.equal(conditional.notModified, true);
  assert.deepEqual(full.data, data);
  const pending = getDiskCachedCoverThumb(key);
  await invalidateCoverThumbCaches('slow-thumb');
  assert.equal(await pending, null);
  await cacheGeneratedCoverThumb(key, 'image/webp', data, false, version);
  assert.equal(await getDiskCachedCoverThumb(key), null);
  assert.ok(!getCachedCoverThumb(key));
});
