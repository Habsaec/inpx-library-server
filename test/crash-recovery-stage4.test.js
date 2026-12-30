/**
 * Stage 4 tests:
 *  1. File/DB atomicity, extended book_swaps journal, rename outside SQLite tx,
 *     stagedHash fallback recovery, expired swap tmpPath cleanup, no DB-before-disk divergence.
 *  2. Orphaned inpx-member-* / inpx-edit-* temp GC & periodic pending book_swaps recovery.
 *  3. Targeted `book-edited` cluster IPC invalidation (without restarting scheduler or evicting read caches).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import express from 'express';
import { initDb, db } from '../src/db.js';
import { getBookById } from '../src/inpx.js';
import {
  beginSwap,
  finishSwap,
  hashFile,
  fsyncDirBestEffort,
  recoverBookSwaps
} from '../src/services/book-swap.js';
import { startBookWrite, editBookFile, bookWriteStatus, recoverBookFileSwaps } from '../src/services/book-file-edit.js';
import { gcOrphanedEditTempEntries, runPendingBookSwapRecovery } from '../src/services/scheduler.js';
import { broadcastBookEdited, createClusterIpcMessageHandler } from '../src/services/cluster-ipc.js';
import { detailsCache, invalidateBookDetails } from '../src/routes/library/book-media.js';
import { getCachedPageData } from '../src/services/cache.js';
import { setCachedCoverThumb, getCachedCoverThumb, coverThumbCacheKey, coverCacheId } from '../src/services/cover.js';
import { registerLibraryPersonalRoutes } from '../src/routes/library/personal.js';

const BASE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Stage</first-name><last-name>Four</last-name></author>
      <book-title>Original Title</book-title>
      <lang>en</lang>
    </title-info>
  </description>
  <body><section><p>Hello Stage 4</p></section></body>
</FictionBook>`;

function seedLooseBook(sourceId, bookId, folder, fileBase = 'stage4-book', content = BASE_FB2) {
  const file = path.join(folder, `${fileBase}.fb2`);
  fs.writeFileSync(file, content, 'utf8');
  db.prepare('DELETE FROM book_swaps').run();
  db.prepare('DELETE FROM book_file_writes WHERE book_id = ?').run(bookId);
  db.prepare('DELETE FROM book_metadata_overrides WHERE book_id = ?').run(bookId);
  db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
  db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
  db.prepare(`INSERT INTO sources (id, name, type, path, enabled) VALUES (?, 'stage4-src', 'folder', ?, 1)`)
    .run(sourceId, folder);
  db.prepare(`
    INSERT INTO books (
      id, title, authors, genres, series, series_no, title_sort, author_sort, series_sort, series_index,
      title_search, authors_search, series_search, genres_search, keywords_search,
      file_name, archive_name, size, lib_id, deleted, ext, date, lang, keywords, lib_rate, source_id
    ) VALUES (?, 'Original Title', 'Four,Stage', 'sf', '', '', 'original title', 'four stage', '', 0,
      'original title', 'four stage', '', 'sf', '', ?, '', ?, 's4-1', 0, 'fb2', '2026-01-01', 'en', '', 0, ?)
  `).run(bookId, fileBase, Buffer.byteLength(content), sourceId);
  return file;
}

test('startBookWrite defers DB metadata mutation until file swap succeeds (no DB-before-disk divergence)', async (t) => {
  initDb();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stage4-defer-'));
  const sourceId = 841;
  const bookId = 'stage4-defer-book';
  const file = seedLooseBook(sourceId, bookId, folder);
  t.after(() => {
    db.prepare('DELETE FROM book_swaps').run();
    db.prepare('DELETE FROM book_file_writes WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM book_metadata_overrides WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  // 1. Failing write (corrupt FB2) must leave DB metadata untouched
  fs.writeFileSync(file, 'not-valid-xml-at-all', 'utf8');
  const book = getBookById(bookId);
  const failedJob = startBookWrite(book, {
    title: 'Must Not Leak Into DB',
    authors: 'Four,Stage',
    genres: 'sf',
    series: [],
    seriesNo: [],
    lang: 'en',
    date: '2026',
    keywords: '',
    libRate: ''
  }, 'admin');
  // Immediately after startBookWrite, DB still has original title
  assert.equal(getBookById(bookId).title, 'Original Title');
  await assert.rejects(failedJob.task);
  assert.equal(getBookById(bookId).title, 'Original Title', 'failed background write must not mutate DB');
  assert.equal(bookWriteStatus('admin', { id: failedJob.id }).done, true);

  // 2. Restore valid FB2 and run background write -> DB updates only after swap succeeds
  fs.writeFileSync(file, BASE_FB2, 'utf8');
  const okJob = startBookWrite(getBookById(bookId), {
    title: 'Atomic Committed Title',
    authors: 'Four,Stage',
    genres: 'sf',
    series: [],
    seriesNo: [],
    lang: 'en',
    date: '2026',
    keywords: '',
    libRate: ''
  }, 'admin');
  assert.equal(getBookById(bookId).title, 'Original Title', 'DB stays unchanged while background write is queued');
  await okJob.task;
  assert.equal(getBookById(bookId).title, 'Atomic Committed Title');
  assert.equal(bookWriteStatus('admin', { id: okJob.id }).stage, 'written');
  assert.match(fs.readFileSync(file, 'utf8'), /<book-title>Atomic Committed Title<\/book-title>/);
});

test('finishSwap persists state=swapping and executes renameSync outside SQLite IMMEDIATE transaction', async (t) => {
  initDb();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stage4-tx-'));
  const sourceId = 842;
  const bookId = 'stage4-tx-book';
  const file = seedLooseBook(sourceId, bookId, folder);
  t.after(() => {
    db.prepare('DELETE FROM book_swaps').run();
    db.prepare('DELETE FROM book_metadata_overrides WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const updatedFb2 = BASE_FB2.replace('Original Title', 'Outside Tx Title');
  const tmpPath = path.join(folder, '.stage4-swap.tmp');
  fs.writeFileSync(tmpPath, updatedFb2, 'utf8');
  const stagedStat = fs.lstatSync(tmpPath);
  const stagedHash = await hashFile(tmpPath);

  const pendingFields = {
    title: 'Outside Tx Title',
    authors: 'Four,Stage',
    genres: 'sf',
    series: [],
    seriesNo: [],
    lang: 'en',
    date: '2026',
    keywords: '',
    libRate: ''
  };

  const token = beginSwap(bookId, file, stagedStat, Buffer.byteLength(updatedFb2), pendingFields, null, {
    tmpPath,
    stagedHash
  });

  const storedBefore = JSON.parse(db.prepare('SELECT intent FROM book_swaps WHERE token = ?').get(token).intent);
  assert.equal(storedBefore.state, 'staged');
  assert.equal(storedBefore.tmpPath, tmpPath);
  assert.equal(storedBefore.stagedHash, stagedHash);
  assert.ok(storedBefore.stagedIdentity);
  assert.equal(storedBefore.pendingFields.title, 'Outside Tx Title');

  let inTxDuringRename = null;
  let stateDuringRename = null;
  const origRename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    if (dest === file) {
      inTxDuringRename = db.inTransaction;
      const row = db.prepare('SELECT intent FROM book_swaps WHERE token = ?').get(token);
      stateDuringRename = row ? JSON.parse(row.intent).state : null;
    }
    return origRename(src, dest);
  };
  syncBuiltinESMExports();
  try {
    finishSwap({
      token,
      bookId,
      file,
      tmpPath,
      size: Buffer.byteLength(updatedFb2),
      pendingFields
    });
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }

  assert.equal(inTxDuringRename, false, 'renameSync must run OUTSIDE any SQLite transaction');
  assert.equal(stateDuringRename, 'swapping', 'book_swaps row must be persisted with state=swapping before rename');
  assert.equal(db.prepare('SELECT 1 FROM book_swaps WHERE token = ?').get(token), undefined, 'book_swaps row deleted after commit');
  assert.equal(getBookById(bookId).title, 'Outside Tx Title');
  assert.equal(getBookById(bookId).size, Buffer.byteLength(updatedFb2));

  // Best-effort dir fsync must never throw on Windows/SMB/FUSE
  assert.doesNotThrow(() => fsyncDirBestEffort(folder));
});

test('recoverBookSwaps recovers via stagedHash fallback when inode/mtime changes, invalidates caches, and cleans expired tmpPath', async (t) => {
  initDb();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stage4-recover-'));
  const sourceId = 843;
  const bookId = 'stage4-recover-book';
  const file = seedLooseBook(sourceId, bookId, folder);
  t.after(() => {
    db.prepare('DELETE FROM book_swaps').run();
    db.prepare('DELETE FROM book_file_writes WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM book_metadata_overrides WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  // 1. Simulate a rename where inode/mtime changed (e.g. SMB/FUSE/overlayfs copy-up)
  const newContent = BASE_FB2.replace('Original Title', 'Recovered Via Hash');
  const tmpPath = path.join(folder, '.hash-recovery.tmp');
  fs.writeFileSync(tmpPath, newContent, 'utf8');
  const stagedStat = fs.lstatSync(tmpPath);
  const stagedHash = await hashFile(tmpPath);
  const jobId = 'stage4-job-1';
  db.prepare("INSERT INTO book_file_writes(id, book_id, actor, stage, done, touched) VALUES (?, ?, 'admin', 'saving', 0, ?)")
    .run(jobId, bookId, Date.now());

  const token = beginSwap(bookId, file, stagedStat, Buffer.byteLength(newContent), {
    title: 'Recovered Via Hash',
    authors: 'Four,Stage',
    genres: 'sf',
    series: [],
    seriesNo: [],
    lang: 'en',
    date: '2026',
    keywords: '',
    libRate: ''
  }, jobId, { tmpPath, stagedHash });

  // Overwrite target file with identical content (different inode + different mtime than tmpPath)
  fs.writeFileSync(file, newContent, 'utf8');
  const shifted = new Date(Date.now() + 10_000);
  fs.utimesSync(file, shifted, shifted);

  // Seed caches that recovery must invalidate
  detailsCache.set(bookId, { title: 'Stale', annotation: 'Old', annotationResolved: true }, 100);
  const coverKey = coverThumbCacheKey(coverCacheId(bookId), false);
  setCachedCoverThumb(coverKey, 'image/webp', Buffer.from('stale-thumb'));
  let pageComputeCount = 0;
  getCachedPageData('stage4:test-page', () => (++pageComputeCount), 60_000);
  assert.equal(pageComputeCount, 1);

  const recovered = await recoverBookFileSwaps();
  assert.equal(recovered, 1, 'recoverBookSwaps should match via stagedHash fallback');
  assert.equal(getBookById(bookId).title, 'Recovered Via Hash');
  assert.equal(bookWriteStatus('admin', { id: jobId }).stage, 'written');
  assert.equal(bookWriteStatus('admin', { id: jobId }).done, true);
  assert.equal(db.prepare('SELECT 1 FROM book_swaps WHERE token = ?').get(token), undefined);
  assert.equal(fs.existsSync(tmpPath), false, 'residual tmpPath cleaned up after recovery');
  assert.equal(detailsCache.get(bookId), undefined, 'detailsCache invalidated on recovery');
  assert.equal(getCachedCoverThumb(coverKey), null, 'coverThumbCache invalidated on recovery');
  getCachedPageData('stage4:test-page', () => (++pageComputeCount), 60_000);
  assert.equal(pageComputeCount, 2, 'pageDataCache invalidated on recovery');

  // 2. Expired unmatched swap intent safely unlinks orphaned tmpPath and removes book_swaps row
  const orphanTmp = path.join(folder, '.orphan-expired.tmp');
  fs.writeFileSync(orphanTmp, BASE_FB2.replace('Original Title', 'Unapplied Draft'), 'utf8');
  const orphanStat = fs.lstatSync(orphanTmp);
  const orphanHash = await hashFile(orphanTmp);
  const orphanToken = beginSwap(bookId, file, orphanStat, orphanStat.size, {
    title: 'Unapplied Draft',
    authors: 'Four,Stage',
    genres: 'sf',
    series: [],
    seriesNo: [],
    lang: 'en',
    date: '2026',
    keywords: '',
    libRate: ''
  }, null, { tmpPath: orphanTmp, stagedHash: orphanHash });
  // Backdate created past 120s lease
  db.prepare('UPDATE book_swaps SET created = ? WHERE token = ?').run(Date.now() - 180_000, orphanToken);

  const recovered2 = await recoverBookSwaps(async (_b, f) => fsp.lstat(f), { leaseMs: 120_000 });
  assert.equal(recovered2, 0);
  assert.equal(fs.existsSync(orphanTmp), false, 'expired orphaned tmpPath must be unlinked');
  assert.equal(db.prepare('SELECT 1 FROM book_swaps WHERE token = ?').get(orphanToken), undefined);
  assert.equal(getBookById(bookId).title, 'Recovered Via Hash', 'catalog unchanged on expired unconfirmed swap');
});

test('gcOrphanedEditTempEntries removes old inpx-member-* and inpx-edit-* entries and preserves fresh/foreign ones', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stage4-tempgc-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const oldMember = path.join(baseDir, 'inpx-member-old123');
  const oldEdit = path.join(baseDir, 'inpx-edit-old456');
  const freshMember = path.join(baseDir, 'inpx-member-fresh789');
  const foreignDir = path.join(baseDir, 'unrelated-dir');
  for (const dir of [oldMember, oldEdit, freshMember, foreignDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'file.tmp'), 'data');
  }
  const now = Date.now();
  const twoHoursAgo = new Date(now - 2 * 60 * 60_000);
  const tenMinAgo = new Date(now - 10 * 60_000);
  fs.utimesSync(oldMember, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(oldEdit, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(foreignDir, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(freshMember, tenMinAgo, tenMinAgo);

  const result = await gcOrphanedEditTempEntries({ baseDir, now, maxAgeMs: 60 * 60_000 });
  assert.equal(result.removed, 2);
  assert.equal(fs.existsSync(oldMember), false, 'old inpx-member-* removed');
  assert.equal(fs.existsSync(oldEdit), false, 'old inpx-edit-* removed');
  assert.equal(fs.existsSync(freshMember), true, 'fresh inpx-member-* preserved');
  assert.equal(fs.existsSync(foreignDir), true, 'foreign directory preserved');
});

test('runPendingBookSwapRecovery skips when empty and retries when pending book_swaps rows exist', async () => {
  initDb();
  let calls = 0;
  const idle = await runPendingBookSwapRecovery({
    hasPendingFn: () => false,
    recoverFn: async () => { calls++; return 0; }
  });
  assert.equal(idle.pending, false);
  assert.equal(calls, 0);

  let pending = true;
  const retried = await runPendingBookSwapRecovery({
    hasPendingFn: () => pending,
    recoverFn: async () => {
      calls++;
      pending = false;
      return 1;
    }
  });
  assert.equal(retried.pending, true);
  assert.equal(retried.recovered, 1);
  assert.equal(retried.remaining, false);
  assert.equal(calls, 1);
});

test('targeted book-edited cluster IPC invalidates book caches without restarting scheduler or evicting read caches', () => {
  const sent = [];
  const fakeProcess = {
    connected: true,
    send(msg, cb) {
      sent.push(msg);
      if (cb) cb();
    }
  };

  assert.equal(
    broadcastBookEdited({ bookId: 'b-1', file: '/lib/a.zip' }, { isWorker: true, targetProcess: fakeProcess }),
    true
  );
  assert.deepEqual(sent, [{ type: 'book-edited', bookId: 'b-1', file: '/lib/a.zip' }]);

  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const handler = createClusterIpcMessageHandler({
    markLibraryDedupProjectionStale: record('resetCatalog'),
    invalidateBookDetails: record('invalidateBookDetails'),
    invalidateCoverThumbCaches: record('invalidateCoverThumbCaches'),
    invalidateArchiveReadCache: record('invalidateArchiveReadCache'),
    clearKosyncXmlCache: record('clearKosyncXmlCache'),
    clearPageDataCache: record('clearPageDataCache'),
    clearCardHtmlCache: record('clearCardHtmlCache'),
    restartScanScheduler: record('restartScanScheduler'),
    invalidateReadCache: record('invalidateReadCache')
  });

  handler({ type: 'book-edited', bookId: 'b-1', file: '/lib/a.zip' });
  assert.deepEqual(calls, [
    ['resetCatalog'],
    ['invalidateBookDetails', 'b-1'],
    ['invalidateCoverThumbCaches', 'b-1'],
    ['invalidateArchiveReadCache', '/lib/a.zip'],
    ['clearKosyncXmlCache', '/lib/a.zip'],
    ['clearPageDataCache'],
    ['clearCardHtmlCache']
  ]);

  // Verify invalidateBookDetails evicts only the targeted book
  detailsCache.set('b-1', { title: 'One', annotationResolved: true }, 100);
  detailsCache.set('b-2', { title: 'Two', annotationResolved: true }, 100);
  assert.equal(invalidateBookDetails('b-1'), true);
  assert.equal(detailsCache.get('b-1'), undefined);
  assert.ok(detailsCache.get('b-2'), 'unrelated book details remain cached');
  detailsCache.delete('b-2');
});

test('POST /book/:id/edit broadcasts book-edited (not settings-changed)', async (t) => {
  initDb();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-stage4-route-'));
  const sourceId = 844;
  const bookId = 'stage4-route-book';
  const file = seedLooseBook(sourceId, bookId, folder);
  let settingsBroadcastCount = 0;

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.user = { username: 'admin', role: 'admin' };
    req.csrfToken = 'csrf';
    next();
  });
  registerLibraryPersonalRoutes(app, {
    getCachedStats: () => ({ totalBooks: 1 }),
    templates: {
      renderBook: () => 'ok',
      renderFavorites: () => 'ok',
      renderShelves: () => 'ok',
      renderShelfDetail: () => 'ok',
      renderMyLibrary: () => 'ok',
      renderReaderBookmarksPage: () => 'ok',
      renderReaderNotesPage: () => 'ok'
    },
    listShelfRefs: () => [],
    broadcastSettingsChanged: () => { settingsBroadcastCount++; }
  });

  const server = await new Promise((resolve) => {
    const listener = http.createServer(app).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.close();
    db.prepare('DELETE FROM book_metadata_overrides WHERE book_id = ?').run(bookId);
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    db.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  detailsCache.set(bookId, { title: 'Stale', annotationResolved: true }, 100);
  const res = await fetch(`http://127.0.0.1:${server.address().port}/book/${bookId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: 'Edited Via Route', authors: 'Four,Stage', genres: 'sf' }),
    redirect: 'manual'
  });
  assert.equal(res.status, 302);
  assert.equal(settingsBroadcastCount, 0, 'book edit must not call over-broad broadcastSettingsChanged');
  assert.equal(detailsCache.get(bookId), undefined, 'detailsCache invalidated for edited book');
  assert.equal(getBookById(bookId).title, 'Edited Via Route');
  assert.ok(fs.existsSync(file));
});

test('recovery preserves unrelated replacement at stale temporary path', async t => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swap-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = seedLooseBook(862, 'safe-tmp', dir);
  const tmpPath = file + '.tmp';
  fs.writeFileSync(tmpPath, 'staged');
  const token = beginSwap('safe-tmp', file, fs.lstatSync(tmpPath), 6, null, null, { tmpPath, stagedHash: await hashFile(tmpPath) });
  db.prepare('UPDATE book_swaps SET created=0 WHERE token=?').run(token);
  fs.unlinkSync(tmpPath);
  fs.writeFileSync(tmpPath, 'another file');
  await recoverBookFileSwaps();
  assert.equal(fs.readFileSync(tmpPath, 'utf8'), 'another file');
});

test('second swap cannot overwrite a shared archive while first rename is pending', t => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swap-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = seedLooseBook(863, 'swap-lock', dir);
  const tmpPath = file + '.tmp';
  fs.writeFileSync(tmpPath, 'staged');
  const token = beginSwap('swap-lock', file, fs.lstatSync(tmpPath), 6, null, null, { tmpPath });
  const other = { bookId: 'other-book', state: 'swapping', file };
  db.prepare("INSERT INTO book_swaps VALUES ('other', ?, ?)").run(JSON.stringify(other), Date.now());
  t.after(() => db.prepare('DELETE FROM book_swaps').run());
  assert.throws(() => finishSwap({ token, tmpPath, file }), /in progress/);
  assert.equal(fs.readFileSync(file, 'utf8'), BASE_FB2);
});

test('recovery releases the archive claim without reverting later metadata', async t => {
  initDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swap-newer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = seedLooseBook(864, 'swap-newer', dir);
  const tmpPath = file + '.tmp';
  fs.writeFileSync(tmpPath, BASE_FB2.replace('Original Title', 'On disk'));
  const stat = fs.lstatSync(tmpPath);
  const token = beginSwap('swap-newer', file, stat, stat.size, { title: 'On disk' }, null, { tmpPath });
  fs.renameSync(tmpPath, file);
  db.prepare("UPDATE books SET title='Newer' WHERE id='swap-newer'").run();
  assert.equal(await recoverBookFileSwaps(), 1);
  assert.equal(getBookById('swap-newer').title, 'Newer');
  assert.equal(db.prepare('SELECT 1 FROM book_swaps WHERE token=?').get(token), undefined);
});
